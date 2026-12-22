import { type Api, type CallResult, validate } from "./api.ts";
import { BY_NAME, isChange } from "./operations.ts";

/** The API as the CLI and the MCP server see it: in this process, or on a server. */
export interface Client {
    call(op: string, params: Record<string, unknown>, fromStrings?: boolean): Promise<CallResult>;
}

/** Straight to the database, as the operator: for commands run on the server itself. */
export class LocalClient implements Client {
    private readonly api: Api;

    constructor(api: Api) {
        this.api = api;
    }

    call(op: string, params: Record<string, unknown>, fromStrings = false): Promise<CallResult> {
        return this.api.call({ kind: "operator" }, "local", op, params, fromStrings);
    }
}

type FetchLike = (url: URL, init: RequestInit) => Promise<Response>;

/** Over HTTP with an API token. */
export class HttpClient implements Client {
    private readonly base: string;
    private readonly token: string;
    private readonly fetch: FetchLike;

    constructor(base: string, token: string, fetchFn: FetchLike = fetch) {
        this.base = base.replace(/\/+$/, "");
        this.token = token;
        this.fetch = fetchFn;
    }

    async call(
        name: string,
        raw: Record<string, unknown>,
        fromStrings = false,
    ): Promise<CallResult> {
        const op = BY_NAME.get(name);
        if (op === undefined)
            return { status: 404, data: { error: `no operation called ${name}` } };
        let checked: ReturnType<typeof validate>;
        try {
            // Checked and typed here too, so command-line strings travel as proper JSON.
            checked = validate(op, raw, fromStrings);
        } catch (err) {
            return { status: 400, data: { error: (err as Error).message } };
        }
        const { params, dryRun } = checked;
        // new URL() resolves "." and ".." away, and a slash, backslash or percent sign could split
        // a segment or decode into one: any of them could send the call to another endpoint.
        const unsafe = op.params.find(
            (p) => p.in === "path" && /^\.{0,2}$|[/\\%]/.test(String(params[p.name])),
        );
        if (unsafe !== undefined)
            return {
                status: 400,
                data: {
                    error: `${unsafe.name} can't be empty, "." or "..", or contain /, \\ or %`,
                },
            };
        const path = op.path.replace(/\{(\w+)\}/g, (_m, key: string) =>
            encodeURIComponent(String(params[key])),
        );
        const url = new URL(this.base + path);
        if (url.pathname !== new URL(this.base).pathname.replace(/\/$/, "") + path)
            return { status: 400, data: { error: `${name} would not reach its own endpoint` } };
        const body: Record<string, unknown> = {};
        for (const p of op.params) {
            const value = params[p.name];
            if (value === undefined || p.in === "path") continue;
            if (p.in === "query") url.searchParams.set(p.name, String(value));
            else body[p.name] = value;
        }
        if (isChange(op) && dryRun) url.searchParams.set("dryRun", "true");
        const res = await this.fetch(url, {
            method: op.method,
            headers: {
                authorization: `Bearer ${this.token}`,
                "content-type": "application/json",
                accept: "application/json",
            },
            redirect: "error",
            signal: AbortSignal.timeout(300_000),
            ...(isChange(op) ? { body: JSON.stringify(body) } : {}),
        });
        const text = await res.text();
        let data: unknown;
        try {
            data = JSON.parse(text);
        } catch {
            data = { error: text.trim().slice(0, 300) || res.statusText };
        }
        return { status: res.status, data };
    }
}
