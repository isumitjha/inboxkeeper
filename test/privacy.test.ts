import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { totp } from "../src/auth.ts";
import { purge } from "../src/core/engine.ts";
import { KeyError, parseKey, SecretBox } from "../src/crypto.ts";
import { Browser, decision, KEY, mail, world } from "./helpers.ts";

const DAY = 86_400_000;
const PASSWORD = "Zq-app-password-7731";

/** Every byte of the database, including its write-ahead log. */
function dbBytes(dir: string): string {
    return readdirSync(dir)
        .map((f) => readFileSync(join(dir, f)).toString("latin1"))
        .join("");
}

describe("secrets", () => {
    it("seals values with the key and binds each to its purpose", () => {
        const box = new SecretBox(KEY);
        const sealed = box.seal(PASSWORD, "account:1");
        expect(sealed).not.toContain(PASSWORD);
        expect(box.open(sealed, "account:1")).toBe(PASSWORD);
        expect(() => box.open(sealed, "account:2")).toThrow(KeyError);
        expect(() => new SecretBox(Buffer.alloc(32, 9)).open(sealed, "account:1")).toThrow(
            KeyError,
        );
        expect(parseKey("07".repeat(32))).toEqual(KEY);
        expect(parseKey(KEY.toString("base64"))).toEqual(KEY);
        expect(() => parseKey("short")).toThrow(/32 bytes/);
    });

    it("never stores a mailbox password or the sign-in code secret in plain text", async () => {
        const dir = mkdtempSync(join(tmpdir(), "inboxkeeper-"));
        const w = world({ dbPath: join(dir, "inboxkeeper.db") });
        const id = await w.account({ password: PASSWORD });
        const secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
        const code = totp(secret, Math.floor(w.now.ms / 30_000));
        expect(await w.app.ctx.auth.setOwner("correct horse battery", secret, code)).toBeNull();
        w.app.db.sql.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        const bytes = dbBytes(dir);
        expect(bytes).not.toContain(secret);
        expect(bytes).not.toContain("correct horse battery");
        expect(bytes).not.toContain(PASSWORD);
        expect(bytes).not.toContain(Buffer.from(PASSWORD).toString("base64"));
        // The account works: the password is only decrypted when connecting.
        w.deliver(mail({ subject: "Hi" }));
        expect((await w.sync(id)).sorted).toBe(1);
        const shown = JSON.stringify([
            (await w.call("getAccount", { account: id })).data,
            (await w.call("listAccounts")).data,
        ]);
        expect(shown).not.toContain(PASSWORD);
        expect(shown).not.toContain("password");
        w.app.db.close();
    });

    it("refuses to start with a different key than the one the database was set up with", () => {
        const dir = mkdtempSync(join(tmpdir(), "inboxkeeper-"));
        world({ dbPath: join(dir, "inboxkeeper.db") }).app.db.close();
        expect(() =>
            world({ dbPath: join(dir, "inboxkeeper.db"), key: Buffer.alloc(32, 1) }),
        ).toThrow(KeyError);
    });

    it("can't add a mailbox without a key", async () => {
        const w = world({ key: null });
        const r = await w.call("createAccount", {
            name: "x",
            email: "a@example.net",
            host: "imap.example.net",
            password: "p",
        });
        expect(r.status).toBe(503);
        expect(r.data.error).toMatch(/INBOXKEEPER_SECRET_KEY/);
    });

    it("won't send the saved password to a new server: changing it needs the password again", async () => {
        const w = world();
        const id = await w.account({ password: PASSWORD });
        const write = w.app.ctx.auth.createToken("w", "write").token;
        const b = new Browser(w.app);
        const patch = (body: Record<string, unknown>) =>
            b.request(`/api/accounts/${id}`, {
                method: "PATCH",
                headers: { authorization: `Bearer ${write}`, "content-type": "application/json" },
                body: JSON.stringify(body),
            });
        for (const change of [
            { host: "imap.attacker.example" },
            { port: 1993 },
            { username: "other" },
        ]) {
            const r = await patch(change);
            expect(r.status, JSON.stringify(change)).toBe(400);
            expect(((await r.json()) as { error: string }).error).toMatch(/password again/);
        }
        // The same values as now are fine without it (the settings form always sends them).
        expect((await patch({ host: "imap.example.net", port: 993, rules: "x" })).status).toBe(200);
        const moved = await patch({ host: "imap.new.example", password: "new-app-pass-1" });
        expect(moved.status).toBe(200);
        const row = w.app.db.get<{ uid_validity: string | null; last_uid: number }>(
            "SELECT uid_validity, last_uid FROM accounts WHERE id = $id",
            { id },
        );
        expect(row).toEqual({ uid_validity: null, last_uid: 0 });
    });

    it("keeps the password out of errors and logs when sign-in fails", async () => {
        const w = world();
        const id = await w.account({ password: PASSWORD });
        await w.call("updateAccount", { account: id, password: `${PASSWORD}-old` });
        const r = await w.call("syncAccount", { account: id });
        expect(r.status).toBe(502);
        const everything = JSON.stringify([
            r.data,
            w.logs,
            (await w.call("getAccount", { account: id })).data,
            (await w.call("listAudit")).data,
        ]);
        expect(everything).toMatch(/sign-in failed/);
        expect(everything).not.toContain(PASSWORD);
    });
});

