import * as accounts from "./core/accounts.ts";
import type { Ctx, P } from "./core/context.ts";
import * as engine from "./core/engine.ts";
import * as messages from "./core/messages.ts";
import { ApiError, badRequest, forbidden, notFound } from "./errors.ts";
import { MailError } from "./mail/mailbox.ts";
import {
    BY_NAME,
    isChange,
    OPERATIONS,
    type Operation,
    type OpName,
    type Param,
} from "./operations.ts";
import { cleanLine, iso } from "./text.ts";
import { VERSION } from "./version.ts";

/** Who is calling. */
export type Principal =
    | { kind: "operator" }
    | { kind: "anonymous" }
    | { kind: "session" }
    | { kind: "token"; scope: "read" | "write" };

export interface CallResult {
    status: number;
    data: unknown;
    retryAfter?: number;
}

type Sync = (ctx: Ctx, p: P) => unknown;
type Io = (ctx: Ctx, p: P, dryRun: boolean) => Promise<unknown>;

function status(ctx: Ctx) {
    const n = ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM accounts")?.n ?? 0;
    return {
        version: VERSION,
        model: {
            configured: ctx.model.configured,
            label: ctx.model.label,
            hosted: ctx.model.hosted,
        },
        usage: ctx.cost.today(),
        accounts: n,
        encryption: ctx.box !== null,
        keepTextDays: ctx.settings.keepTextDays,
        keepLogDays: ctx.settings.keepLogDays,
    };
}

function listTokens(ctx: Ctx) {
    const rows = ctx.db.all<{
        id: number;
        label: string;
        scope: string;
        created_at: number;
        last_used_at: number | null;
    }>("SELECT id, label, scope, created_at, last_used_at FROM api_tokens ORDER BY id");
    return {
        tokens: rows.map((r) => ({
            id: r.id,
            label: r.label,
            scope: r.scope,
            createdAt: iso(r.created_at),
            lastUsedAt: iso(r.last_used_at),
        })),
    };
}

function createToken(ctx: Ctx, p: P) {
    const label = cleanLine(String(p.label));
    if (label === "") throw badRequest("label is required");
    const scope = (p.scope as "read" | "write" | undefined) ?? "read";
    const t = ctx.auth.createToken(label.slice(0, 80), scope);
    return { id: t.id, label, scope, token: t.token };
}

function revokeToken(ctx: Ctx, p: P) {
    const r = ctx.db.run("DELETE FROM api_tokens WHERE id = $id", { id: p.token as number });
    if (r.changes === 0) throw notFound("no such token");
    return { removed: p.token };
}

const SYNC: Partial<Record<OpName, Sync>> = {
    getStatus: status,
    listAccounts: accounts.listAccounts,
    createAccount: accounts.createAccount,
    getAccount: accounts.getAccount,
    updateAccount: accounts.updateAccount,
    deleteAccount: accounts.deleteAccount,
    listMessages: messages.listMessages,
    searchMessages: messages.searchMessages,
    getMessage: messages.getMessage,
    updateDraft: messages.updateDraft,
    discardDraft: messages.discardDraft,
    listAudit: messages.listAudit,
    listTokens,
    createToken,
    revokeToken,
};

const IO: Partial<Record<OpName, Io>> = {
    testAccount: (ctx, p, dry) => engine.testAccount(ctx, p.account as number, dry),
    syncAccount: async (ctx, p, dry) => {
        const row = accounts.accountRow(ctx, p.account);
        if (dry) return { wouldSync: row.email };
        return { report: await engine.syncAccount(ctx, row.id) };
    },
    learnTone: (ctx, p, dry) =>
        engine.learnTone(ctx, p.account as number, (p.count as number | undefined) ?? 8, dry),
    applyMessage: (ctx, p, dry) => engine.applyMessage(ctx, p.message as number, dry),
    undoMessage: (ctx, p, dry) => engine.undoMessage(ctx, p.message as number, dry),
    retryMessage: (ctx, p, dry) => engine.retryMessage(ctx, p.message as number, dry),
    saveDraft: (ctx, p, dry) => engine.saveDraft(ctx, p.message as number, dry),
};

// Every operation has exactly one handler; checked when the module loads.
for (const o of OPERATIONS) {
    if (o.name !== "health" && (SYNC[o.name] === undefined) === (IO[o.name] === undefined))
        throw new Error(`operation ${o.name} needs exactly one handler`);
    if ((IO[o.name] !== undefined) !== (o.io === true))
        throw new Error(`operation ${o.name}: io flag`);
}

const TRUE = new Set(["true", "1", "on", "yes"]);
const FALSE = new Set(["false", "0", "off", "no"]);

/**
 * Checks one value against its declared type. `loose` accepts the string forms that URLs,
 * forms and command lines carry ("12", "true", "a,b" or one item per line).
 */
function coerce(param: Param, value: unknown, loose: boolean): unknown {
    const fail = (what: string) => badRequest(`${param.name} must be ${what}`);
    switch (param.type) {
        case "string": {
            if (typeof value !== "string") throw fail("a string");
            if (param.max !== undefined && value.length > param.max * 2)
                throw fail(`at most ${param.max} characters`);
            if (param.enum && !param.enum.includes(value))
                throw fail(`one of ${param.enum.join(", ")}`);
            return value;
        }
        case "integer": {
            const n =
                loose && typeof value === "string" && /^-?\d{1,16}$/.test(value.trim())
                    ? Number(value)
                    : value;
            if (typeof n !== "number" || !Number.isSafeInteger(n)) throw fail("an integer");
            if (param.min !== undefined && n < param.min) throw fail(`at least ${param.min}`);
            if (param.max !== undefined && n > param.max) throw fail(`at most ${param.max}`);
            return n;
        }
        case "boolean": {
            if (typeof value === "boolean") return value;
            if (loose && typeof value === "string" && TRUE.has(value)) return true;
            if (loose && typeof value === "string" && FALSE.has(value)) return false;
            throw fail("true or false");
        }
        case "string[]": {
            const list =
                loose && typeof value === "string"
                    ? value
                          .split(/[\n,]/)
                          .map((s) => s.trim())
                          .filter(Boolean)
                    : value;
            if (
                !Array.isArray(list) ||
                list.length > 500 ||
                !list.every((s) => typeof s === "string" && s.length <= 254)
            )
                throw fail("a list of strings");
            return list;
        }
    }
}

