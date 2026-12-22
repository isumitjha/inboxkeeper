import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import PostalMime from "postal-mime";
import { describe, expect, it } from "vitest";
import { accountRow } from "../src/core/accounts.ts";
import { addDigest } from "../src/core/digest.ts";
import { Db } from "../src/db.ts";
import { MailError, type MailSession } from "../src/mail/mailbox.ts";
import { BASE, decision, mail, setUp, world } from "./helpers.ts";

/** A time on a December 2026 day in the server's time zone, as the digest counts days. */
const at = (day: number, hour: number, minute = 0) =>
    new Date(2026, 11, day, hour, minute).getTime();

/** An account with the digest from 07:00, and three emails sorted at noon on 10 December. */
async function dayOfMail(settings: Record<string, unknown> = { digest: true, digestHour: 7 }) {
    const w = world();
    w.now.ms = at(10, 12);
    const id = await w.account({ settings });
    w.model.answer = (p) => {
        const prompt = p[1]?.content ?? "";
        if (prompt.includes("Lunch"))
            return decision({ category: "needs_reply", reason: "Asks.", draft: "Friday works." });
        if (prompt.includes("order")) return decision({ category: "receipts", reason: "Receipt." });
        return decision({ category: "newsletters", reason: "News." });
    };
    w.deliver(mail({ subject: "Lunch on Friday?", fromName: "Ben Example" }));
    w.deliver(mail({ subject: "Your order", from: "shop@store.example" }));
    w.deliver(mail({ subject: "Weekly news", from: "news@letters.example" }));
    // Noon on the 10th: the 9th had no mail, so there is no digest for it.
    await w.sync(id);
    return { w, id };
}

