import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { decision, KEY, mail, setUp, world } from "./helpers.ts";

const XSS = `<script>alert(1)</script>`;

/** Three sorted emails, an hour apart: an invoice, a newsletter and a question from Zoë. */
async function sorted(o: Parameters<typeof world>[0] = {}) {
    const w = world(o);
    const id = await w.account();
    w.model.answer = (p) => {
        const prompt = p[1]?.content ?? "";
        if (prompt.includes("Invoice"))
            return decision({ category: "receipts", reason: "A bill for March hosting." });
        if (prompt.includes("Weekly"))
            return decision({ category: "newsletters", reason: "A newsletter." });
        return decision({ category: "needs_reply", reason: "Asks about the offsite." });
    };
    w.deliver(mail({ subject: "Invoice 2026-031", from: "billing@host.example" }));
    w.now.ms += 3_600_000;
    w.deliver(mail({ subject: "Weekly news", from: "news@letters.example" }));
    w.now.ms += 3_600_000;
    w.deliver(
        mail({ subject: "Offsite in Lyon?", from: "zoe@example.org", fromName: "Zoë Ørsted" }),
    );
    await w.sync(id);
    return { w, id };
}

const subjects = (r: { data: { messages: { subject: string }[] } }) =>
    r.data.messages.map((m) => m.subject);

describe("searching sorted mail", () => {
    it("finds mail by sender, subject or reason, in any case and with or without accents", async () => {
        const { w } = await sorted();
        const find = async (q: string) => subjects(await w.call("searchMessages", { q }));
        expect(await find("invoice")).toEqual(["Invoice 2026-031"]);
        expect(await find("zoe ØRSTED")).toEqual(["Offsite in Lyon?"]);
        expect(await find("ZOË")).toEqual(["Offsite in Lyon?"]);
        expect(await find("letters.example")).toEqual(["Weekly news"]);
        expect(await find("march hosting")).toEqual(["Invoice 2026-031"]);
        // Every word must match; one that matches nothing finds nothing.
        expect(await find("invoice newsletter")).toEqual([]);
        // Newest first, across every day that is kept.
        expect(await find("example")).toEqual([
            "Offsite in Lyon?",
            "Weekly news",
            "Invoice 2026-031",
        ]);
        // Words are text, not patterns.
        expect(await find("%")).toEqual([]);
        expect(await find("_")).toEqual([]);
    });

    it("narrows by account and category, and pages with a limit", async () => {
        const { w, id } = await sorted();
        const other = await w.account({ host: "imap.other.example" });
        w.model.answer = () => decision({ category: "fyi", reason: "An invoice copy." });
        w.deliver(mail({ subject: "Invoice copy" }), { host: "imap.other.example" });
        await w.sync(other);
        expect(subjects(await w.call("searchMessages", { q: "invoice" }))).toHaveLength(2);
        expect(subjects(await w.call("searchMessages", { q: "invoice", account: id }))).toEqual([
            "Invoice 2026-031",
        ]);
        expect(subjects(await w.call("searchMessages", { q: "invoice", category: "fyi" }))).toEqual(
            ["Invoice copy"],
        );
        const page = await w.call("searchMessages", { q: "example", limit: 2 });
        expect(page.data.messages).toHaveLength(2);
        expect(page.data.hasMore).toBe(true);
    });

    it("searches message text only where excerpts are kept", async () => {
        const off = await sorted();
        expect(subjects(await off.w.call("searchMessages", { q: "tuesday" }))).toEqual([]);
        const on = await sorted({ settings: { keepTextDays: 1 } });
        // The helper's emails all say "Can we meet on Tuesday?".
        expect(subjects(await on.w.call("searchMessages", { q: "tuesday" }))).toHaveLength(3);
    });

    it("needs at least one word", async () => {
        const { w } = await sorted();
        expect((await w.call("searchMessages", {})).status).toBe(400);
        const blank = await w.call("searchMessages", { q: "   " });
        expect(blank.status).toBe(400);
        expect(blank.data.error).toMatch(/at least one word/);
    });

    it("is a page in the web app that shows nothing from an email as markup", async () => {
        const w = world();
        const id = await w.account();
        w.model.answer = () => decision({ category: "fyi", reason: `Odd ${XSS}` });
        w.deliver(mail({ subject: `Hello ${XSS}` }));
        await w.sync(id);
        const { b } = await setUp(w);
        expect((await b.get("/search")).status).toBe(200);
        expect(b.lastHtml).toContain('name="q"');
        expect(b.lastHtml).not.toContain('class="msgs"');
        expect((await b.get(`/search?q=${encodeURIComponent("hello <script>")}`)).status).toBe(200);
        expect(b.lastHtml).toContain("Hello &lt;script&gt;alert(1)&lt;/script&gt;");
        expect(b.lastHtml).toContain('value="hello &lt;script&gt;"');
        expect(b.lastHtml).toContain("2026-12-11 09:00");
        expect(b.lastHtml).not.toMatch(/<script/i);
        await b.get("/search?q=nothing-like-this");
        expect(b.lastHtml).toContain("Nothing found.");
    });

    it("is a CLI command", async () => {
        const dir = mkdtempSync(join(tmpdir(), "inboxkeeper-"));
        const { w } = await sorted({ dbPath: join(dir, "inboxkeeper.db") });
        const out: string[] = [];
        const env = {
            INBOXKEEPER_DATA_DIR: dir,
            INBOXKEEPER_SECRET_KEY: KEY.toString("base64"),
        };
        const io = { env, out: (t: string) => out.push(t), err: () => {} };
        expect(await main(["search-messages", "--q", "invoice"], io)).toBe(0);
        expect(subjects({ data: JSON.parse(out.join("")) })).toEqual(["Invoice 2026-031"]);
        w.app.db.close();
    });
});
