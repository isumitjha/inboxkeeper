import type { Auth } from "../auth.ts";
import type { Settings } from "../config.ts";
import type { SecretBox } from "../crypto.ts";
import type { Db } from "../db.ts";
import { ApiError } from "../errors.ts";
import type { Limiter } from "../limits.ts";
import type { Connector } from "../mail/mailbox.ts";
import type { Model } from "../model/client.ts";
import type { CostMeter } from "../model/cost.ts";

export type P = Record<string, unknown>;

/** Runs one job at a time per key: a sync and an undo on the same mailbox never interleave. */
export class Locks {
    private readonly tails = new Map<number, Promise<unknown>>();

    run<T>(key: number, fn: () => Promise<T>): Promise<T> {
        const before = this.tails.get(key) ?? Promise.resolve();
        const result = before.then(fn, fn);
        const tail = result.catch(() => {});
        this.tails.set(key, tail);
        void tail.then(() => {
            if (this.tails.get(key) === tail) this.tails.delete(key);
        });
        return result;
    }
}

export interface Ctx {
    db: Db;
    /** The address the web app is opened at, for links. */
    baseUrl: string;
    /** Null when INBOXKEEPER_SECRET_KEY is not set: nothing that needs a password works then. */
    box: SecretBox | null;
    auth: Auth;
    limiter: Limiter;
    settings: Settings;
    model: Model;
    cost: CostMeter;
    connect: Connector;
    locks: Locks;
    now: () => number;
    log: (message: string) => void;
}

export function needBox(ctx: Ctx): SecretBox {
    if (ctx.box === null)
        throw new ApiError(
            503,
            "INBOXKEEPER_SECRET_KEY is not set, so mailbox passwords can't be encrypted or read",
        );
    return ctx.box;
}

export type Actor = "assistant" | "rule" | "owner" | "system";

export function audit(
    ctx: Ctx,
    accountId: number | null,
    messageId: number | null,
    actor: Actor,
    event: string,
    detail = "",
): void {
    ctx.db.run(
        "INSERT INTO audit (account_id, message_id, at, actor, event, detail) VALUES ($a, $m, $at, $actor, $e, $d)",
        { a: accountId, m: messageId, at: ctx.now(), actor, e: event, d: detail.slice(0, 1000) },
    );
}
