import { describe, expect, it } from "vitest";
import { STYLE } from "../src/style.ts";
import { decision, mail, setUp, world } from "./helpers.ts";

const XSS = `<script>alert(1)</script><img src=x onerror=alert(2)>`;

describe("the web app", () => {
    it("shows the day's mail by category with each reason, and nothing from an email as markup", async () => {
        const w = world({ settings: { keepTextDays: 1 } });
        const id = await w.account();
        w.model.answer = (p) =>
            (p[1]?.content ?? "").includes("Digest")
                ? decision({ category: "newsletters", reason: `A digest ${XSS}` })
                : decision({
                      category: "needs_reply",
                      reason: "Asks a question.",
                      draft: `Hi ${XSS}`,
                  });
        w.deliver(mail({ subject: `Digest ${XSS}`, fromName: `Eve ${XSS}` }));
        w.deliver(
            mail({
                subject: "Question",
                html: `<p>Hello</p><img src="https://tracker.example/pixel.gif"><a href="javascript:alert(3)">click</a>`,
            }),
        );
        await w.sync(id);
        const { b } = await setUp(w);
        const res = await b.get("/");
        expect(res.status).toBe(200);
        const html = b.lastHtml;
        expect(html).toContain("<h2>Newsletters");
        expect(html).toContain("<h2>Needs reply");
        expect(html).toContain(
            "A digest &lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;",
        );
        expect(html).toContain("Eve &lt;script&gt;");
        expect(html).toContain("1 drafts to review");
        expect(html).not.toMatch(/<script|<img/i);

        const q = (await w.call("listMessages", {})).data.messages.find(
            (m: { subject: string }) => m.subject === "Question",
        );
        await b.get(`/m/${q.id}`);
        expect(b.lastHtml).toContain("Hi &lt;script&gt;");
        expect(b.lastHtml).toContain("Hello");
        // The email's HTML became text: no tags, no link targets, no remote image.
        expect(b.lastHtml).not.toMatch(/<script|<img|javascript:|tracker\.example/i);
    });

    it("approves, undoes and edits drafts through its forms", async () => {
        const w = world();
        const id = await w.account();
        w.model.answer = () => decision({ category: "receipts", reason: "Receipt.", draft: null });
        w.deliver(mail({ subject: "Order" }));
        await w.sync(id);
        const { b } = await setUp(w);
        const m = (await w.call("listMessages", {})).data.messages[0];
        const applied = await b.act("applyMessage", { message: String(m.id) });
        expect(applied.status).toBe(303);
        expect(w.srv.box("Receipts").messages).toHaveLength(1);
        await b.act("undoMessage", { message: String(m.id) }, `/m/${m.id}`);
        expect(w.srv.box("INBOX").messages).toHaveLength(1);
        await b.get(`/m/${m.id}`);
        expect(b.lastHtml).toContain("Undone");
    });

    it("saves an edited draft to the mailbox from the message page", async () => {
        const w = world();
        const id = await w.account();
        w.model.answer = () =>
            decision({ category: "needs_reply", reason: "Question.", draft: "Yes." });
        w.deliver(mail({ subject: "Lunch?" }));
        await w.sync(id);
        const { b } = await setUp(w);
        const m = (await w.call("listMessages", {})).data.messages[0];
        const page = `/m/${m.id}`;
        await b.act("updateDraft", { message: String(m.id), body: "Yes, 12:30 works." }, page);
        await b.act("saveDraft", { message: String(m.id) }, page);
        expect(w.srv.box("Drafts").messages).toHaveLength(1);
        await b.get(page);
        expect(b.lastHtml).toContain("Saved to Drafts");
        expect(b.lastHtml).toContain("never sends");
    });

    it("adds an account and edits its rules", async () => {
        const w = world();
        const { b } = await setUp(w);
        const added = await b.act(
            "createAccount",
            {
                name: "Personal",
                email: "ana@example.net",
                host: "imap.example.net",
                port: "993",
                username: "ana@example.net",
                password: "app-pass-123",
            },
            "/accounts",
        );
        expect(added.status).toBe(303);
        const page = added.headers.get("location") as string;
        expect(page).toMatch(/^\/accounts\/\d+$/);
        await b.act(
            "updateAccount",
            {
                account: page.split("/")[2] as string,
                rules: "Flag invoices.",
                folderFyi: "",
                folderNewsletters: "News",
                active: "true",
                allowHostedModel: "false",
            },
            page,
        );
        const a = (await w.call("listAccounts")).data.accounts[0];
        expect(a).toMatchObject({ rules: "Flag invoices.", active: true, allowHostedModel: false });
        expect(a.folders.newsletters).toBe("News");
        // Clearing the rules box clears the rules.
        await b.act("updateAccount", { account: String(a.id), rules: "" }, page);
        expect((await w.call("getAccount", { account: a.id })).data.account.rules).toBe("");
        const tested = await b.act("testAccount", { account: String(a.id) }, page);
        expect(await tested.text()).toContain("Connected to Personal");
    });

    it("locks the page down: no scripts, no framing, no referrer, no third-party anything", async () => {
        const w = world();
        const { b } = await setUp(w);
        const res = await b.get("/");
        const csp = res.headers.get("content-security-policy") ?? "";
        expect(csp).toContain("default-src 'none'");
        expect(csp).not.toContain("script-src");
        expect(csp).toContain("frame-ancestors 'none'");
        expect(res.headers.get("x-frame-options")).toBe("DENY");
        expect(res.headers.get("referrer-policy")).toBe("no-referrer");
        expect(res.headers.get("strict-transport-security")).toContain("max-age");
        expect(b.lastHtml).toContain('name="viewport"');
        expect(b.lastHtml).not.toMatch(/https?:\/\/(?!mail\.example\.com)/);
        expect(STYLE).toContain("prefers-color-scheme: dark");
        expect(STYLE).toContain("@media (max-width: 40rem)");
        expect(STYLE).not.toMatch(/@import|url\(/);
    });

    it("answers the health check without signing in", async () => {
        const w = world();
        const res = await w.app.web.handle(
            new Request("https://mail.example.com/healthz"),
            "127.0.0.1",
        );
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ status: "ok" });
    });
});
