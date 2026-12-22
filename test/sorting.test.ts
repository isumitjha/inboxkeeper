import { describe, expect, it } from "vitest";
import { decision, mail, world } from "./helpers.ts";

const DAY = 86_400_000;

describe("sorting", () => {
    it("sorts new mail, and in suggest mode touches nothing until the owner approves", async () => {
        const w = world();
        const id = await w.account();
        w.model.answer = (p) =>
            (p[1]?.content ?? "").includes("Weekly digest")
                ? decision({ category: "newsletters", reason: "A mailing-list digest." })
                : decision({ category: "fyi", reason: "An update, nothing to answer." });
        w.deliver(
            mail({
                subject: "Weekly digest",
                headers: { "List-Unsubscribe": "<mailto:u@example.org>" },
            }),
        );
        w.deliver(mail({ subject: "Office closed Friday" }));
        expect(await w.sync(id)).toEqual({
            fetched: 2,
            sorted: 2,
            skipped: 0,
            failed: 0,
            waiting: null,
        });

        const list = (await w.call("listMessages", {})).data.messages;
        const digest = list.find((m: { subject: string }) => m.subject === "Weekly digest");
        const fyi = list.find((m: { subject: string }) => m.subject === "Office closed Friday");
        expect(digest).toMatchObject({
            category: "newsletters",
            status: "suggested",
            reason: "A mailing-list digest.",
            automated: true,
            actions: [{ type: "move", target: "Newsletters", status: "suggested" }],
        });
        // Nothing to do for FYI mail in the inbox: it is done at once.
        expect(fyi).toMatchObject({ category: "fyi", status: "applied", actions: [] });
        expect(w.srv.box("INBOX").messages).toHaveLength(2);

        const applied = await w.call("applyMessage", { message: digest.id });
        expect(applied.data.message.status).toBe("applied");
        expect(w.srv.box("INBOX").messages).toHaveLength(1);
        expect(w.srv.box("Newsletters").messages).toHaveLength(1);
        expect(w.srv.destructive()).toEqual([]);
    });

    it("in automatic mode carries out the actions at once", async () => {
        const w = world();
        const id = await w.account({ settings: { mode: "auto" } });
        w.model.answer = () =>
            decision({
                category: "receipts",
                reason: "An order receipt.",
                actions: [{ type: "flag" }, { type: "mark_read" }],
            });
        const uid = w.deliver(mail({ subject: "Your order" }));
        await w.sync(id);
        const moved = w.srv.box("Receipts").messages[0];
        expect(moved).toBeDefined();
        expect([...(moved?.flags ?? [])].sort()).toEqual(["\\Flagged", "\\Seen"]);
        expect(w.srv.find("INBOX", uid)).toBeUndefined();
        const m = (await w.call("listMessages", {})).data.messages[0];
        expect(m.status).toBe("applied");
        expect(m.actions.map((a: { type: string }) => a.type)).toEqual([
            "flag",
            "mark_read",
            "move",
        ]);
    });

    it("runs the owner's sender lists before the model", async () => {
        const w = world();
        const id = await w.account({
            settings: {
                mode: "auto",
                denySenders: ["mybank.example"],
                allowSenders: ["boss@example.org"],
            },
        });
        w.model.answer = () =>
            decision({
                category: "notifications",
                reason: "Automatic.",
                actions: [{ type: "mark_read" }],
            });
        w.deliver(mail({ from: "alerts@secure.mybank.example", subject: "Statement" }));
        w.deliver(mail({ from: "boss@example.org", subject: "Quick one" }));
        await w.sync(id);
        // The bank's mail never reached the model; the boss's stayed in the inbox, unread.
        expect(w.model.prompts).toHaveLength(1);
        expect(w.model.prompts[0]?.[1]?.content).toContain("Quick one");
        const list = (await w.call("listMessages", {})).data.messages;
        const bank = list.find((m: { subject: string }) => m.subject === "Statement");
        const boss = list.find((m: { subject: string }) => m.subject === "Quick one");
        expect(bank).toMatchObject({ status: "skipped", source: "rule", actions: [] });
        expect(boss.reason).toMatch(/allow list/);
        expect(boss.actions).toEqual([]);
        expect(w.srv.box("INBOX").messages).toHaveLength(2);
        expect(w.srv.box("INBOX").messages.every((m) => !m.flags.has("\\Seen"))).toBe(true);
    });

    it("keeps mail waiting while the model is down, and sorts it once it is back", async () => {
        const w = world();
        const id = await w.account();
        w.deliver(mail({ subject: "First" }));
        w.model.down = true;
        const report = await w.sync(id);
        expect(report.waiting).toMatch(/could not be reached/);
        expect((await w.call("listMessages", {})).data.messages).toEqual([]);
        expect((await w.call("getAccount", { account: id })).data.account.lastError).toMatch(
            /could not be reached/,
        );
        w.model.down = false;
        w.deliver(mail({ subject: "Second" }));
        expect((await w.sync(id)).sorted).toBe(2);
        expect((await w.sync(id)).fetched).toBe(0);
    });

    it("looks back one day on the first sync and never sorts a message twice", async () => {
        const w = world();
        w.srv.deliver("INBOX", mail({ subject: "Last week" }), {
            date: new Date(w.now.ms - 7 * DAY),
        });
        w.deliver(mail({ subject: "This morning" }));
        const id = await w.account();
        expect((await w.sync(id)).sorted).toBe(1);
        expect(w.model.prompts[0]?.[1]?.content).toContain("This morning");
        expect((await w.sync(id)).fetched).toBe(0);
        // The same message again under a new UID (moved back by hand) is recognised.
        const raw = w.srv.box("INBOX").messages[1]?.raw.toString() as string;
        w.deliver(raw);
        expect((await w.sync(id)).sorted).toBe(0);
        expect(w.model.prompts).toHaveLength(1);
    });

    it("sends a mailbox's mail to a hosted model only if that account allows it", async () => {
        const w = world();
        w.model.hosted = true;
        const closed = await w.account({ host: "imap.one.example" });
        const open = await w.account({
            host: "imap.two.example",
            settings: { allowHostedModel: true },
        });
        w.deliver(mail({ subject: "Private" }), { host: "imap.one.example" });
        w.deliver(mail({ subject: "Fine to send" }), { host: "imap.two.example" });
        await w.sync(closed);
        await w.sync(open);
        expect(
            w.model.prompts.map((p) => (p[1]?.content.includes("Fine to send") ? "two" : "one")),
        ).toEqual(["two"]);
        const skipped = (await w.call("listMessages", { account: closed })).data.messages[0];
        expect(skipped).toMatchObject({
            status: "skipped",
            reason: expect.stringMatching(/hosted/),
        });
    });

    it("stops calling a hosted model at the daily cost cap and carries on the next day", async () => {
        const w = world({
            settings: {
                model: {
                    url: "https://api.example.com/v1",
                    name: "m",
                    apiKey: "k",
                    hosted: true,
                    priceIn: 1,
                    priceOut: 4,
                    dailyCap: 0.009,
                    maxInputTokens: 3000,
                },
            },
        });
        w.model.hosted = true;
        // Each call costs 1000 * $1/M + 200 * $4/M = $0.0018. Before a call the cost is estimated
        // high, at prompt/3 tokens in and the 1200 allowed out: about $0.0058. After two calls
        // ($0.0036 spent) the next one could pass $0.009, so it waits.
        const id = await w.account({ settings: { allowHostedModel: true } });
        for (let i = 0; i < 4; i++) w.deliver(mail({ subject: `Mail ${i}` }));
        const report = await w.sync(id);
        expect(report.sorted).toBe(2);
        expect(report.waiting).toMatch(/daily cap/);
        const status = (await w.call("getStatus")).data;
        expect(status.usage).toMatchObject({ calls: 2, capUsd: 0.009 });
        expect(status.usage.costUsd).toBeCloseTo(0.0036, 6);
        expect((await w.sync(id)).sorted).toBe(0);
        w.now.ms += DAY;
        expect((await w.sync(id)).sorted).toBe(2);
    });

    it("keeps accounts apart: one account's rules and mail never reach another's prompt", async () => {
        const w = world();
        const a = await w.account({
            host: "imap.one.example",
            settings: { rules: "RULE-FOR-ONE: flag invoices" },
        });
        const b = await w.account({
            host: "imap.two.example",
            email: "ana@two.example",
            settings: { rules: "RULE-FOR-TWO" },
        });
        w.deliver(mail({ subject: "SUBJECT-ONE" }), { host: "imap.one.example" });
        w.deliver(mail({ subject: "SUBJECT-TWO" }), { host: "imap.two.example" });
        await w.sync(a);
        await w.sync(b);
        const [p1, p2] = w.model.prompts.map((p) => p.map((m) => m.content).join("\n"));
        expect(p1).toContain("RULE-FOR-ONE");
        expect(p1).toContain("SUBJECT-ONE");
        expect(p1).not.toMatch(/RULE-FOR-TWO|SUBJECT-TWO|two\.example/);
        expect(p2).toContain("RULE-FOR-TWO");
        expect(p2).not.toMatch(/RULE-FOR-ONE|SUBJECT-ONE/);
        expect((await w.call("listMessages", { account: a })).data.messages).toHaveLength(1);
    });

    it("sorts a message again on request after the model's answer was refused", async () => {
        const w = world();
        const id = await w.account();
        w.model.answer = () => "Sure! Here is my answer: it's a newsletter.";
        w.deliver(mail({ subject: "Hmm" }));
        expect((await w.sync(id)).failed).toBe(1);
        const m = (await w.call("listMessages", {})).data.messages[0];
        expect(m).toMatchObject({ status: "failed", source: "system", actions: [] });
        expect(m.reason).toMatch(/refused \(the answer is not JSON\)/);
        w.model.answer = () => decision({ category: "newsletters", reason: "Newsletter." });
        const again = await w.call("retryMessage", { message: m.id });
        expect(again.data.message).toMatchObject({ status: "suggested", category: "newsletters" });
    });

    it("explains a missing folder instead of creating it", async () => {
        const w = world();
        const id = await w.account({ settings: { mode: "auto", folderReceipts: "Paperwork" } });
        w.model.answer = () => decision({ category: "receipts", reason: "Receipt." });
        w.deliver(mail({ subject: "Invoice" }));
        await w.sync(id);
        const m = (await w.call("listMessages", {})).data.messages[0];
        expect(m.status).toBe("partial");
        expect(m.actions[0]).toMatchObject({ type: "move", target: "Paperwork", status: "failed" });
        expect(w.srv.box("INBOX").messages).toHaveLength(1);
        const test = await w.call("testAccount", { account: id });
        expect(test.data).toMatchObject({
            ok: true,
            draftsFolder: "Drafts",
            missing: ["Paperwork"],
        });
        expect(w.srv.destructive()).toEqual([]);
    });
});
