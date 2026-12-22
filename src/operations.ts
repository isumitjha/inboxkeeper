// Every API operation, in one table. The HTTP router, openapi.json, the CLI's commands and the
// MCP server's tools are all built from it, so none of them can drift from the others.

import { CATEGORIES } from "./model/decision.ts";

export type Method = "GET" | "POST" | "PATCH" | "DELETE";
export type ParamType = "string" | "integer" | "boolean" | "string[]";

export interface Param {
    name: string;
    in: "path" | "query" | "body";
    type: ParamType;
    required: boolean;
    description: string;
    enum?: readonly string[];
    /** Longest string, or largest integer. */
    max?: number;
    min?: number;
    /** Write-only: never echoed, never logged, and not accepted on the command line. */
    secret?: true;
}

/**
 * Who may call it: anyone (health), the owner (a browser session, an API token or the local
 * CLI), or only a browser session or the local CLI (API tokens can't mint API tokens).
 */
export type Access = "public" | "owner" | "session";

export interface Operation<N extends string = string> {
    name: N;
    method: Method;
    path: string;
    summary: string;
    access: Access;
    params: Param[];
    /** The schema in openapi.json that describes a successful answer. */
    result: string;
    /** An MCP tool: "read" always, "action" only when the server is started with --allow-actions. */
    mcp?: "read" | "action";
    /** Talks to a mailbox or the model: handles dry runs itself instead of in a rolled-back transaction. */
    io?: true;
}

const p = (
    name: string,
    type: ParamType,
    description: string,
    extra: Partial<Param> = {},
): Param => ({
    name,
    in: "path",
    type,
    required: true,
    description,
    ...extra,
});
const q = (
    name: string,
    type: ParamType,
    description: string,
    extra: Partial<Param> = {},
): Param => ({
    name,
    in: "query",
    type,
    required: false,
    description,
    ...extra,
});
const b = (
    name: string,
    type: ParamType,
    description: string,
    extra: Partial<Param> = {},
): Param => ({
    name,
    in: "body",
    type,
    required: false,
    description,
    ...extra,
});
const req = { required: true };

function op<const N extends string>(
    name: N,
    method: Method,
    path: string,
    summary: string,
    access: Access,
    params: Param[],
    result: string,
    extra: { mcp?: "read" | "action"; io?: true } = {},
): Operation<N> {
    return { name, method, path, summary, access, params, result, ...extra };
}

const ACCOUNT = p("account", "integer", "Account ID", { min: 1 });
const MESSAGE = p("message", "integer", "Message ID", { min: 1 });
const FOLDER_PARAMS = CATEGORIES.map((c) =>
    b(
        `folder${c.replace(/(^|_)([a-z])/g, (_m, _s, ch: string) => ch.toUpperCase())}`,
        "string",
        `Folder for ${c.replace("_", " ")} mail; empty keeps it in the inbox`,
        { max: 200 },
    ),
);

