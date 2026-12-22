import type { ModelConfig } from "../config.ts";
import type { Db } from "../db.ts";
import { dayOf } from "../text.ts";

/** Today's hosted-model spending would pass the cap: mail waits until tomorrow. */
export class CostCapReached extends Error {}

export interface Usage {
    day: string;
    calls: number;
    tokensIn: number;
    tokensOut: number;
    costUsd: number;
    capUsd: number | null;
}

/**
 * Counts tokens and dollars per day. Before each call to a hosted model the cost is estimated
 * from the prompt and the longest allowed answer, and the call is refused if it could pass the
 * daily cap. Local models are counted but never capped.
 */
export class CostMeter {
    private readonly db: Db;
    private readonly cfg: ModelConfig;
    private readonly now: () => number;

    constructor(db: Db, cfg: ModelConfig, now: () => number) {
        this.db = db;
        this.cfg = cfg;
        this.now = now;
    }

    private micros(tokensIn: number, tokensOut: number): number {
        return Math.ceil(tokensIn * this.cfg.priceIn + tokensOut * this.cfg.priceOut);
    }

    today(): Usage {
        const day = dayOf(this.now());
        const row = this.db.get<{
            calls: number;
            tokens_in: number;
            tokens_out: number;
            cost_micros: number;
        }>("SELECT calls, tokens_in, tokens_out, cost_micros FROM usage WHERE day = $day", { day });
        return {
            day,
            calls: row?.calls ?? 0,
            tokensIn: row?.tokens_in ?? 0,
            tokensOut: row?.tokens_out ?? 0,
            costUsd: (row?.cost_micros ?? 0) / 1e6,
            capUsd: this.cfg.hosted ? this.cfg.dailyCap : null,
        };
    }

    /** Throws CostCapReached if a call this size (estimated high) could take today past the cap. */
    check(promptTokens: number, maxTokensOut: number): void {
        if (!this.cfg.hosted) return;
        const estimate = this.micros(promptTokens, maxTokensOut);
        const spent = this.today().costUsd * 1e6;
        if (spent + estimate > this.cfg.dailyCap * 1e6) {
            throw new CostCapReached(
                `today's model spending ($${(spent / 1e6).toFixed(4)}) is at the daily cap of $${this.cfg.dailyCap.toFixed(2)}; mail waits until tomorrow`,
            );
        }
    }

    record(tokensIn: number, tokensOut: number): void {
        this.db.run(
            `INSERT INTO usage (day, calls, tokens_in, tokens_out, cost_micros) VALUES ($day, 1, $i, $o, $c)
             ON CONFLICT (day) DO UPDATE SET calls = calls + 1, tokens_in = tokens_in + $i,
             tokens_out = tokens_out + $o, cost_micros = cost_micros + $c`,
            {
                day: dayOf(this.now()),
                i: tokensIn,
                o: tokensOut,
                c: this.micros(tokensIn, tokensOut),
            },
        );
    }
}
