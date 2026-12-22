import { CATEGORIES } from "./model/decision.ts";
import { isChange, OPERATIONS, type Param } from "./operations.ts";

// openapi.json is generated from the operations table (`inboxkeeper openapi`), and a test checks
// that the committed file matches.

type Schema = Record<string, unknown>;

const str = { type: "string" };
const int = { type: "integer" };
const bool = { type: "boolean" };
const num = { type: "number" };
const nullable = (s: Schema) => ({ ...s, nullable: true });
const time = { type: "string", format: "date-time" };
const strings = { type: "array", items: str };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const obj = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
    type: "object",
    properties,
    required,
});
const list = (key: string, item: Schema, extra: Record<string, Schema> = {}) =>
    obj({ [key]: { type: "array", items: item }, ...extra });
const STATUS = {
    type: "string",
    enum: ["suggested", "applied", "partial", "undone", "failed", "skipped"],
};

const SCHEMAS: Record<string, Schema> = {
    Error: obj({ error: str }),
    Health: obj({ status: str, name: str, version: str }),
    Status: obj({
        version: str,
        model: obj({ configured: bool, label: str, hosted: bool }),
        usage: obj({
            day: str,
            calls: int,
            tokensIn: int,
            tokensOut: int,
            costUsd: num,
            capUsd: nullable(num),
        }),
        accounts: int,
        encryption: bool,
        keepTextDays: int,
        keepLogDays: int,
    }),
    Account: obj({
        id: int,
        name: str,
        email: str,
        host: str,
        port: int,
        username: str,
        active: bool,
        mode: { type: "string", enum: ["suggest", "auto"] },
        allowHostedModel: bool,
        drafts: bool,
        rules: str,
        allowSenders: strings,
        denySenders: strings,
        folders: obj(Object.fromEntries(CATEGORIES.map((c) => [c, nullable(str)]))),
        extraFolders: strings,
        labels: strings,
        toneGuide: str,
        digest: bool,
        digestHour: int,
        draftsFolder: nullable(str),
        knownFolders: strings,
        lastSyncAt: nullable(time),
        lastError: nullable(str),
        createdAt: time,
    }),
    AccountList: list("accounts", ref("Account")),
    AccountResult: obj({ account: ref("Account") }),
    TestResult: obj({
        ok: bool,
        error: nullable(str),
        folders: strings,
        missing: strings,
        draftsFolder: nullable(str),
    }),
    SyncResult: obj({
        report: obj({
            fetched: int,
            sorted: int,
            skipped: int,
            failed: int,
            waiting: nullable(str),
        }),
    }),
    ToneResult: obj({ toneGuide: str, samples: int }),
    Message: obj({
        id: int,
        accountId: int,
        account: str,
        folder: str,
        from: obj({ name: str, address: str }),
        subject: str,
        receivedAt: time,
        automated: bool,
        status: STATUS,
        category: nullable({ type: "string", enum: [...CATEGORIES] }),
        reason: str,
        source: { type: "string", enum: ["model", "rule", "system"] },
        text: nullable({
            type: "string",
            description: "Only when INBOXKEEPER_KEEP_TEXT_DAYS is above 0",
        }),
        actions: {
            type: "array",
            items: obj({
                type: { type: "string", enum: ["move", "flag", "mark_read", "label"] },
                target: nullable(str),
                status: {
                    type: "string",
                    enum: ["suggested", "applied", "failed", "undone", "skipped"],
                },
                error: nullable(str),
            }),
        },
        draft: nullable(
            obj({
                status: { type: "string", enum: ["proposed", "saved", "discarded"] },
                to: str,
                subject: str,
                body: nullable(str),
                warnings: strings,
                savedTo: nullable(str),
                savedAt: nullable(time),
            }),
        ),
    }),
    MessageList: list("messages", ref("Message"), { day: str, hasMore: bool }),
    SearchResult: list("messages", ref("Message"), { hasMore: bool }),
    MessageResult: obj({ message: ref("Message") }),
    AuditEntry: obj({
        at: time,
        accountId: nullable(int),
        messageId: nullable(int),
        actor: { type: "string", enum: ["assistant", "rule", "owner", "system"] },
        event: str,
        detail: str,
    }),
    MessageDetail: obj({
        message: ref("Message"),
        audit: { type: "array", items: ref("AuditEntry") },
    }),
    AuditList: list("entries", ref("AuditEntry")),
    TokenList: list(
        "tokens",
        obj({ id: int, label: str, scope: str, createdAt: time, lastUsedAt: nullable(time) }),
    ),
    TokenResult: obj({ id: int, label: str, scope: str, token: str }),
    Removed: obj({ removed: int }),
};

