import type { Api, CallResult, Principal } from "./api.ts";
import { localPath, newSecret, newTotpSecret, otpauthUri, type Session } from "./auth.ts";
import { ApiError } from "./errors.ts";
import { ipKey } from "./limits.ts";
import { buildOpenApi } from "./openapi.ts";
import { BY_NAME, isChange } from "./operations.ts";
import * as pages from "./pages.ts";
import { STYLE } from "./style.ts";
import { dayOf, dayRange } from "./text.ts";

const SECURITY_HEADERS: Record<string, string> = {
    // No scripts at all, no images or frames from anywhere, forms only post back here.
    "content-security-policy":
        "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

export interface WebOptions {
    api: Api;
    /** The public origin, such as https://mail.example.com. https turns on secure cookies. */
    baseUrl: string;
    log?: (message: string) => void;
}

interface Visit {
    req: Request;
    url: URL;
    ip: string;
    cookies: Map<string, string>;
    setCookies: string[];
    csrfSeed: string;
    session: Session | null;
}

function parseCookies(header: string | null): Map<string, string> {
    const out = new Map<string, string>();
    for (const part of (header ?? "").split(";")) {
        const i = part.indexOf("=");
        if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    return out;
}

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });

const page = (status: number, body: string) =>
    new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

const redirect = (to: string) => new Response(null, { status: 303, headers: { location: to } });

const SESSION = { kind: "session" } as const satisfies Principal;

/**
 * Every route: the JSON API, the pages, the form posts behind them, sign-in and the health
 * check. Pages and forms call the same API operations as any other client.
 */
export class Web {
    private readonly api: Api;
    private readonly secure: boolean;
    private readonly origin: string;
    private readonly log: (message: string) => void;
    private readonly openapi: string;

    constructor(o: WebOptions) {
        this.api = o.api;
        this.origin = new URL(o.baseUrl).origin;
        this.secure = this.origin.startsWith("https:");
        this.log = o.log ?? (() => {});
        this.openapi = JSON.stringify(buildOpenApi(o.baseUrl), null, 2);
    }

    private get ctx() {
        return this.api.ctx;
    }

    /** `__Host-` cookies can't be set by subdomains or over plain HTTP. */
    private cookieName(base: string): string {
        return this.secure ? `__Host-${base}` : base;
    }

    private cookie(base: string, value: string, maxAgeSeconds: number): string {
        return `${this.cookieName(base)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${this.secure ? "; Secure" : ""}`;
    }