describe("the daily digest", () => {
    it("is off unless the account asks for it", async () => {
        const { w, id } = await dayOfMail({});
        expect((await w.call("getAccount", { account: id })).data.account).toMatchObject({
            digest: false,
            digestHour: 7,
        });
        w.now.ms = at(11, 9);
        await w.sync(id);
        expect(w.srv.box("INBOX").messages).toHaveLength(3);
    });

    it("adds a summary of the day before to the inbox once, from the account's hour", async () => {
        const { w, id } = await dayOfMail();
        expect(w.srv.box("INBOX").messages).toHaveLength(3);
        w.now.ms = at(11, 6, 59);
        await w.sync(id);
        expect(w.srv.box("INBOX").messages).toHaveLength(3);

        w.now.ms = at(11, 7);
        await w.sync(id);
        const inbox = w.srv.box("INBOX").messages;
        expect(inbox).toHaveLength(4);
        const added = inbox[3];
        expect([...(added?.flags ?? [])]).toEqual([]);
        const digest = await PostalMime.parse(added?.raw as Buffer);
        expect(digest.subject).toBe("Your mail on 2026-12-10: 1 to reply to");
        expect(digest.from).toEqual({ name: "inboxkeeper", address: "ana@example.net" });
        expect(digest.to).toEqual([{ name: "", address: "ana@example.net" }]);
        expect(digest.headers.map((h) => h.key).sort()).toEqual(
            [
                "auto-submitted",
                "content-transfer-encoding",
                "content-type",
                "date",
                "from",
                "message-id",
                "mime-version",
                "subject",
                "to",
            ].sort(),
        );
        expect(digest.text).toContain("3 emails in imap.example.net (ana@example.net)");
        expect(digest.text).toContain("- Ben Example: Lunch on Friday?");
        expect(digest.text).toContain("Newsletters: 1\nReceipts: 1");
        expect(digest.text).toContain("Waiting for you: 2 suggestions and 1 reply draft.");
        expect(digest.text).toContain(`${BASE}/?day=2026-12-10&account=${id}`);
        expect(digest.text).toContain("It was not sent to anyone.");

        // It comes back as new mail: never sorted, never shown as a message, and not added twice.
        const prompts = w.model.prompts.length;
        w.now.ms = at(11, 8);
        await w.sync(id);
        await w.sync(id);
        expect(w.model.prompts).toHaveLength(prompts);
        expect((await w.call("listMessages", { day: "2026-12-11" })).data.messages).toEqual([]);
        expect(w.srv.box("INBOX").messages).toHaveLength(4);
        const audit = (await w.call("listAudit", { account: id })).data.entries;
        expect(audit.filter((e: { event: string }) => e.event === "daily digest added")).toEqual([
            expect.objectContaining({ detail: "for 2026-12-10; it is not sent" }),
        ]);

        // The 11th had no mail of its own, so the 12th gets no digest.
        w.now.ms = at(12, 9);
        await w.sync(id);
        expect(w.srv.box("INBOX").messages).toHaveLength(4);
        expect(w.srv.destructive()).toEqual([]);
    });

    it("lists what the senders wrote as plain text, clipped, and nothing more", async () => {
        const w = world();
        w.now.ms = at(10, 12);
        const id = await w.account({ settings: { digest: true, digestHour: 0 } });
        w.model.answer = () =>
            decision({ category: "needs_reply", reason: "Asks.", draft: "Sure." });
        w.deliver(
            mail({
                subject: `Pay now ${"x".repeat(300)}`,
                fromName: "IT desk <script>",
                headers: { Bcc: "eve@evil.example" },
            }),
        );
        for (let i = 0; i < 21; i++) w.deliver(mail({ subject: `Question ${i}` }));
        await w.sync(id);
        w.now.ms = at(11, 0);
        await w.sync(id);
        const raw = w.srv.box("INBOX").messages.at(-1)?.raw as Buffer;
        const digest = await PostalMime.parse(raw);
        expect(digest.subject).toBe("Your mail on 2026-12-10: 22 to reply to");
        expect(digest.bcc).toBeUndefined();
        expect(digest.text).toContain(`- IT desk <script>: Pay now ${"x".repeat(111)}…`);
        expect(digest.text).toContain("- and 2 more");
        expect(raw.toString()).not.toContain("evil.example");
    });

    it("is not retried after a failure, which never stops the sorting", async () => {
        const { w, id } = await dayOfMail();
        w.now.ms = at(11, 7);
        const failing = {
            append: async () => {
                throw new MailError("over quota");
            },
        } as unknown as MailSession;
        await addDigest(w.app.ctx, accountRow(w.app.ctx, id), failing);
        const audit = (await w.call("listAudit", { account: id })).data.entries;
        expect(audit[0]).toMatchObject({
            event: "adding the daily digest failed",
            detail: "over quota",
        });
        await w.sync(id);
        expect(w.srv.box("INBOX").messages).toHaveLength(3);
    });

    it("is set per account in the API and on the account page", async () => {
        const w = world();
        const id = await w.account();
        expect((await w.call("updateAccount", { account: id, digestHour: 24 })).status).toBe(400);
        const set = await w.call("updateAccount", { account: id, digest: true, digestHour: 18 });
        expect(set.data.account).toMatchObject({ digest: true, digestHour: 18 });
        const { b } = await setUp(w);
        await b.get(`/accounts/${id}`);
        expect(b.lastHtml).toMatch(/name="digest" value="true"\s+checked/);
        expect(b.lastHtml).toContain('<option value="18" selected>18:00</option>');
    });

    it("gets its settings in a database made before it existed", () => {
        const path = join(mkdtempSync(join(tmpdir(), "inboxkeeper-")), "inboxkeeper.db");
        const old = new Db(path);
        old.sql.exec(
            "ALTER TABLE accounts DROP COLUMN digest; ALTER TABLE accounts DROP COLUMN digest_hour;",
        );
        old.close();
        const db = new Db(path);
        const columns = db.all<{ name: string }>("PRAGMA table_info(accounts)").map((c) => c.name);
        expect(columns).toContain("digest");
        expect(columns).toContain("digest_hour");
        db.close();
    });
});
