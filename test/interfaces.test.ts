import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { HttpClient, LocalClient } from "../src/client.ts";
import { isHosted, loadConfig, loadModel } from "../src/config.ts";
import { McpServer, serveStdio } from "../src/mcp.ts";
import { OpenAiCompatible } from "../src/model/client.ts";
import { buildOpenApi } from "../src/openapi.ts";
import { OPERATIONS } from "../src/operations.ts";
import { VERSION } from "../src/version.ts";
import { ANON, BASE, Browser, decision, mail, settings, world } from "./helpers.ts";

function io(env: Record<string, string> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    return {
        io: { env, out: (t: string) => out.push(t), err: (t: string) => err.push(t) },
        out: () => out.join(""),
        err: () => err.join(""),
    };
}

describe("the OpenAPI contract", () => {
    it("is the committed openapi.json, generated from the operations table", () => {
        const committed = JSON.parse(
            readFileSync(new URL("../openapi.json", import.meta.url), "utf8"),
        );
        expect(committed).toEqual(buildOpenApi());
    });

    it("describes every operation the API answers, and nothing else", () => {
        const w = world();
        const doc = buildOpenApi() as {
            paths: Record<string, Record<string, { operationId: string }>>;
        };
        const documented = Object.entries(doc.paths).flatMap(([path, ops]) =>
            Object.entries(ops).map(
                ([method, o]) => `${method.toUpperCase()} ${path} ${o.operationId}`,
            ),
        );
        expect(documented.sort()).toEqual(
            OPERATIONS.map((o) => `${o.method} ${o.path} ${o.name}`).sort(),
        );
        for (const op of OPERATIONS) {
            const found = w.app.api.match(op.method, op.path.replace(/\{\w+\}/g, "1"));
            expect(found === null || found === "method" ? null : found.op.name).toBe(op.name);
        }
    });

    it("reports the running version from package.json", async () => {
        const w = world();
        const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
        expect(VERSION).toBe(pkg.version);
        expect((await w.call("health", {}, ANON)).data).toEqual({
            status: "ok",
            name: "inboxkeeper",
            version: VERSION,
        });
    });
});

describe("the MCP server", () => {
    it("offers only read tools by default", async () => {
        const w = world();
        const mcp = new McpServer(new LocalClient(w.app.api));
        const init = await mcp.handle({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-06-18" },
        });
        expect(init?.result).toMatchObject({
            protocolVersion: "2025-06-18",
            serverInfo: { name: "inboxkeeper", version: VERSION },
        });
        const tools = mcp.tools();
        expect(tools.map((t) => t.name).sort()).toEqual([
            "get_account",
            "get_message",
            "get_status",
            "list_accounts",
            "list_audit",
            "list_messages",
            "search_messages",
        ]);
        expect(tools.every((t) => t.annotations.readOnlyHint)).toBe(true);
        const call = await mcp.handle({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "undo_message", arguments: { message: 1 } },
        });
        expect(call?.error).toMatchObject({ code: -32602 });
    });

    it("with --allow-actions adds actions, as dry runs by default, but never accounts, rules or tokens", async () => {
        const w = world();
        const id = await w.account();
        w.model.answer = () => decision({ category: "newsletters", reason: "News." });
        w.deliver(mail({ subject: "News" }));
        await w.sync(id);
        const mcp = new McpServer(new LocalClient(w.app.api), { allowActions: true });
        const names = mcp.tools().map((t) => t.name);
        expect(names).toContain("apply_message");
        expect(names).toContain("save_draft");
        for (const never of [
            "create_account",
            "update_account",
            "delete_account",
            "learn_tone",
            "test_account",
            "create_token",
            "list_tokens",
        ])
            expect(names).not.toContain(never);
        const m = (await w.call("listMessages", {})).data.messages[0];
        const dry = await mcp.handle({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "apply_message", arguments: { message: m.id } },
        });
        expect(
            JSON.parse(
                (dry as { result: { content: { text: string }[] } }).result.content[0]?.text ??
                    "{}",
            ),
        ).toMatchObject({ dryRun: true });
        expect(w.srv.box("INBOX").messages).toHaveLength(1);
    });

    it("speaks newline-delimited JSON-RPC over stdio", async () => {
        const w = world();
        const input = new PassThrough();
        const output = new PassThrough();
        const lines: string[] = [];
        output.on("data", (d: Buffer) => lines.push(...d.toString().trim().split("\n")));
        const done = serveStdio(new McpServer(new LocalClient(w.app.api)), input, output);
        input.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_status", arguments: {} } })}\n`,
        );
        input.write("not json\n");
        input.end();
        await done;
        expect(JSON.parse(lines[0] ?? "{}").result.isError).toBe(false);
        expect(JSON.parse(lines[1] ?? "{}").error.code).toBe(-32700);
    });
});

