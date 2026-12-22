import { describe, expect, it } from "vitest";
import { matchTotp, totp } from "../src/auth.ts";
import { BASE, Browser, code, PASSWORD, secretOn, setUp, world } from "./helpers.ts";

async function login(b: Browser, password: string, otp: string) {
    await b.get("/login");
    return b.post("/login", { _csrf: b.csrf(), password, code: otp, next: "/accounts" });
}

describe("sign-in", () => {
    it("matches the RFC 6238 test vector", () => {
        // "12345678901234567890" in base32; at 59 seconds the 8-digit code is 94287082.
        expect(totp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 1)).toBe("287082");
        expect(matchTotp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", "287 082", 59_000)).toBe(1);
        expect(matchTotp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", "287082", 200_000)).toBeNull();
    });

    it("starts with setup instructions, and every page sends visitors to sign in", async () => {
        const w = world();
        const b = new Browser(w.app);
        const home = await b.get("/");
        expect(home.status).toBe(303);
        expect(home.headers.get("location")).toBe("/login?next=%2F");
        await b.get("/login");
        expect(b.lastHtml).toContain("inboxkeeper login-link");
        expect((await b.request("/api/accounts")).status).toBe(401);
    });

    it("sets up with a one-time link, then signs in with password and code", async () => {
        const w = world();
        const { secret } = await setUp(w);
        // The link worked once.
        const again = new Browser(w.app);
        const token = w.app.ctx.auth.createLink();
        await again.get(`/link?token=${token}`);
        expect((await again.post("/link", { _csrf: again.csrf(), token })).status).toBe(303);
        await again.get(`/link?token=${token}`);
        expect(again.lastHtml).toContain("expired");

        const b = new Browser(w.app, "198.51.100.20");
        w.now.ms += 60_000;
        expect((await login(b, "wrong password 1234", code(w, secret))).status).toBe(401);
        const ok = await login(b, PASSWORD, code(w, secret));
        expect(ok.status).toBe(303);
        expect(ok.headers.get("location")).toBe("/accounts");
        expect((await b.get("/accounts")).status).toBe(200);
        // The same code can't sign in a second time.
        const other = new Browser(w.app, "198.51.100.21");
        expect((await login(other, PASSWORD, code(w, secret))).status).toBe(401);
        // Signing out ends the session.
        await b.get("/");
        await b.post("/logout", { _csrf: b.csrf() });
        expect((await b.get("/")).status).toBe(303);
    });

    it("uses a link once, even when the same form is sent twice", async () => {
        const w = world();
        const token = w.app.ctx.auth.createLink();
        const b = new Browser(w.app);
        const other = new Browser(w.app, "198.51.100.66");
        // Both open the link while it is still valid, then both press the button.
        await b.get(`/link?token=${token}`);
        await other.get(`/link?token=${token}`);
        expect((await b.post("/link", { _csrf: b.csrf(), token })).status).toBe(303);
        expect((await other.post("/link", { _csrf: other.csrf(), token })).status).toBe(400);
        expect(other.cookies.has("__Host-ik_session")).toBe(false);
    });

    it("signs every other browser out when the password and code are reset", async () => {
        const w = world();
        const { secret } = await setUp(w);
        const a = new Browser(w.app, "198.51.100.70");
        w.now.ms += 60_000;
        await login(a, PASSWORD, code(w, secret));
        expect((await a.get("/accounts")).status).toBe(200);
        // Recovery: a fresh link, then a new password and code.
        const r = new Browser(w.app, "198.51.100.71");
        const token = w.app.ctx.auth.createLink();
        await r.get(`/link?token=${token}`);
        await r.post("/link", { _csrf: r.csrf(), token });
        await r.get("/setup");
        const fresh = secretOn(r.lastHtml);
        const reset = await r.post("/setup", {
            _csrf: r.csrf(),
            secret: fresh,
            password: "an entirely new passphrase",
            confirm: "an entirely new passphrase",
            code: code(w, fresh),
        });
        expect(reset.status).toBe(303);
        expect((await a.get("/accounts")).status).toBe(303);
        expect((await r.get("/accounts")).status).toBe(200);
    });

    it("sends people only to paths on this server after sign-in and forms", async () => {
        const w = world();
        const { secret } = await setUp(w);
        const b = new Browser(w.app, "198.51.100.72");
        w.now.ms += 60_000;
        await b.get("/login");
        const res = await b.post("/login", {
            _csrf: b.csrf(),
            password: PASSWORD,
            code: code(w, secret),
            next: "/a/..//evil.example",
        });
        expect(res.headers.get("location")).toBe("/");
        await b.get("/settings");
        const form = await b.post("/do", {
            _op: "createToken",
            _csrf: b.csrf(),
            label: "x",
            _back: "/\\evil.example",
        });
        expect(form.status).toBe(200);
        const back = await b.post("/do", {
            _op: "revokeToken",
            _csrf: b.csrf(),
            token: "1",
            _back: "/%2e%2e//evil.example",
        });
        expect(back.headers.get("location")).toBe("/");
    });

    it("expires links after 15 minutes", async () => {
        const w = world();
        const b = new Browser(w.app);
        const token = w.app.ctx.auth.createLink();
        await b.get(`/link?token=${token}`);
        const csrf = b.csrf();
        w.now.ms += 16 * 60_000;
        expect((await b.post("/link", { _csrf: csrf, token })).status).toBe(400);
    });

    it("lets only a fresh link session change the password and code", async () => {
        const w = world();
        const { secret } = await setUp(w);
        const b = new Browser(w.app, "198.51.100.30");
        w.now.ms += 60_000;
        await login(b, PASSWORD, code(w, secret));
        expect((await b.get("/setup")).status).toBe(403);
    });

    it("rejects mismatched passwords, short ones and wrong codes during setup", async () => {
        const w = world();
        const b = new Browser(w.app);
        const token = w.app.ctx.auth.createLink();
        await b.get(`/link?token=${token}`);
        await b.post("/link", { _csrf: b.csrf(), token });
        await b.get("/setup");
        const secret = secretOn(b.lastHtml);
        const post = (password: string, confirm: string, otp: string) =>
            b.post("/setup", { _csrf: b.csrf(), secret, password, confirm, code: otp });
        expect((await post(PASSWORD, "something else entirely", code(w, secret))).status).toBe(400);
        expect((await post("short", "short", code(w, secret))).status).toBe(400);
        expect((await post(PASSWORD, PASSWORD, "000000")).status).toBe(400);
        expect(w.app.ctx.auth.ownerReady()).toBe(false);
    });

    it("limits password guessing per address, without locking the owner out", async () => {
        const w = world();
        const { secret } = await setUp(w);
        const b = new Browser(w.app, "198.51.100.40");
        let last = 0;
        for (let i = 0; i < 11; i++)
            last = (await login(b, `guess number ${i} abc`, "123456")).status;
        expect(last).toBe(429);
        // Many failures from many addresses don't block the owner elsewhere.
        for (let i = 0; i < 60; i++)
            await login(new Browser(w.app, `203.0.113.${i + 1}`), `guess ${i} from afar`, "123456");
        w.now.ms += 60_000;
        const owner = await login(new Browser(w.app, "198.51.100.99"), PASSWORD, code(w, secret));
        expect(owner.status).toBe(303);
        // Over 70 sign-ins, each running scrypt at its real cost: slow CI runners need longer.
    }, 30_000);
});

describe("forms and the API from a browser", () => {
    it("need the page's CSRF token and the same origin", async () => {
        const w = world();
        const { b } = await setUp(w);
        await b.get("/settings");
        const csrf = b.csrf();
        const form = { _op: "createToken", label: "laptop", _back: "/settings" };
        expect((await b.post("/do", form)).status).toBe(403);
        expect(
            (await b.post("/do", { ...form, _csrf: csrf }, { origin: "https://evil.example" }))
                .status,
        ).toBe(403);
        expect(
            (await b.post("/do", { ...form, _csrf: csrf }, { "sec-fetch-site": "cross-site" }))
                .status,
        ).toBe(403);
        expect((await b.post("/do", { ...form, _csrf: csrf })).status).toBe(200);
        // JSON API with the session cookie: the header token is required for changes.
        const api = (headers: Record<string, string>) =>
            b.request("/api/tokens", {
                method: "POST",
                headers: { "content-type": "application/json", ...headers },
                body: JSON.stringify({ label: "x" }),
            });
        expect((await api({})).status).toBe(403);
        expect((await api({ "x-csrf-token": csrf })).status).toBe(201);
        // A plain cross-site form can't post JSON.
        expect(
            (
                await b.request("/api/tokens", {
                    method: "POST",
                    headers: { "content-type": "text/plain", "x-csrf-token": csrf },
                    body: '{"label":"x"}',
                })
            ).status,
        ).toBe(415);
    });

    it("API tokens are read-only unless made for writing, and can't make tokens", async () => {
        const w = world();
        const id = await w.account();
        const read = w.app.ctx.auth.createToken("read", "read").token;
        const write = w.app.ctx.auth.createToken("write", "write").token;
        const b = new Browser(w.app);
        const req = (token: string, method: string, path: string, body?: unknown) =>
            b.request(path, {
                method,
                headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
                ...(body ? { body: JSON.stringify(body) } : {}),
            });
        expect((await req(read, "GET", "/api/accounts")).status).toBe(200);
        expect((await req(read, "PATCH", `/api/accounts/${id}`, { rules: "x" })).status).toBe(403);
        expect((await req(write, "PATCH", `/api/accounts/${id}`, { rules: "x" })).status).toBe(200);
        expect((await req(write, "POST", "/api/tokens", { label: "more" })).status).toBe(403);
        expect((await req("ik_not-a-token", "GET", "/api/accounts")).status).toBe(401);
        expect((await req(write, "GET", "/api/health")).status).toBe(200);
    });

    it("sets secure, host-only, HttpOnly cookies", async () => {
        const w = world();
        const b = new Browser(w.app);
        const res = await b.request("/login");
        const cookie = res.headers.getSetCookie().join("\n");
        expect(BASE.startsWith("https:")).toBe(true);
        expect(cookie).toMatch(
            /__Host-ik_csrf=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure/,
        );
    });
});