    async handle(req: Request, ip: string): Promise<Response> {
        let res: Response;
        const cookies = parseCookies(req.headers.get("cookie"));
        const seed = cookies.get(this.cookieName("ik_csrf"));
        const visit: Visit = {
            req,
            url: new URL(req.url),
            ip,
            cookies,
            setCookies: [],
            csrfSeed: seed && /^[\w-]{20,100}$/.test(seed) ? seed : "",
            session: null,
        };
        visit.session = this.ctx.auth.session(cookies.get(this.cookieName("ik_session")));
        try {
            res = await this.route(visit);
        } catch (err) {
            if (err instanceof ApiError && err.status === 429) {
                res = page(
                    429,
                    pages.noticePage(this.chrome(visit), "Slow down", err.message, "/login"),
                );
                if (err.retryAfter) res.headers.set("retry-after", String(err.retryAfter));
            } else {
                this.log(
                    `request failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
                );
                res = new Response("Something went wrong.", {
                    status: 500,
                    headers: { "content-type": "text/plain" },
                });
            }
        }
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
        if (this.secure) res.headers.set("strict-transport-security", "max-age=31536000");
        if (!res.headers.has("cache-control")) res.headers.set("cache-control", "no-store");
        for (const c of visit.setCookies) res.headers.append("set-cookie", c);
        return res;
    }

    private sessionToken(v: Visit): string | undefined {
        return v.cookies.get(this.cookieName("ik_session"));
    }

    /** A token for this browser's forms, bound to its CSRF cookie and its session. */
    private csrf(v: Visit): string {
        if (v.csrfSeed === "") {
            v.csrfSeed = newSecret(24);
            v.setCookies.push(this.cookie("ik_csrf", v.csrfSeed, 400 * 86_400));
        }
        return this.ctx.auth.sign("csrf", `${v.csrfSeed}\u0000${this.sessionToken(v) ?? ""}`);
    }

    private csrfValid(v: Visit, token: string | null | undefined): boolean {
        if (v.csrfSeed === "" || !token) return false;
        return this.ctx.auth.checkSigned(
            "csrf",
            `${v.csrfSeed}\u0000${this.sessionToken(v) ?? ""}`,
            token,
        );
    }

    /** Browsers say where a request came from; anything from another site is refused. */
    private sameOrigin(v: Visit): boolean {
        const origin = v.req.headers.get("origin");
        const site = v.req.headers.get("sec-fetch-site");
        return (
            (origin === null || origin === this.origin) &&
            (site === null || site === "same-origin" || site === "none")
        );
    }

    private chrome(v: Visit): pages.Chrome {
        return {
            signedIn: v.session !== null,
            csrf: this.csrf(v),
            path: v.url.pathname + v.url.search,
        };
    }

    private startSession(v: Visit, via: Session["via"]): void {
        this.ctx.auth.endSession(this.sessionToken(v));
        const token = this.ctx.auth.createSession(via);
        v.cookies.set(this.cookieName("ik_session"), token);
        v.setCookies.push(this.cookie("ik_session", token, 14 * 86_400));
    }

    private async form(v: Visit): Promise<URLSearchParams | null> {
        if (
            !(v.req.headers.get("content-type") ?? "").startsWith(
                "application/x-www-form-urlencoded",
            )
        )
            return null;
        return new URLSearchParams(await v.req.text());
    }

    private async route(v: Visit): Promise<Response> {
        const path = v.url.pathname;
        const method = v.req.method === "HEAD" ? "GET" : v.req.method;
        if (path === "/healthz") return this.health();
        if (path === "/static/style.css")
            return new Response(STYLE, {
                headers: {
                    "content-type": "text/css; charset=utf-8",
                    "cache-control": "public, max-age=3600",
                },
            });
        if (path === "/openapi.json")
            return new Response(this.openapi, {
                headers: { "content-type": "application/json; charset=utf-8" },
            });
        if (path.startsWith("/api/")) return this.apiRequest(v, method, path);
        if (path === "/login") return this.login(v, method);
        if (path === "/link") return this.link(v, method);
        if (path === "/setup") return this.setup(v, method);
        if (path === "/logout") return method === "POST" ? this.logout(v) : redirect("/");
        if (v.session === null) {
            if (method !== "GET") return redirect("/login");
            return redirect(`/login?next=${encodeURIComponent(path + v.url.search)}`);
        }
        if (path === "/do") return method === "POST" ? this.formPost(v) : redirect("/");
        if (method !== "GET")
            return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
        return this.pageRoute(v, path);
    }

    private health(): Response {
        try {
            this.ctx.db.get("SELECT 1");
            return json(200, { status: "ok" });
        } catch {
            return json(503, { status: "unavailable" });
        }
    }

    private call(v: Visit, op: string, params: Record<string, unknown> = {}): Promise<CallResult> {
        return this.api.call(SESSION, v.ip, op, params, true);
    }

    // --- the JSON API -----------------------------------------------------------------------

    private async apiRequest(v: Visit, method: string, path: string): Promise<Response> {
        const found = this.api.match(method, path);
        if (found === null) return json(404, { error: "no such API route" });
        if (found === "method") return json(405, { error: "method not allowed" });
        const { op, params } = found;
        const raw: Record<string, unknown> = { ...params };
        let principal: Principal = { kind: "anonymous" };
        const auth = v.req.headers.get("authorization");
        if (auth !== null) {
            const scope = auth.startsWith("Bearer ")
                ? this.ctx.auth.tokenScope(auth.slice(7).trim())
                : null;
            if (scope === null)
                return json(401, { error: "invalid API token" }, { "www-authenticate": "Bearer" });
            principal = { kind: "token", scope };
        } else if (v.session !== null) {
            principal = SESSION;
        }
        if (isChange(op)) {
            if (!this.sameOrigin(v))
                return json(403, { error: "cross-origin requests are not accepted" });
            // Browser sessions need the page's CSRF token; API tokens are not sent by browsers.
            if (
                principal.kind === "session" &&
                !this.csrfValid(v, v.req.headers.get("x-csrf-token"))
            )
                return json(403, { error: "missing or wrong x-csrf-token header" });
            const body = await v.req.text();
            if (body.trim() !== "") {
                // A form on another site can't send JSON without asking first, and we never say yes.
                if (!(v.req.headers.get("content-type") ?? "").startsWith("application/json"))
                    return json(415, { error: "send JSON with content-type application/json" });
                let parsed: unknown;
                try {
                    parsed = JSON.parse(body);
                } catch {
                    return json(400, { error: "the body is not valid JSON" });
                }
                if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
                    return json(400, { error: "the body must be a JSON object" });
                for (const [k, val] of Object.entries(parsed)) {
                    if (k === "__proto__")
                        return json(400, { error: "unknown parameter __proto__" });
                    if (!Object.hasOwn(params, k)) raw[k] = val;
                }
            }
            for (const [k, val] of v.url.searchParams) {
                if (k !== "dryRun") return json(400, { error: `unknown query parameter ${k}` });
                raw.dryRun = val === "true";
            }
        } else {
            for (const [k, val] of v.url.searchParams) {
                if (k === "__proto__") return json(400, { error: "unknown parameter __proto__" });
                if (!Object.hasOwn(params, k)) raw[k] = val;
            }
        }
        const r = await this.api.call(principal, v.ip, op.name, raw);
        return json(r.status, r.data, r.retryAfter ? { "retry-after": String(r.retryAfter) } : {});
    }

    // --- sign-in ----------------------------------------------------------------------------

    private async login(v: Visit, method: string): Promise<Response> {
        const ready = this.ctx.auth.ownerReady();
        if (method === "GET") {
            if (v.session) return redirect("/");
            const next = localPath(v.url.searchParams.get("next"), "/");
            return page(200, pages.loginPage(this.chrome(v), ready, null, next));
        }
        if (method !== "POST") return new Response("Method not allowed", { status: 405 });
        const form = await this.form(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, form.get("_csrf")))
            return page(
                403,
                pages.loginPage(this.chrome(v), ready, "The form expired; try again.", "/"),
            );
        const next = localPath(form.get("next"), "/");
        this.ctx.limiter.take("loginIp", ipKey(v.ip));
        const ok = await this.ctx.auth.verifyOwner(
            form.get("password") ?? "",
            form.get("code") ?? "",
        );
        if (!ok) {
            this.log(`failed sign-in from ${v.ip}`);
            return page(
                401,
                pages.loginPage(this.chrome(v), ready, "The password or the code is wrong.", next),
            );
        }
        this.startSession(v, "password");
        return redirect(next);
    }

    /**
     * One-time links: opening one only shows a button, so link previews and scanners can't use
     * it up; pressing it (a POST with this browser's CSRF token) signs in.
     */
    private async link(v: Visit, method: string): Promise<Response> {
        if (method === "GET") {
            const token = v.url.searchParams.get("token") ?? "";
            const valid = token.length > 0 && this.ctx.auth.peekLink(token);
            return page(valid ? 200 : 400, pages.linkPage(this.chrome(v), token, valid));
        }
        if (method !== "POST") return new Response("Method not allowed", { status: 405 });
        const form = await this.form(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, form.get("_csrf")))
            return page(403, pages.linkPage(this.chrome(v), "", false));
        this.ctx.limiter.take("linkIp", ipKey(v.ip));
        if (!this.ctx.auth.consumeLink(form.get("token") ?? ""))
            return page(400, pages.linkPage(this.chrome(v), "", false));
        this.startSession(v, "link");
        v.session = this.ctx.auth.session(this.sessionToken(v));
        return redirect(this.ctx.auth.ownerReady() ? "/" : "/setup");
    }

    private async setup(v: Visit, method: string): Promise<Response> {
        if (!this.ctx.auth.canSetUp(v.session))
            return page(
                403,
                pages.noticePage(
                    this.chrome(v),
                    "Use a one-time link",
                    "The password and sign-in code are changed after signing in with a fresh link: run inboxkeeper login-link on the server.",
                    "/",
                ),
            );
        if (method === "GET") {
            const secret = newTotpSecret();
            return page(
                200,
                pages.setupPage(this.chrome(v), secret, otpauthUri(secret, "owner"), null),
            );
        }
        if (method !== "POST") return new Response("Method not allowed", { status: 405 });
        const form = await this.form(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, form.get("_csrf")))
            return redirect("/setup");
        const secret = form.get("secret") ?? "";
        const password = form.get("password") ?? "";
        const again = (error: string) =>
            page(400, pages.setupPage(this.chrome(v), secret, otpauthUri(secret, "owner"), error));
        if (password !== (form.get("confirm") ?? ""))
            return again("The two passwords are different.");
        const error = await this.ctx.auth.setOwner(password, secret, form.get("code") ?? "");
        if (error) return again(error);
        // Every session ended with the change; this browser continues with a new one.
        this.startSession(v, "password");
        return redirect("/");
    }

    private async logout(v: Visit): Promise<Response> {
        const form = await this.form(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, form.get("_csrf")))
            return redirect("/");
        this.ctx.auth.endSession(this.sessionToken(v));
        v.setCookies.push(this.cookie("ik_session", "", 0));
        return redirect("/login");
    }

    // --- pages ------------------------------------------------------------------------------

    private async pageRoute(v: Visit, path: string): Promise<Response> {
        const c = this.chrome(v);
        const get = async <T>(op: string, params: Record<string, unknown> = {}): Promise<T> => {
            const r = await this.call(v, op, params);
            if (r.status >= 400) throw new PageError(r);
            return r.data as T;
        };
        try {
            if (path === "/") {
                const q = v.url.searchParams;
                const today = dayOf(this.ctx.now());
                const asked = q.get("day") ?? "";
                const day =
                    /^\d{4}-\d{2}-\d{2}$/.test(asked) && !Number.isNaN(Date.parse(asked))
                        ? asked
                        : today;
                const account = /^\d{1,9}$/.test(q.get("account") ?? "")
                    ? Number(q.get("account"))
                    : null;
                const [start] = dayRange(day);
                const prev = dayOf(start - 1);
                const next = day < today ? dayOf(start + 36 * 3_600_000) : null;
                const list = await get<{ messages: pages.MessageJson[] }>("listMessages", {
                    day,
                    ...(account ? { account: String(account) } : {}),
                });
                const accounts = await get<{ accounts: pages.AccountJson[] }>("listAccounts");
                const status = await get<pages.StatusJson>("getStatus");
                return page(
                    200,
                    pages.todayPage(
                        c,
                        day,
                        prev,
                        next,
                        accounts.accounts,
                        account,
                        list.messages,
                        status,
                    ),
                );
            }
            const m = /^\/m\/(\d{1,15})$/.exec(path);
            if (m) {
                const r = await get<{ message: pages.MessageJson; audit: pages.AuditJson[] }>(
                    "getMessage",
                    { message: m[1] },
                );
                return page(200, pages.messageDetailPage(c, r.message, r.audit));
            }
            if (path === "/accounts") {
                const accounts = await get<{ accounts: pages.AccountJson[] }>("listAccounts");
                return page(
                    200,
                    pages.accountsPage(
                        c,
                        accounts.accounts,
                        await get<pages.StatusJson>("getStatus"),
                    ),
                );
            }
            const a = /^\/accounts\/(\d{1,15})$/.exec(path);
            if (a) {
                const r = await get<{ account: pages.AccountJson }>("getAccount", {
                    account: a[1],
                });
                return page(
                    200,
                    pages.accountPage(c, r.account, await get<pages.StatusJson>("getStatus")),
                );
            }
            if (path === "/search") {
                const q = (v.url.searchParams.get("q") ?? "").trim().slice(0, 200);
                const found =
                    q === ""
                        ? null
                        : await get<{ messages: pages.MessageJson[]; hasMore: boolean }>(
                              "searchMessages",
                              { q },
                          );
                return page(200, pages.searchPage(c, q, found));
            }
            if (path === "/activity") {
                const r = await get<{ entries: pages.AuditJson[] }>("listAudit", { limit: "300" });
                return page(200, pages.activityPage(c, r.entries));
            }
            if (path === "/settings") {
                const status = await get<pages.StatusJson>("getStatus");
                const tokens = await get<{
                    tokens: {
                        id: number;
                        label: string;
                        scope: string;
                        createdAt: string;
                        lastUsedAt: string | null;
                    }[];
                }>("listTokens");
                return page(200, pages.settingsPage(c, status, tokens.tokens));
            }
            return page(404, pages.noticePage(c, "Not found", "There is no such page."));
        } catch (err) {
            if (!(err instanceof PageError)) throw err;
            const r = err.result;
            return page(
                r.status,
                pages.noticePage(
                    c,
                    r.status === 404 ? "Not found" : "That didn't work",
                    (r.data as { error: string }).error,
                ),
            );
        }
    }

    /** A form on one of our pages, running one API operation as the signed-in owner. */
    private async formPost(v: Visit): Promise<Response> {
        const form = await this.form(v);
        const c = this.chrome(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, form.get("_csrf")))
            return page(403, pages.noticePage(c, "Form expired", "Reload the page and try again."));
        const back = localPath(form.get("_back"), "/");
        const name = form.get("_op") ?? "";
        const op = BY_NAME.get(name);
        if (op === undefined || !isChange(op))
            return page(400, pages.noticePage(c, "That didn't work", "Unknown action.", back));
        const raw: Record<string, unknown> = {};
        for (const param of op.params) {
            const values = form.getAll(param.name);
            if (values.length > 0) raw[param.name] = values[values.length - 1];
        }
        const r = await this.call(v, name, raw);
        if (r.status >= 400) {
            const error = (r.data as { error: string }).error;
            return page(
                r.status,
                pages.noticePage(
                    c,
                    r.status === 429 ? "Slow down" : "That didn't work",
                    error,
                    back,
                ),
            );
        }
        if (name === "createToken")
            return page(200, pages.tokenPage(c, (r.data as { token: string }).token));
        if (name === "createAccount")
            return redirect(`/accounts/${(r.data as { account: { id: number } }).account.id}`);
        if (name === "testAccount") {
            const acct = await this.call(v, "getAccount", { account: raw.account });
            return page(
                200,
                pages.testPage(
                    c,
                    (acct.data as { account: pages.AccountJson }).account,
                    r.data as Parameters<typeof pages.testPage>[2],
                ),
            );
        }
        return redirect(back);
    }
}

class PageError extends Error {
    readonly result: CallResult;

    constructor(result: CallResult) {
        super("page data");
        this.result = result;
    }
}