describe("the CLI", () => {
    it("prints help, its version, and a fresh key", async () => {
        const h = io();
        expect(await main(["help"], h.io)).toBe(0);
        expect(h.out()).toContain("never sends");
        const v = io();
        await main(["--version"], v.io);
        expect(v.out().trim()).toBe(VERSION);
        const k = io();
        await main(["key"], k.io);
        expect(Buffer.from(k.out().trim(), "base64")).toHaveLength(32);
    });

    it("runs operations on the local database as dry runs unless --yes, and keeps passwords off the command line", async () => {
        const dir = mkdtempSync(join(tmpdir(), "inboxkeeper-"));
        const env = {
            INBOXKEEPER_DATA_DIR: dir,
            INBOXKEEPER_SECRET_KEY: Buffer.alloc(32, 3).toString("base64"),
        };
        const onLine = io(env);
        expect(
            await main(
                [
                    "create-account",
                    "--name",
                    "x",
                    "--email",
                    "a@example.net",
                    "--host",
                    "imap.example.net",
                    "--password",
                    "hunter22",
                ],
                onLine.io,
            ),
        ).toBe(1);
        expect(onLine.err()).toContain("--password-file");
        const file = join(dir, "pw.txt");
        writeFileSync(file, "app-pass-123\n");
        const args = [
            "create-account",
            "--name",
            "x",
            "--email",
            "a@example.net",
            "--host",
            "imap.example.net",
            "--password-file",
            file,
        ];
        const dry = io(env);
        expect(await main(args, dry.io)).toBe(0);
        expect(dry.err()).toContain("Dry run");
        const list = io(env);
        await main(["list-accounts"], list.io);
        expect(JSON.parse(list.out()).accounts).toHaveLength(0);
        expect(await main([...args, "--yes"], io(env).io)).toBe(0);
        const after = io(env);
        await main(["list-accounts"], after.io);
        expect(JSON.parse(after.out()).accounts).toHaveLength(1);
        expect(after.out()).not.toContain("app-pass-123");
        const link = io(env);
        expect(await main(["login-link"], link.io)).toBe(0);
        expect(link.out()).toMatch(/^http:\/\/localhost:8080\/link\?token=[\w-]{40,}\n$/);
    });

    it("talks to a server with an API token", async () => {
        const w = world();
        const token = w.app.ctx.auth.createToken("cli", "read").token;
        const b = new Browser(w.app);
        const client = new HttpClient("https://mail.example.com", token, (url, init) =>
            b.request(url.pathname + url.search, init),
        );
        expect((await client.call("getStatus", {})).status).toBe(200);
        const denied = await client.call(
            "updateAccount",
            { account: "1", rules: "x", dryRun: "false" },
            true,
        );
        expect(denied.status).toBe(403);
    });
});

describe("configuration", () => {
    it("tells your own machine from someone else's server", () => {
        for (const own of [
            "http://127.0.0.1:11434/v1",
            "http://localhost:8080/v1",
            "http://ollama:11434/v1",
            "http://192.168.1.20/v1",
            "http://[::1]:8080/v1",
            "http://gpu.local/v1",
        ])
            expect(isHosted(new URL(own)), own).toBe(false);
        for (const hosted of ["https://api.openai.example/v1", "https://8.8.8.8/v1"])
            expect(isHosted(new URL(hosted)), hosted).toBe(true);
    });

    it("needs a price for a hosted model so the cap works, and https to reach it", () => {
        const base = {
            INBOXKEEPER_MODEL_URL: "https://api.example.com/v1",
            INBOXKEEPER_MODEL: "m",
        };
        expect(() => loadModel(base)).toThrow(/INBOXKEEPER_MODEL_PRICE/);
        expect(loadModel({ ...base, INBOXKEEPER_MODEL_PRICE: "0.15,0.60" })).toMatchObject({
            hosted: true,
            priceIn: 0.15,
            priceOut: 0.6,
            dailyCap: 1,
            maxInputTokens: 3000,
        });
        expect(() =>
            loadModel({
                ...base,
                INBOXKEEPER_MODEL_URL: "http://api.example.com/v1",
                INBOXKEEPER_MODEL_PRICE: "1,1",
            }),
        ).toThrow(/https/);
        expect(() => loadModel({ INBOXKEEPER_MODEL_URL: "http://user:pw@127.0.0.1/v1" })).toThrow(
            /password/,
        );
        expect(loadModel({})).toMatchObject({
            url: "http://127.0.0.1:11434/v1",
            hosted: false,
            name: "",
        });
    });

    it("needs the secret key to serve", () => {
        expect(() => loadConfig({}, { needKey: true })).toThrow(/INBOXKEEPER_SECRET_KEY/);
        expect(loadConfig({}).keepTextDays).toBe(0);
    });
});

