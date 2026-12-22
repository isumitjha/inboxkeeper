import type { AccountRow } from "./core/accounts.ts";
import { conn, connKey } from "./core/accounts.ts";
import type { Ctx } from "./core/context.ts";
import { purge, syncAccount } from "./core/engine.ts";

const MINUTE = 60_000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(t);
            signal.removeEventListener("abort", done);
            resolve();
        };
        const t = setTimeout(done, ms);
        signal.addEventListener("abort", done);
    });
}

/**
 * Watches every active mailbox: one connection each, sorting new mail as IDLE reports it (or
 * every INBOXKEEPER_POLL_SECONDS), reconnecting with growing pauses after errors. Also clears
 * old data by the retention settings every hour.
 */
export class Watcher {
    private readonly ctx: Ctx;
    private readonly loops = new Map<number, { stop: AbortController; key: string }>();
    /** Every loop still finishing, including ones a refresh stopped. */
    private readonly running = new Set<Promise<void>>();
    private readonly stopAll = new AbortController();
    private timers: NodeJS.Timeout[] = [];

    constructor(ctx: Ctx) {
        this.ctx = ctx;
    }

    start(): void {
        this.refresh();
        this.timers = [
            setInterval(() => this.refresh(), MINUTE),
            setInterval(() => {
                try {
                    purge(this.ctx);
                } catch (err) {
                    this.ctx.log(`clean-up failed: ${(err as Error).message}`);
                }
            }, 60 * MINUTE),
        ];
        purge(this.ctx);
    }

    /**
     * Starts loops for new or resumed accounts, and stops those removed, paused or pointed at
     * another mailbox (a changed server, username or password gets a fresh connection).
     */
    refresh(): void {
        const active = new Map(
            this.ctx.db
                .all<AccountRow>("SELECT * FROM accounts WHERE active = 1")
                .map((r) => [r.id, connKey(r)]),
        );
        for (const [id, loop] of this.loops) {
            if (active.get(id) !== loop.key) {
                loop.stop.abort();
                this.loops.delete(id);
            }
        }
        for (const [id, key] of active) {
            if (this.loops.has(id) || this.stopAll.signal.aborted) continue;
            const stop = new AbortController();
            const signal = AbortSignal.any([stop.signal, this.stopAll.signal]);
            const done = this.watch(id, signal);
            this.running.add(done);
            void done.finally(() => this.running.delete(done));
            this.loops.set(id, { stop, key });
        }
    }

    private async watch(id: number, signal: AbortSignal): Promise<void> {
        const { ctx } = this;
        let pause = 0;
        while (!signal.aborted) {
            const acct = ctx.db.get<AccountRow>(
                "SELECT * FROM accounts WHERE id = $id AND active = 1",
                { id },
            );
            if (acct === undefined) return;
            try {
                const s = await ctx.connect(conn(ctx, acct));
                const key = connKey(acct);
                try {
                    while (!signal.aborted) {
                        const report = await syncAccount(ctx, id, { session: s, key });
                        pause = 0;
                        if (report.sorted + report.skipped + report.failed > 0)
                            ctx.log(
                                `${acct.email}: sorted ${report.sorted}, skipped ${report.skipped}, failed ${report.failed}`,
                            );
                        if (report.waiting) ctx.log(`${acct.email}: waiting: ${report.waiting}`);
                        // A full batch may have more behind it; otherwise wait for news.
                        if (report.fetched >= 50 && !report.waiting) continue;
                        await s.waitForChange(
                            report.waiting ? 15 * MINUTE : ctx.settings.pollSeconds * 1000,
                            signal,
                        );
                    }
                } finally {
                    await s.close();
                }
            } catch (err) {
                if (signal.aborted) return;
                pause = Math.min(15 * MINUTE, pause === 0 ? 30_000 : pause * 2);
                ctx.log(
                    `${acct.email}: ${(err as Error).message}; trying again in ${Math.round(pause / 1000)}s`,
                );
                await sleep(pause, signal);
            }
        }
    }

    async stop(): Promise<void> {
        this.stopAll.abort();
        for (const t of this.timers) clearInterval(t);
        await Promise.all([...this.running]);
        this.loops.clear();
    }
}