function schemaOf(p: Param): Schema {
    const base: Schema = p.type === "string[]" ? { type: "array", items: str } : { type: p.type };
    if (p.enum) base.enum = [...p.enum];
    if (p.type === "string" && p.max !== undefined) base.maxLength = p.max;
    if (p.type === "integer" && p.max !== undefined) base.maximum = p.max;
    if (p.type === "integer" && p.min !== undefined) base.minimum = p.min;
    if (p.secret) base.writeOnly = true;
    return base;
}

const ERRORS = {
    "400": "Invalid parameters",
    "401": "Sign in first, or send an API token",
    "403": "Not allowed (read-only token, or another site)",
    "404": "Not found",
    "409": "Conflicts with the current state",
    "429": "Rate limited; see Retry-After",
    "502": "The mailbox refused or could not be reached",
};

export function buildOpenApi(serverUrl = "http://localhost:8080"): Record<string, unknown> {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const op of OPERATIONS) {
        const body = op.params.filter((p) => p.in === "body");
        const change = isChange(op);
        const parameters: Schema[] = op.params
            .filter((p) => p.in !== "body")
            .map((p) => ({
                name: p.name,
                in: p.in,
                required: p.required,
                description: p.description,
                schema: schemaOf(p),
            }));
        if (change) {
            parameters.push({
                name: "dryRun",
                in: "query",
                required: false,
                description:
                    "Check the change and say what would happen, without doing it; the answer is { dryRun: true, result }",
                schema: bool,
            });
        }
        const responses: Record<string, unknown> = {
            [change && op.name.startsWith("create") ? "201" : "200"]: {
                description: "OK",
                content: { "application/json": { schema: ref(op.result) } },
            },
        };
        for (const [code, description] of Object.entries(ERRORS)) {
            responses[code] = {
                description,
                content: { "application/json": { schema: ref("Error") } },
            };
        }
        const entry: Record<string, unknown> = {
            operationId: op.name,
            summary: op.summary,
            description: `Access: ${op.access}.${op.mcp ? ` MCP tool (${op.mcp}).` : ""}`,
            parameters,
            responses,
        };
        if (body.length > 0) {
            const props = [
                ...body,
                ...(change ? [{ name: "dryRun", type: "boolean", description: "" } as Param] : []),
            ];
            entry.requestBody = {
                required: body.some((p) => p.required),
                content: {
                    "application/json": {
                        schema: {
                            type: "object",
                            additionalProperties: false,
                            properties: Object.fromEntries(
                                props.map((p) => [
                                    p.name,
                                    {
                                        ...schemaOf(p),
                                        ...(p.description ? { description: p.description } : {}),
                                    },
                                ]),
                            ),
                            required: body.filter((p) => p.required).map((p) => p.name),
                        },
                    },
                },
            };
        }
        if (op.access !== "public")
            entry.security =
                op.access === "session" ? [{ session: [] }] : [{ bearer: [] }, { session: [] }];
        paths[op.path] = { ...paths[op.path], [op.method.toLowerCase()]: entry };
    }
    return {
        openapi: "3.0.3",
        info: {
            title: "inboxkeeper API",
            // The API contract's own version, separate from the package's.
            version: "1",
            description:
                "The API behind every inboxkeeper page, the CLI and the MCP server. Send an API token as `Authorization: Bearer ik_…`. Every change accepts `dryRun`. Nothing in this API can send, forward or delete mail.",
            license: { name: "AGPL-3.0-only" },
        },
        servers: [{ url: serverUrl }],
        paths,
        components: {
            schemas: SCHEMAS,
            securitySchemes: {
                bearer: {
                    type: "http",
                    scheme: "bearer",
                    description: "An API token (ik_…); read-only unless created with scope write",
                },
                session: {
                    type: "apiKey",
                    in: "header",
                    name: "x-csrf-token",
                    description: "The owner's browser session cookie plus the page's CSRF token",
                },
            },
        },
    };
}
