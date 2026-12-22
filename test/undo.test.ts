import { describe, expect, it } from "vitest";
import { decision, mail, world } from "./helpers.ts";

describe("undo", () => {
    it("moves the message back and clears only the flags it set", async () => {
        const w = world();
        const id = await w.account({ settings: { mode: "auto", labels: ["$Paid"] } });
        w.model.answer = () =>
            decision({
                category: "receipts",
                reason: "Receipt.",
                actions: [
                    { type: "flag" },
                    { type: "mark_read" },
                    { type: "label", label: "$Paid" },
                ],
            });
        // Already read before inboxkeeper saw it: undo must leave it read.
        w.deliver(mail({ subject: "Receipt", id: "<r1@example.org>" }), { flags: ["\\Seen"] });
        await w.sync(id);
        expect(w.srv.box("INBOX").messages).toHaveLength(0);
        expect([...(w.srv.box("Receipts").messages[0]?.flags ?? [])].sort()).toEqual([
            "$Paid",
            "\\Flagged",
            "\\Seen",
        ]);

        const m = (await w.call("listMessages", {})).data.messages[0];
        const undone = await w.call("undoMessage", { message: m.id });
        expect(undone.data.message.status).toBe("undone");
        expect(undone.data.message.folder).toBe("INBOX");
        expect(w.srv.box("Receipts").messages).toHaveLength(0);
        const back = w.srv.box("INBOX").messages;
        expect(back).toHaveLength(1);
        expect([...(back[0]?.flags ?? [])]).toEqual(["\\Seen"]);
        // The message is back in the inbox under a new UID; it is not sorted again.
        expect((await w.sync(id)).sorted).toBe(0);
        expect(w.model.prompts).toHaveLength(1);
        // Undone twice is refused; it can be applied again.
        expect((await w.call("undoMessage", { message: m.id })).status).toBe(409);
        expect(w.srv.destructive()).toEqual([]);
    });

    it("leaves a saved draft alone: inboxkeeper never deletes", async () => {
        const w = world();
        const id = await w.account({ settings: { mode: "auto" } });
        w.model.answer = () =>
            decision({
                category: "needs_reply",
                reason: "Question.",
                draft: "Sure.",
                actions: [{ type: "flag" }],
            });
        w.deliver(mail({ subject: "Question" }));
        await w.sync(id);
        const m = (await w.call("listMessages", {})).data.messages[0];
        await w.call("undoMessage", { message: m.id });
        expect(w.srv.box("Drafts").messages).toHaveLength(1);
        expect(w.srv.box("INBOX").messages[0]?.flags.has("\\Flagged")).toBe(false);
        expect(w.srv.destructive()).toEqual([]);
    });

    it("dry runs say what would happen and change nothing", async () => {
        const w = world();
        const id = await w.account();
        w.model.answer = () => decision({ category: "newsletters", reason: "News." });
        w.deliver(mail({ subject: "News" }));
        await w.sync(id);
        const m = (await w.call("listMessages", {})).data.messages[0];
        const dry = await w.call("applyMessage", { message: m.id, dryRun: true });
        expect(dry.data).toMatchObject({
            dryRun: true,
            result: { wouldApply: [{ type: "move", target: "Newsletters" }] },
        });
        expect(w.srv.box("INBOX").messages).toHaveLength(1);
        expect((await w.call("getMessage", { message: m.id })).data.message.status).toBe(
            "suggested",
        );
    });
});
