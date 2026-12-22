import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { type CallResult, validate } from "./api.ts";
import type { Client } from "./client.ts";
import { ApiError } from "./errors.ts";
import { isChange, OPERATIONS, type Operation } from "./operations.ts";
import { VERSION } from "./version.ts";

// An MCP server over stdio (newline-delimited JSON-RPC 2.0). By default its tools only read:
// status, accounts, the day's decisions, search, a message's decision and the audit log. With
// --allow-actions it also offers apply, undo, retry, sync and the draft tools, each a dry run
// unless the call says dryRun: false. Accounts, rules and tokens are never tools, and nothing
// here can send mail.

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const toolName = (op: Operation) => op.name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

function inputSchema(op: Operation) {
    const properties: Record<string, unknown> = {};
    for (const p of op.params) {
        const type =
            p.type === "string[]" ? { type: "array", items: { type: "string" } } : { type: p.type };
        properties[p.name] = {
            ...type,
            description: p.description,
            ...(p.enum ? { enum: [...p.enum] } : {}),
        };
    }
    if (isChange(op)) {
        properties.dryRun = {
            type: "boolean",
            default: true,
            description:
                "Show what would happen without changing anything. Set false to make the change.",
        };
    }
    return {
        type: "object",
        properties,
        required: op.params.filter((p) => p.required).map((p) => p.name),
        additionalProperties: false,
    };
}

type Message = {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
};

export class McpServer {
    private readonly client: Client;
    private readonly ops: Operation[];

    constructor(client: Client, opts: { allowActions?: boolean } = {}) {
        this.client = client;
        this.ops = OPERATIONS.filter(
            (o) => o.mcp === "read" || (o.mcp === "action" && opts.allowActions === true),
        );
    }

    tools() {
        return this.ops.map((op) => ({
            name: toolName(op),
            description: `${op.summary}.${isChange(op) ? " A dry run unless dryRun is false." : ""}`,
            inputSchema: inputSchema(op),
            annotations: { readOnlyHint: !isChange(op), destructiveHint: false },
        }));
    }

    /** Answers one JSON-RPC message; null for notifications, which get no answer. */
    async handle(msg: Message): Promise<Record<string, unknown> | null> {
        const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
        const error = (code: number, message: string) => ({
            jsonrpc: "2.0",
            id: msg.id ?? null,
            error: { code, message },
        });
        if (msg.id === undefined) return null;
        switch (msg.method) {
            case "initialize": {
                const asked = String(msg.params?.protocolVersion ?? "");
                return reply({
                    protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
                    capabilities: { tools: {} },
                    serverInfo: { name: "inboxkeeper", version: VERSION },
                });
            }
            case "ping":
                return reply({});
            case "tools/list":
                return reply({ tools: this.tools() });
            case "tools/call": {
                const name = String(msg.params?.name ?? "");
                const op = this.ops.find((o) => toolName(o) === name);
                if (op === undefined) return error(-32602, `unknown tool ${name}`);
                const args = {
                    ...((msg.params?.arguments as Record<string, unknown> | undefined) ?? {}),
                };
                if (isChange(op)) args.dryRun = args.dryRun !== false;
                let r: CallResult;
                try {
                    // Unknown names, types and enums are refused before a client builds a request.
                    validate(op, args, false);
                    r = await this.client.call(op.name, args);
                } catch (err) {
                    if (!(err instanceof ApiError)) throw err;
                    r = { status: err.status, data: { error: err.message } };
                }
                return reply({
                    content: [{ type: "text", text: JSON.stringify(r.data, null, 2) }],
                    isError: r.status >= 400,
                });
            }
            default:
                return error(-32601, `method not found: ${msg.method}`);
        }
    }
}

export async function serveStdio(
    server: McpServer,
    input: Readable,
    output: Writable,
): Promise<void> {
    const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    for await (const line of lines) {
        if (line.trim() === "") continue;
        let msg: Message;
        try {
            msg = JSON.parse(line);
        } catch {
            output.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`,
            );
            continue;
        }
        const answer = await server.handle(msg).catch((err: unknown) => ({
            jsonrpc: "2.0",
            id: msg.id ?? null,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        }));
        if (answer !== null) output.write(`${JSON.stringify(answer)}\n`);
    }
}
