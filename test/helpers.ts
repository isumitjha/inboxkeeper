import type { Principal } from "../src/api.ts";
import { type App, openApp } from "../src/app.ts";
import { totp } from "../src/auth.ts";
import type { Settings } from "../src/config.ts";
import { imapConnector } from "../src/mail/imap.ts";
import type { Connector } from "../src/mail/mailbox.ts";
import type { ChatMessage, Completion, JsonSchema, Model } from "../src/model/client.ts";
import { ModelRefused, ModelUnavailable } from "../src/model/client.ts";
import { FakeImapServer, type ServerOptions } from "./fake-imap.ts";

export const BASE = "https://mail.example.com";
export const KEY = Buffer.alloc(32, 7);
export const OPERATOR: Principal = { kind: "operator" };
export const SESSION: Principal = { kind: "session" };
export const ANON: Principal = { kind: "anonymous" };

/** API answers in tests: their shapes are asserted, not declared. */
// biome-ignore lint/suspicious/noExplicitAny: tests read answers by asserting on them
type Answer = any;

export interface MailOptions {
    from?: string;
    fromName?: string;
    to?: string;
    subject?: string;
    id?: string | null;
    body?: string;
    html?: string;
    replyTo?: string;
    references?: string;
    headers?: Record<string, string>;
}

/** A plain RFC 5322 message. */
export function mail(o: MailOptions = {}): string {
    const from = o.from ?? "ben@example.org";
    const head = [
        `From: ${o.fromName ? `"${o.fromName}" ` : ""}<${from}>`,
        `To: ${o.to ?? "ana@example.net"}`,
        `Subject: ${o.subject ?? "Hello"}`,
        "Date: Fri, 11 Dec 2026 08:30:00 +0000",
        ...(o.id === null
            ? []
            : [`Message-ID: ${o.id ?? `<${Math.random().toString(36).slice(2)}@example.org>`}`]),
        ...(o.replyTo ? [`Reply-To: ${o.replyTo}`] : []),
        ...(o.references ? [`References: ${o.references}`] : []),
        ...Object.entries(o.headers ?? {}).map(([k, v]) => `${k}: ${v}`),
        "MIME-Version: 1.0",
        o.html
            ? "Content-Type: text/html; charset=utf-8"
            : "Content-Type: text/plain; charset=utf-8",
    ];
    return `${head.join("\r\n")}\r\n\r\n${o.html ?? o.body ?? "Can we meet on Tuesday?"}\r\n`;
}

/** The JSON a well-behaved model answers with. */
export function decision(
    d: { category?: string; reason?: string; actions?: unknown[]; draft?: string | null } = {},
): string {
    return JSON.stringify({
        category: d.category ?? "fyi",
        reason: d.reason ?? "Just so you know.",
        actions: d.actions ?? [],
        draft: d.draft ? { body: d.draft } : null,
    });
}

/** A model whose answers the test decides. Records every prompt it was given. */
export class FakeModel implements Model {
    configured = true;
    hosted = false;
    label = "fake model";
    readonly prompts: ChatMessage[][] = [];
    readonly schemas: (JsonSchema | null)[] = [];
    answer: (prompt: ChatMessage[]) => string = () => decision();
    down = false;
    /** Emails this model answers with a 400, as one too long for its context would get. */
    refuse: (prompt: ChatMessage[]) => boolean = () => false;
    tokens = { in: 1000, out: 200 };

    async complete(messages: ChatMessage[], schema: JsonSchema | null): Promise<Completion> {
        if (this.down) throw new ModelUnavailable("the model at localhost could not be reached");
        if (this.refuse(messages))
            throw new ModelRefused("the model answered 400: the request exceeds the context size");
        this.prompts.push(messages);
        this.schemas.push(schema);
        return {
            text: this.answer(messages),
            tokensIn: this.tokens.in,
            tokensOut: this.tokens.out,
        };
    }
}

export function settings(o: Partial<Settings> = {}): Settings {
    return {
        model: {
            url: "http://127.0.0.1:11434/v1",
            name: "test",
            apiKey: null,
            hosted: false,
            priceIn: 0,
            priceOut: 0,
            dailyCap: 1,
            maxInputTokens: 3000,
        },
        keepTextDays: 0,
        keepLogDays: 90,
        pollSeconds: 300,
        ...o,
    };
}

export interface World {
    app: App;
    now: { ms: number };
    model: FakeModel;
    /** One fake IMAP server per host name. */
    servers: Map<string, FakeImapServer>;
    srv: FakeImapServer;
    logs: string[];
    call: (
        op: string,
        params?: Record<string, unknown>,
        who?: Principal,
    ) => Promise<{ status: number; data: Answer }>;
    /** Adds an account on `host` (a fake server is made for it) and returns its ID. */
    account: (o?: {
        host?: string;
        email?: string;
        password?: string;
        settings?: Record<string, unknown>;
    }) => Promise<number>;
    deliver: (raw: string, o?: { host?: string; flags?: string[] }) => number;
    sync: (account: number) => Promise<Answer>;
}