const DRY_RUN: Param = {
    name: "dryRun",
    in: "body",
    type: "boolean",
    required: false,
    description: "",
};

/** Validates a call's parameters against the operation's table entry. Unknown names are errors. */
export function validate(
    op: Operation,
    raw: P,
    fromStrings: boolean,
): { params: P; dryRun: boolean } {
    const known = new Map(op.params.map((x) => [x.name, x]));
    if (isChange(op)) known.set("dryRun", DRY_RUN);
    for (const key of Object.keys(raw))
        if (!known.has(key)) throw badRequest(`unknown parameter ${key}`);
    const params: P = {};
    for (const param of known.values()) {
        let value = Object.hasOwn(raw, param.name) ? raw[param.name] : undefined;
        const loose = fromStrings || param.in !== "body";
        if (loose && value === "" && param.type === "string[]") value = [];
        // An empty form field clears a text setting, but means "not given" for anything else.
        if (
            value === null ||
            (loose && value === "" && (param.type !== "string" || param.in !== "body"))
        )
            value = undefined;
        if (value === undefined) {
            if (param.required) throw badRequest(`${param.name} is required`);
            continue;
        }
        params[param.name] = coerce(param, value, loose);
    }
    const dryRun = params.dryRun === true;
    delete params.dryRun;
    return { params, dryRun };
}

interface Route {
    op: Operation;
    pattern: RegExp;
    names: string[];
}

/** The JSON API: every operation in OPERATIONS, with its access rules and dry runs. */
export class Api {
    readonly ctx: Ctx;
    private readonly routes: Route[];

    constructor(ctx: Ctx) {
        this.ctx = ctx;
        this.routes = OPERATIONS.map((o) => {
            const names: string[] = [];
            const source = o.path.replace(/\{(\w+)\}/g, (_m, name: string) => {
                names.push(name);
                return "([^/]+)";
            });
            return { op: o, pattern: new RegExp(`^${source}$`), names };
        });
    }

    /** The operation for a request path, its path parameters, or "method" if only the method is wrong. */
    match(
        method: string,
        path: string,
    ): { op: Operation; params: Record<string, string> } | "method" | null {
        let wrongMethod = false;
        for (const route of this.routes) {
            const m = route.pattern.exec(path);
            if (!m) continue;
            if (route.op.method !== method) {
                wrongMethod = true;
                continue;
            }
            const params: Record<string, string> = {};
            route.names.forEach((name, i) => {
                params[name] = decodeURIComponent(m[i + 1] as string);
            });
            return { op: route.op, params };
        }
        return wrongMethod ? "method" : null;
    }

    /** Calls one operation. Errors the caller can act on become a status and a message. */
    async call(
        principal: Principal,
        ip: string,
        name: string,
        raw: P,
        fromStrings = false,
    ): Promise<CallResult> {
        try {
            const op = BY_NAME.get(name);
            if (op === undefined) throw new ApiError(404, `no operation called ${name}`);
            this.authorize(op, principal, ip);
            const { params, dryRun } = validate(op, raw, fromStrings);
            return await this.run(op, params, dryRun);
        } catch (err) {
            if (err instanceof ApiError) {
                return {
                    status: err.status,
                    data: { error: err.message },
                    ...(err.retryAfter === null ? {} : { retryAfter: err.retryAfter }),
                };
            }
            if (err instanceof MailError)
                return { status: 502, data: { error: `mailbox: ${err.message}` } };
            if (err instanceof URIError) return { status: 400, data: { error: "malformed URL" } };
            throw err;
        }
    }

    private authorize(op: Operation, who: Principal, ip: string): void {
        if (op.access === "public" || who.kind === "operator") return;
        if (who.kind === "anonymous")
            throw new ApiError(401, "sign in first, or send an API token");
        if (op.access === "session" && who.kind !== "session")
            throw forbidden("API tokens are managed from the web app or the server's CLI");
        if (who.kind === "token" && isChange(op) && who.scope !== "write")
            throw forbidden("this API token is read-only");
        this.ctx.limiter.take(
            isChange(op) ? "apiWrite" : "apiRead",
            who.kind === "token" ? `token:${ip}` : "session",
        );
    }

    private async run(op: Operation, params: P, dryRun: boolean): Promise<CallResult> {
        const ctx = this.ctx;
        if (op.name === "health") {
            ctx.db.get("SELECT 1");
            return { status: 200, data: { status: "ok", name: "inboxkeeper", version: VERSION } };
        }
        const io = IO[op.name as OpName];
        if (io) {
            const result = await io(ctx, params, dryRun);
            return { status: 200, data: dryRun ? { dryRun: true, result } : result };
        }
        const work = () => (SYNC[op.name as OpName] as Sync)(ctx, params);
        if (!isChange(op)) return { status: 200, data: work() };
        if (dryRun) return { status: 200, data: { dryRun: true, result: ctx.db.rollback(work) } };
        return { status: op.name.startsWith("create") ? 201 : 200, data: ctx.db.tx(work) };
    }
}