describe("the model client", () => {
    it("asks an OpenAI-compatible endpoint for strict JSON, with the key only in the header", async () => {
        const sent: { url: string; init: RequestInit }[] = [];
        const cfg = {
            ...settings().model,
            url: "https://api.example.com/v1",
            name: "m",
            apiKey: "sk-test-not-real",
            hosted: true,
        };
        const model = new OpenAiCompatible(cfg, async (url, init) => {
            sent.push({ url, init });
            return new Response(
                JSON.stringify({
                    choices: [{ message: { content: decision() } }],
                    usage: { prompt_tokens: 12, completion_tokens: 3 },
                }),
            );
        });
        const r = await model.complete(
            [{ role: "user", content: "hi" }],
            { name: "x", schema: { type: "object" } },
            100,
        );
        expect(r).toEqual({ text: decision(), tokensIn: 12, tokensOut: 3 });
        const first = sent[0] as { url: string; init: RequestInit };
        expect(first.url).toBe("https://api.example.com/v1/chat/completions");
        expect((first.init.headers as Record<string, string>).authorization).toBe(
            "Bearer sk-test-not-real",
        );
        expect(first.init.redirect).toBe("error");
        const body = JSON.parse(String(first.init.body));
        expect(body).toMatchObject({
            model: "m",
            temperature: 0,
            max_tokens: 100,
            response_format: { type: "json_schema", json_schema: { name: "x", strict: true } },
        });
        expect(String(first.init.body)).not.toContain("sk-test");
        expect(model.label).toBe("m at api.example.com");
    });

    it("fails only the email for request errors, and waits for server, key or load errors", async () => {
        for (const [status, kind] of [
            [400, "ModelRefused"],
            [413, "ModelRefused"],
            [422, "ModelRefused"],
            [401, "ModelUnavailable"],
            [404, "ModelUnavailable"],
            [429, "ModelUnavailable"],
            [503, "ModelUnavailable"],
        ] as const) {
            const model = new OpenAiCompatible(
                settings().model,
                async () => new Response("no", { status }),
            );
            const err = await model
                .complete([{ role: "user", content: "x" }], null, 10)
                .catch((e: unknown) => e);
            expect((err as Error).constructor.name, String(status)).toBe(kind);
        }
    });

    it("falls back to JSON mode for servers without schemas, and reports outages without the key", async () => {
        const formats: unknown[] = [];
        const model = new OpenAiCompatible(
            { ...settings().model, apiKey: "sk-secret-value" },
            async (_url, init) => {
                const body = JSON.parse(String(init.body));
                formats.push(body.response_format);
                if (body.response_format.type === "json_schema")
                    return new Response("response_format json_schema is not supported", {
                        status: 400,
                    });
                return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
            },
        );
        await model.complete([{ role: "user", content: "hi" }], { name: "x", schema: {} }, 10);
        expect(formats).toEqual([
            { type: "json_schema", json_schema: { name: "x", schema: {}, strict: true } },
            { type: "json_object" },
        ]);
        const down = new OpenAiCompatible(
            { ...settings().model, apiKey: "sk-secret-value" },
            async () => {
                throw new Error("connect ECONNREFUSED");
            },
        );
        const err = (await down
            .complete([{ role: "user", content: "x" }], null, 10)
            .catch((e: unknown) => e)) as Error;
        expect(err.message).toMatch(/could not be reached/);
        expect(err.message).not.toContain("sk-secret");
    });
});

describe("arguments that would change a request's path", () => {
    // new URL() resolves dot segments away; the others could split a segment or decode into one.
    const UNSAFE = ["..", ".", "a/b", "a\\b", "%2e%2e", "%2f"];
    /** HTTP clients that record what they would send. */
    function recording() {
        const sent: string[] = [];
        const client = (base = BASE) =>
            new HttpClient(base, "ik_token", async (url, init) => {
                sent.push(`${init.method} ${url.pathname}`);
                return new Response("{}");
            });
        return { sent, client };
    }
    const callTool = async (mcp: McpServer, name: string, args: Record<string, unknown>) =>
        (
            (await mcp.handle({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: args },
            })) as { result: { isError: boolean } }
        ).result.isError;

    it("are refused by the HTTP client before anything is sent", async () => {
        const { sent, client } = recording();
        const http = client();
        for (const message of UNSAFE)
            expect((await http.call("getMessage", { message }, true)).status, message).toBe(400);
        expect(sent).toEqual([]);
        await http.call("getMessage", { message: 7 });
        await client(`${BASE}/mail/`).call("getMessage", { message: 7 });
        expect(sent).toEqual(["GET /api/messages/7", "GET /mail/api/messages/7"]);
    });

    it("are checked by the MCP server, with unknown names, types and enums", async () => {
        const { sent, client } = recording();
        expect(await callTool(new McpServer(client()), "get_message", { message: ".." })).toBe(
            true,
        );
        expect(sent).toEqual([]);
        const called: string[] = [];
        const mcp = new McpServer({
            call: async (op: string) => {
                called.push(op);
                return { status: 200, data: {} };
            },
        });
        expect(await callTool(mcp, "list_messages", { bogus: "1" })).toBe(true);
        expect(await callTool(mcp, "get_message", { message: "first" })).toBe(true);
        expect(await callTool(mcp, "list_messages", { category: "spam" })).toBe(true);
        expect(called).toEqual([]);
        expect(await callTool(mcp, "list_messages", {})).toBe(false);
        expect(called).toEqual(["listMessages"]);
    });
});