describe("retention", () => {
    it("by default stores no message text, only metadata and decisions", async () => {
        const dir = mkdtempSync(join(tmpdir(), "inboxkeeper-"));
        const w = world({ dbPath: join(dir, "inboxkeeper.db") });
        const id = await w.account();
        w.deliver(mail({ subject: "Contract", body: "The secret clause is BLUE-HARBOUR-19." }));
        await w.sync(id);
        const m = (await w.call("listMessages", {})).data.messages[0];
        expect(m).toMatchObject({ subject: "Contract", text: null, reason: "Just so you know." });
        w.app.db.sql.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        expect(dbBytes(dir)).not.toContain("BLUE-HARBOUR-19");
        w.app.db.close();
    });

    it("keeps an excerpt for the days asked, then clears it", async () => {
        const w = world({ settings: { keepTextDays: 2 } });
        const id = await w.account();
        w.deliver(mail({ subject: "Contract", body: "The secret clause is BLUE-HARBOUR-19." }));
        await w.sync(id);
        expect((await w.call("listMessages", {})).data.messages[0].text).toContain(
            "BLUE-HARBOUR-19",
        );
        w.now.ms += DAY;
        expect(purge(w.app.ctx).excerpts).toBe(0);
        w.now.ms += 2 * DAY;
        expect(purge(w.app.ctx).excerpts).toBe(1);
        const day = new Date(w.now.ms - 3 * DAY).toISOString().slice(0, 10);
        expect((await w.call("listMessages", { day })).data.messages[0].text).toBeNull();
    });

    it("clears a draft's text once it is in the mailbox, and forgets old decisions", async () => {
        const w = world({ settings: { keepLogDays: 30 } });
        const id = await w.account();
        w.model.answer = () =>
            decision({ category: "needs_reply", reason: "Question.", draft: "Yes, see you then." });
        w.deliver(mail({ subject: "Lunch?" }));
        await w.sync(id);
        const m = (await w.call("listMessages", {})).data.messages[0];
        await w.call("saveDraft", { message: m.id });
        expect(w.app.db.get<{ body: string | null }>("SELECT body FROM drafts")?.body).toBeNull();
        w.now.ms += 31 * DAY;
        expect(purge(w.app.ctx).messages).toBe(1);
        expect((await w.call("getMessage", { message: m.id })).status).toBe(404);
        expect(
            w.app.db.get<{ n: number }>(
                "SELECT COUNT(*) AS n FROM audit WHERE message_id IS NOT NULL",
            )?.n,
        ).toBe(0);
    });
});

describe("the audit log", () => {
    it("records what was decided, by whom and why, for every message", async () => {
        const w = world();
        const id = await w.account();
        w.model.answer = () => decision({ category: "receipts", reason: "A receipt from a shop." });
        w.deliver(mail({ subject: "Receipt" }));
        await w.sync(id);
        const m = (await w.call("listMessages", {})).data.messages[0];
        await w.call("applyMessage", { message: m.id });
        await w.call("undoMessage", { message: m.id });
        const audit = (await w.call("getMessage", { message: m.id })).data.audit as {
            actor: string;
            event: string;
            detail: string;
        }[];
        expect(audit.map((a) => `${a.actor}: ${a.event}`).reverse()).toEqual([
            "assistant: sorted as Receipts",
            "owner: approved the decision",
            "owner: moved to Receipts",
            "owner: undo",
        ]);
        expect(audit.at(-1)?.detail).toBe("A receipt from a shop.");
    });
});
