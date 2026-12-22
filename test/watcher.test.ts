import { describe, expect, it } from "vitest";
import { Watcher } from "../src/worker.ts";
import { mail, world } from "./helpers.ts";

async function until(check: () => Promise<boolean> | boolean, ms = 5_000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await check())) {
        if (Date.now() > end) throw new Error("timed out");
        await new Promise((r) => setTimeout(r, 20));
    }
}

describe("the watcher", () => {
    it("sorts new mail as soon as IDLE reports it, and stops cleanly", async () => {
        const w = world();
        const id = await w.account();
        const watcher = new Watcher(w.app.ctx);
        watcher.start();
        try {
            await until(
                async () =>
                    (await w.call("getAccount", { account: id })).data.account.lastSyncAt !== null,
            );
            w.deliver(mail({ subject: "Arrived while watching" }));
            await until(async () => (await w.call("listMessages", {})).data.messages.length === 1);
        } finally {
            await watcher.stop();
        }
        expect(w.model.prompts[0]?.[1]?.content).toContain("Arrived while watching");
    });

    it("keeps going after a sign-in failure, logging it without the password", async () => {
        const w = world();
        const id = await w.account({ password: "the-right-one-77" });
        await w.call("updateAccount", { account: id, password: "the-wrong-one-88" });
        const watcher = new Watcher(w.app.ctx);
        watcher.start();
        try {
            await until(() => w.logs.some((l) => l.includes("sign-in failed")));
        } finally {
            await watcher.stop();
        }
        expect(w.logs.join("\n")).not.toMatch(/the-wrong-one-88|the-right-one-77/);
    });
    it("drops the old connection when the account is pointed at another mailbox", async () => {
        const w = world();
        const id = await w.account({
            host: "imap.work.example",
            settings: { rules: "WORK RULES" },
        });
        const home = w.servers.get("imap.work.example");
        const watcher = new Watcher(w.app.ctx);
        watcher.start();
        try {
            await until(
                async () =>
                    (await w.call("getAccount", { account: id })).data.account.lastSyncAt !== null,
            );
            // The other mailbox, with its own server.
            await w.account({ host: "imap.home.example", email: "ana@home.example" });
            const changed = await w.call("updateAccount", {
                account: id,
                host: "imap.home.example",
                password: "app-pass-123",
                rules: "HOME RULES",
            });
            expect(changed.status).toBe(200);
            watcher.refresh();
            w.deliver(mail({ subject: "Old mailbox, after the switch" }), {
                host: "imap.work.example",
            });
            w.deliver(mail({ subject: "New mailbox" }), { host: "imap.home.example" });
            await until(async () =>
                w.model.prompts.some((p) => (p[1]?.content ?? "").includes("New mailbox")),
            );
        } finally {
            await watcher.stop();
        }
        const all = JSON.stringify(w.model.prompts);
        expect(all).not.toContain("Old mailbox, after the switch");
        expect(all).not.toContain("WORK RULES");
        expect(home?.box("INBOX").messages).toHaveLength(1);
    });
});
