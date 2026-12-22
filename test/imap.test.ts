import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { imapConnector } from "../src/mail/imap.ts";
import { MailError } from "../src/mail/mailbox.ts";
import { FakeImapServer } from "./fake-imap.ts";
import { mail } from "./helpers.ts";

const ACCOUNT = { host: "imap.example.net", port: 993, username: "ana", password: "app-pass-123" };

function server(move = true) {
    const srv = new FakeImapServer({ user: "ana", password: "app-pass-123", move });
    return { srv, connect: imapConnector({ transport: srv.transport(), autoIdleDelay: 20 }) };
}

describe("the IMAP adapter (imapflow against an in-process IMAP server)", () => {
    it("asks for TLS with the certificate checked, and never for a plain connection", async () => {
        const { srv, connect } = server();
        const s = await connect(ACCOUNT);
        await s.close();
        expect(srv.connects).toHaveLength(1);
        expect(srv.connects[0]).toMatchObject({
            host: "imap.example.net",
            port: 993,
            secure: true,
        });
        expect(srv.connects[0]?.tls).toMatchObject({
            rejectUnauthorized: true,
            minVersion: "TLSv1.2",
        });
    });

    it("reports a wrong password without repeating it", async () => {
        const { connect } = server();
        const err = await connect({ ...ACCOUNT, password: "wrong-password-9" }).catch(
            (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(MailError);
        expect((err as Error).message).toMatch(/sign-in failed/);
        expect((err as Error).message).not.toContain("wrong-password-9");
    });

    it("scrubs the password from a server error that repeats it", async () => {
        const srv = new FakeImapServer({
            user: "ana",
            password: "app-pass-123",
            echoPassword: true,
        });
        const connect = imapConnector({ transport: srv.transport() });
        const err = (await connect({ ...ACCOUNT, password: "wrong-password-9" }).catch(
            (e: unknown) => e,
        )) as Error;
        expect(err.message).toContain("with ***");
        expect(err.message).not.toContain("wrong-password-9");
    });

    it("lists folders, reads new mail without marking it read, and finds by Message-ID", async () => {
        const { srv, connect } = server();
        srv.deliver("INBOX", mail({ subject: "One", id: "<one@example.org>" }));
        srv.deliver("INBOX", mail({ subject: "Two", id: "<two@example.org>" }));
        const s = await connect(ACCOUNT);
        try {
            const folders = await s.folders();
            expect(folders.find((f) => f.path === "Drafts")?.specialUse).toBe("\\Drafts");
            const box = await s.open("INBOX");
            expect(box).toEqual({ uidValidity: "1000", uidNext: 3 });
            const after = await s.list("INBOX", { afterUid: 1, limit: 10, maxBytes: 100_000 });
            expect(after.map((m) => m.uid)).toEqual([2]);
            expect(after[0]?.source.toString()).toContain("Subject: Two");
            // "2:*" on a mailbox whose last UID is 2 must not return message 2 again.
            expect(await s.list("INBOX", { afterUid: 2, limit: 10, maxBytes: 100_000 })).toEqual(
                [],
            );
            const recent = await s.list("INBOX", {
                since: new Date(Date.now() - 86_400_000),
                limit: 1,
                maxBytes: 100,
            });
            expect(recent.map((m) => m.uid)).toEqual([2]);
            expect(recent[0]?.source.length).toBe(100);
            expect(srv.find("INBOX", 2)?.flags.has("\\Seen")).toBe(false);
            expect(await s.findByMessageId("INBOX", "<one@example.org>")).toEqual([1]);
        } finally {
            await s.close();
        }
    });

    it("flags, moves with MOVE and appends drafts, and sends nothing destructive", async () => {
        const { srv, connect } = server();
        srv.deliver("INBOX", mail({ subject: "Hello" }));
        const s = await connect(ACCOUNT);
        try {
            await s.addFlags("INBOX", 1, ["\\Flagged", "$Work"]);
            expect([...(srv.find("INBOX", 1)?.flags ?? [])]).toEqual(["\\Flagged", "$Work"]);
            await s.removeFlags("INBOX", 1, ["$Work"]);
            expect(await s.flags("INBOX", 1)).toEqual(["\\Flagged"]);
            expect(await s.move("INBOX", 1, "Receipts")).toBe(1);
            expect(srv.box("INBOX").messages).toHaveLength(0);
            expect(srv.box("Receipts").messages).toHaveLength(1);
            expect(
                await s.append("Drafts", Buffer.from("Subject: x\r\n\r\nhi\r\n"), [
                    "\\Draft",
                    "\\Seen",
                ]),
            ).toBe(1);
            expect([...(srv.find("Drafts", 1)?.flags ?? [])]).toEqual(["\\Draft", "\\Seen"]);
        } finally {
            await s.close();
        }
        expect(srv.destructive()).toEqual([]);
    });

    it("refuses to move on a server without MOVE instead of copying and expunging", async () => {
        const { srv, connect } = server(false);
        srv.deliver("INBOX", mail({ subject: "Hello" }));
        srv.deliver("INBOX", mail({ subject: "Marked deleted elsewhere" }), {
            flags: ["\\Deleted"],
        });
        const s = await connect(ACCOUNT);
        try {
            await expect(s.move("INBOX", 1, "Receipts")).rejects.toThrow(
                /does not support IMAP MOVE/,
            );
        } finally {
            await s.close();
        }
        expect(srv.box("INBOX").messages).toHaveLength(2);
        expect(srv.destructive()).toEqual([]);
    });

    it("wakes up when new mail arrives while idle", async () => {
        const { srv, connect } = server();
        const s = await connect(ACCOUNT);
        try {
            await s.open("INBOX");
            const started = Date.now();
            const waiting = s.waitForChange(5_000);
            setTimeout(() => srv.deliver("INBOX", mail({ subject: "New" })), 100);
            await waiting;
            expect(Date.now() - started).toBeLessThan(4_000);
        } finally {
            await s.close();
        }
    });

    it("only calls the imapflow methods it needs: nothing that deletes or expunges", () => {
        const source = readFileSync(new URL("../src/mail/imap.ts", import.meta.url), "utf8");
        for (const forbidden of [
            "messageDelete",
            "mailboxDelete",
            "mailboxRename",
            "mailboxCreate",
            "expunge",
            "messageFlagsSet",
        ])
            expect(source).not.toMatch(new RegExp(`\\.${forbidden}\\(`));
    });
});