export function world(
    o: {
        settings?: Partial<Settings>;
        dbPath?: string;
        key?: Buffer | null;
        server?: Partial<ServerOptions>;
    } = {},
): World {
    const now = { ms: Date.UTC(2026, 11, 11, 9, 0) };
    const model = new FakeModel();
    const servers = new Map<string, FakeImapServer>();
    const logs: string[] = [];
    const server = (host: string, password = "app-pass-123") => {
        let s = servers.get(host);
        if (!s) {
            s = new FakeImapServer({ user: "ana@example.net", password, ...o.server });
            servers.set(host, s);
        }
        return s;
    };
    const connect: Connector = (a) =>
        imapConnector({ transport: server(a.host).transport(), autoIdleDelay: 20 })(a);
    const app = openApp({
        dbPath: o.dbPath ?? ":memory:",
        baseUrl: BASE,
        settings: settings(o.settings),
        secretKey: o.key === undefined ? KEY : o.key,
        connect,
        model,
        now: () => now.ms,
        log: (m) => logs.push(m),
    });
    const call: World["call"] = async (op, params = {}, who = OPERATOR) =>
        (await app.api.call(who, "203.0.113.9", op, params)) as { status: number; data: Answer };
    const account: World["account"] = async (a = {}) => {
        const host = a.host ?? "imap.example.net";
        server(host, a.password ?? "app-pass-123");
        const r = await call("createAccount", {
            name: host,
            email: a.email ?? "ana@example.net",
            username: "ana@example.net",
            host,
            password: a.password ?? "app-pass-123",
        });
        if (r.status !== 201) throw new Error(`createAccount: ${JSON.stringify(r.data)}`);
        const id = r.data.account.id as number;
        if (a.settings) {
            const u = await call("updateAccount", { account: id, ...a.settings });
            if (u.status !== 200) throw new Error(`updateAccount: ${JSON.stringify(u.data)}`);
        }
        return id;
    };
    return {
        app,
        now,
        model,
        servers,
        get srv() {
            return server("imap.example.net");
        },
        logs,
        call,
        account,
        deliver: (raw, d = {}) =>
            server(d.host ?? "imap.example.net").deliver("INBOX", raw, {
                date: new Date(now.ms),
                ...(d.flags ? { flags: d.flags } : {}),
            }),
        sync: async (id) => {
            const r = await call("syncAccount", { account: id });
            if (r.status !== 200) throw new Error(`sync: ${JSON.stringify(r.data)}`);
            return r.data.report;
        },
    };
}

/** A browser with a cookie jar, talking to the server's handler directly (no port is bound). */
export class Browser {
    readonly cookies = new Map<string, string>();
    readonly app: App;
    readonly ip: string;
    lastHtml = "";

    constructor(app: App, ip = "198.51.100.7") {
        this.app = app;
        this.ip = ip;
    }

    async request(path: string, init: RequestInit = {}): Promise<Response> {
        const headers = new Headers(init.headers);
        if (this.cookies.size > 0)
            headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
        const res = await this.app.web.handle(
            new Request(`${BASE}${path}`, { ...init, headers }),
            this.ip,
        );
        for (const c of res.headers.getSetCookie()) {
            const [pair] = c.split(";");
            const [name, value] = (pair as string).split("=") as [string, string];
            if (/Max-Age=0/.test(c)) this.cookies.delete(name);
            else this.cookies.set(name, value);
        }
        return res;
    }

    async get(path: string): Promise<Response> {
        const res = await this.request(path);
        if ((res.headers.get("content-type") ?? "").startsWith("text/html"))
            this.lastHtml = await res.clone().text();
        return res;
    }

    /** The CSRF token of the last page loaded. */
    csrf(): string {
        const m = /name="_csrf" value="([^"]+)"/.exec(this.lastHtml);
        if (!m) throw new Error("no CSRF token on the last page");
        return m[1] as string;
    }

    post(path: string, form: Record<string, string>, headers: Record<string, string> = {}) {
        return this.request(path, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
            body: new URLSearchParams(form).toString(),
        });
    }

    /** Runs an API operation through a page form, the way a person clicking a button does. */
    async act(op: string, fields: Record<string, string>, from = "/") {
        await this.get(from);
        return this.post("/do", { _op: op, _csrf: this.csrf(), _back: from, ...fields });
    }
}

export const PASSWORD = "a long passphrase 42";

/** The secret shown on the setup page. */
export const secretOn = (html: string) =>
    (/name="secret" value="([A-Z2-7]{32})"/.exec(html)?.[1] ?? "") as string;
export const code = (w: World, secret: string, steps = 0) =>
    totp(secret, Math.floor(w.now.ms / 30_000) + steps);

/** The first sign-in: a one-time link from the CLI, then a password and an authenticator code. */
export async function setUp(
    w: World,
    b = new Browser(w.app),
): Promise<{ b: Browser; secret: string }> {
    const token = w.app.ctx.auth.createLink();
    await b.get(`/link?token=${token}`);
    const linked = await b.post("/link", { _csrf: b.csrf(), token });
    if (linked.headers.get("location") !== "/setup") throw new Error("link sign-in failed");
    await b.get("/setup");
    const secret = secretOn(b.lastHtml);
    const done = await b.post("/setup", {
        _csrf: b.csrf(),
        secret,
        password: PASSWORD,
        confirm: PASSWORD,
        code: code(w, secret),
    });
    if (done.status !== 303) throw new Error(`setup failed: ${done.status}`);
    return { b, secret };
}