export const OPERATIONS = [
    op("health", "GET", "/api/health", "Server health and version", "public", [], "Health"),
    op(
        "getStatus",
        "GET",
        "/api/status",
        "The model, today's usage and the cost cap",
        "owner",
        [],
        "Status",
        {
            mcp: "read",
        },
    ),
    op(
        "listAccounts",
        "GET",
        "/api/accounts",
        "Mailboxes and their settings",
        "owner",
        [],
        "AccountList",
        {
            mcp: "read",
        },
    ),
    op(
        "createAccount",
        "POST",
        "/api/accounts",
        "Add a mailbox (IMAP over TLS with an app password)",
        "owner",
        [
            b("name", "string", "A name for it, such as Work", { ...req, max: 80 }),
            b("email", "string", "Its email address; reply drafts are from this address", {
                ...req,
                max: 254,
            }),
            b("host", "string", "IMAP server, such as imap.fastmail.com", { ...req, max: 253 }),
            b("port", "integer", "IMAP port with TLS (default 993)", { min: 1, max: 65535 }),
            b("username", "string", "IMAP username (default: the email address)", { max: 254 }),
            b("password", "string", "App password; stored encrypted, never shown again", {
                ...req,
                max: 500,
                secret: true,
            }),
        ],
        "AccountResult",
    ),
    op(
        "getAccount",
        "GET",
        "/api/accounts/{account}",
        "A mailbox and its rules",
        "owner",
        [ACCOUNT],
        "AccountResult",
        {
            mcp: "read",
        },
    ),
    op(
        "updateAccount",
        "PATCH",
        "/api/accounts/{account}",
        "Change a mailbox's connection, mode or rules",
        "owner",
        [
            ACCOUNT,
            b("name", "string", "A name for it", { max: 80 }),
            b("email", "string", "Its email address", { max: 254 }),
            b("host", "string", "IMAP server", { max: 253 }),
            b("port", "integer", "IMAP port with TLS", { min: 1, max: 65535 }),
            b("username", "string", "IMAP username", { max: 254 }),
            b("password", "string", "A new app password; empty keeps the current one", {
                max: 500,
                secret: true,
            }),
            b("active", "boolean", "Watch this mailbox"),
            b(
                "mode",
                "string",
                "suggest: you approve every action; auto: actions and drafts happen at once",
                {
                    enum: ["suggest", "auto"],
                },
            ),
            b("allowHostedModel", "boolean", "Allow this mailbox's mail to go to a hosted model"),
            b("drafts", "boolean", "Propose reply drafts"),
            b(
                "digest",
                "boolean",
                "Add a summary of the day before to the inbox each day (it is not sent)",
            ),
            b("digestHour", "integer", "From which hour, in the server's time zone (default 7)", {
                min: 0,
                max: 23,
            }),
            b("rules", "string", "Your rules in plain language", { max: 4000 }),
            b("toneGuide", "string", "How you write, for drafts", { max: 1500 }),
            b(
                "allowSenders",
                "string[]",
                "Addresses or domains whose mail always stays in the inbox",
            ),
            b(
                "denySenders",
                "string[]",
                "Addresses or domains whose mail is never sent to the model",
            ),
            b("extraFolders", "string[]", "More folders the assistant may move mail to"),
            b("labels", "string[]", "Labels (IMAP keywords) the assistant may add"),
            b("draftsFolder", "string", "Drafts folder; empty finds it", { max: 200 }),
            ...FOLDER_PARAMS,
        ],
        "AccountResult",
    ),
    op(
        "deleteAccount",
        "DELETE",
        "/api/accounts/{account}",
        "Forget a mailbox and its history here; its mail is not touched",
        "owner",
        [ACCOUNT],
        "Removed",
    ),
    op(
        "testAccount",
        "POST",
        "/api/accounts/{account}/test",
        "Sign in, list folders and report missing ones; changes nothing in the mailbox",
        "owner",
        [ACCOUNT],
        "TestResult",
        { io: true },
    ),
    op(
        "syncAccount",
        "POST",
        "/api/accounts/{account}/sync",
        "Fetch and sort new mail now",
        "owner",
        [ACCOUNT],
        "SyncResult",
        { io: true, mcp: "action" },
    ),
    op(
        "learnTone",
        "POST",
        "/api/accounts/{account}/tone",
        "Learn your writing style from a few sent emails (opt-in; they are not stored)",
        "owner",
        [
            ACCOUNT,
            b("count", "integer", "How many sent emails to read (default 8)", { min: 1, max: 20 }),
        ],
        "ToneResult",
        { io: true },
    ),
    op(
        "listMessages",
        "GET",
        "/api/messages",
        "One day's sorted mail with each decision and its reason",
        "owner",
        [
            q("account", "integer", "Only this account", { min: 1 }),
            q("day", "string", "YYYY-MM-DD in the server's time zone (default today)", { max: 10 }),
            q("category", "string", "Only this category", { enum: [...CATEGORIES] }),
            q("status", "string", "Only this status", {
                enum: ["suggested", "applied", "partial", "undone", "failed", "skipped"],
            }),
            q("limit", "integer", "At most this many (default 200)", { min: 1, max: 500 }),
        ],
        "MessageList",
        { mcp: "read" },
    ),
    op(
        "searchMessages",
        "GET",
        "/api/search",
        "Find sorted mail by sender, subject or the reason for its decision, newest first",
        "owner",
        [
            q(
                "q",
                "string",
                "Words to find; each must be in the sender, the subject, the reason or a kept excerpt",
                { ...req, max: 200 },
            ),
            q("account", "integer", "Only this account", { min: 1 }),
            q("category", "string", "Only this category", { enum: [...CATEGORIES] }),
            q("limit", "integer", "At most this many (default 50)", { min: 1, max: 200 }),
        ],
        "SearchResult",
        { mcp: "read" },
    ),
    op(
        "getMessage",
        "GET",
        "/api/messages/{message}",
        "A message's decision, draft and audit log",
        "owner",
        [MESSAGE],
        "MessageDetail",
        { mcp: "read" },
    ),
    op(
        "applyMessage",
        "POST",
        "/api/messages/{message}/apply",
        "Approve a suggested decision: carry out its actions",
        "owner",
        [MESSAGE],
        "MessageResult",
        { io: true, mcp: "action" },
    ),
    op(
        "undoMessage",
        "POST",
        "/api/messages/{message}/undo",
        "Undo the actions taken on a message",
        "owner",
        [MESSAGE],
        "MessageResult",
        { io: true, mcp: "action" },
    ),
    op(
        "retryMessage",
        "POST",
        "/api/messages/{message}/retry",
        "Sort a failed or skipped message again",
        "owner",
        [MESSAGE],
        "MessageResult",
        { io: true, mcp: "action" },
    ),
    op(
        "updateDraft",
        "PATCH",
        "/api/messages/{message}/draft",
        "Edit a proposed reply draft",
        "owner",
        [MESSAGE, b("body", "string", "The reply text", { ...req, max: 10_000 })],
        "MessageResult",
        { mcp: "action" },
    ),
    op(
        "saveDraft",
        "POST",
        "/api/messages/{message}/draft",
        "Approve a draft: save it to the mailbox's Drafts folder (it is never sent)",
        "owner",
        [MESSAGE],
        "MessageResult",
        { io: true, mcp: "action" },
    ),
    op(
        "discardDraft",
        "DELETE",
        "/api/messages/{message}/draft",
        "Discard a proposed draft (the mailbox is not touched)",
        "owner",
        [MESSAGE],
        "MessageResult",
        { mcp: "action" },
    ),
    op(
        "listAudit",
        "GET",
        "/api/audit",
        "The audit log: what was decided and done, by whom, and why",
        "owner",
        [
            q("account", "integer", "Only this account", { min: 1 }),
            q("limit", "integer", "At most this many (default 100)", { min: 1, max: 1000 }),
        ],
        "AuditList",
        { mcp: "read" },
    ),
    op("listTokens", "GET", "/api/tokens", "API tokens", "session", [], "TokenList"),
    op(
        "createToken",
        "POST",
        "/api/tokens",
        "Create an API token; it is shown once",
        "session",
        [
            b("label", "string", "What it is for", { ...req, max: 80 }),
            b("scope", "string", "read (default) or write", { enum: ["read", "write"] }),
        ],
        "TokenResult",
    ),
    op(
        "revokeToken",
        "DELETE",
        "/api/tokens/{token}",
        "Revoke an API token",
        "session",
        [p("token", "integer", "Token ID", { min: 1 })],
        "Removed",
    ),
];

export type OpName = (typeof OPERATIONS)[number]["name"];

export const BY_NAME = new Map<string, Operation>(OPERATIONS.map((o) => [o.name, o]));

/** Operations that change something run as dry runs on request (`dryRun`). */
export const isChange = (o: Operation) => o.method !== "GET";
