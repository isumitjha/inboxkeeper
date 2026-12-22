import { randomBytes } from "node:crypto";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { fold } from "./text.ts";

// node:sqlite is still marked experimental in Node 24 and 26; this module is the only place
// that touches it.

export const APP_ID = "inboxkeeper";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);
-- The one person who uses this server. The sign-in code secret is encrypted with the key from
-- the environment; the password is an scrypt hash.
CREATE TABLE IF NOT EXISTS owner (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_hash TEXT NOT NULL,
    totp_sealed TEXT NOT NULL,
    totp_last_step INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    via TEXT NOT NULL CHECK (via IN ('password', 'link')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS login_links (
    token_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
);
CREATE TABLE IF NOT EXISTS api_tokens (
    id INTEGER PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('read', 'write')),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
);
-- A mailbox. password_sealed is AES-256-GCM, bound to the account's ID. AUTOINCREMENT: an ID
-- is never given to a second account, so nothing that remembers one can reach another mailbox.
CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    username TEXT NOT NULL,
    password_sealed TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    mode TEXT NOT NULL DEFAULT 'suggest' CHECK (mode IN ('suggest', 'auto')),
    allow_hosted_model INTEGER NOT NULL DEFAULT 0,
    drafts INTEGER NOT NULL DEFAULT 1,
    rules TEXT NOT NULL DEFAULT '',
    allow_senders TEXT NOT NULL DEFAULT '[]',
    deny_senders TEXT NOT NULL DEFAULT '[]',
    folders TEXT NOT NULL DEFAULT '{}',
    extra_folders TEXT NOT NULL DEFAULT '[]',
    labels TEXT NOT NULL DEFAULT '[]',
    tone_guide TEXT NOT NULL DEFAULT '',
    -- Add a summary of the day before to the inbox, once a day from this hour (server time).
    digest INTEGER NOT NULL DEFAULT 0,
    digest_hour INTEGER NOT NULL DEFAULT 7,
    drafts_folder TEXT,
    known_folders TEXT NOT NULL DEFAULT '[]',
    uid_validity TEXT,
    last_uid INTEGER NOT NULL DEFAULT 0,
    last_sync_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
-- One row per email the assistant looked at: metadata and the decision, never the body unless
-- INBOXKEEPER_KEEP_TEXT_DAYS asks for a short excerpt.
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    folder TEXT NOT NULL,
    uid_validity TEXT NOT NULL,
    uid INTEGER NOT NULL,
    message_id TEXT,
    -- Sender, date, subject and size hashed: what tells two messages with one Message-ID apart.
    fingerprint TEXT,
    refs TEXT NOT NULL DEFAULT '[]',
    from_name TEXT NOT NULL DEFAULT '',
    from_addr TEXT NOT NULL DEFAULT '',
    reply_to TEXT,
    subject TEXT NOT NULL DEFAULT '',
    received_at INTEGER NOT NULL,
    automated INTEGER NOT NULL DEFAULT 0,
    excerpt TEXT,
    status TEXT NOT NULL CHECK (status IN ('suggested', 'applied', 'partial', 'undone', 'failed', 'skipped')),
    category TEXT,
    reason TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL CHECK (source IN ('model', 'rule', 'system')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (account_id, folder, uid_validity, uid)
);
CREATE INDEX IF NOT EXISTS messages_day ON messages (account_id, received_at);
CREATE INDEX IF NOT EXISTS messages_msgid ON messages (account_id, message_id);
CREATE TABLE IF NOT EXISTS actions (
    id INTEGER PRIMARY KEY,
    message_id INTEGER NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('move', 'flag', 'mark_read', 'label')),
    arg TEXT,
    status TEXT NOT NULL CHECK (status IN ('suggested', 'applied', 'failed', 'undone', 'skipped')),
    -- What undo needs: the message's place before a move, whether a flag was already set.
    undo TEXT,
    error TEXT,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS actions_message ON actions (message_id, position);
CREATE TABLE IF NOT EXISTS drafts (
    message_id INTEGER PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('proposed', 'saved', 'discarded')),
    body TEXT,
    to_addr TEXT NOT NULL,
    subject TEXT NOT NULL,
    warnings TEXT NOT NULL DEFAULT '[]',
    saved_folder TEXT,
    saved_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY,
    account_id INTEGER REFERENCES accounts (id) ON DELETE CASCADE,
    message_id INTEGER REFERENCES messages (id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    actor TEXT NOT NULL CHECK (actor IN ('assistant', 'rule', 'owner', 'system')),
    event TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS audit_message ON audit (message_id, at);
CREATE INDEX IF NOT EXISTS audit_at ON audit (at);
-- The daily digests added to each inbox: one per day, and never sorted as mail.
CREATE TABLE IF NOT EXISTS digests (
    account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    message_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, day)
);
CREATE INDEX IF NOT EXISTS digests_msgid ON digests (account_id, message_id);
-- Model usage per day, for the cost cap.
CREATE TABLE IF NOT EXISTS usage (
    day TEXT PRIMARY KEY,
    calls INTEGER NOT NULL DEFAULT 0,
    tokens_in INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0,
    cost_micros INTEGER NOT NULL DEFAULT 0
);
`;

export type Params = Record<string, SQLInputValue>;

/** A SQLite database with statement caching and nestable transactions. */
export class Db {
    readonly sql: DatabaseSync;
    private readonly statements = new Map<string, StatementSync>();
    private depth = 0;

    constructor(path: string) {
        this.sql = new DatabaseSync(path);
        // secure_delete overwrites deleted rows, so text cleared by retention is really gone.
        this.sql.exec(
            "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;",
        );
        if (path !== ":memory:") this.sql.exec("PRAGMA journal_mode = WAL;");
        this.sql.function("fold", { deterministic: true }, (v) =>
            typeof v === "string" ? fold(v) : v,
        );
        this.sql.exec(SCHEMA);
        // Databases made before the daily digest get its columns here.
        if (
            !this.all<{ name: string }>("PRAGMA table_info(accounts)").some(
                (c) => c.name === "digest",
            )
        )
            this.sql.exec(
                "ALTER TABLE accounts ADD COLUMN digest INTEGER NOT NULL DEFAULT 0; ALTER TABLE accounts ADD COLUMN digest_hour INTEGER NOT NULL DEFAULT 7;",
            );
        const app = this.get<{ value: string }>("SELECT value FROM meta WHERE key = 'app'");
        if (app === undefined) {
            this.run("INSERT INTO meta (key, value) VALUES ('app', $app), ('schema', '1')", {
                app: APP_ID,
            });
        } else if (app.value !== APP_ID) {
            throw new Error(`${path} belongs to another application`);
        }
        if (this.meta("secret") === null) this.setMeta("secret", randomBytes(32).toString("hex"));
    }

    private prepare(sql: string): StatementSync {
        let stmt = this.statements.get(sql);
        if (stmt === undefined) {
            stmt = this.sql.prepare(sql);
            this.statements.set(sql, stmt);
        }
        return stmt;
    }

    get<T>(sql: string, params: Params = {}): T | undefined {
        return this.prepare(sql).get(params) as T | undefined;
    }

    all<T>(sql: string, params: Params = {}): T[] {
        return this.prepare(sql).all(params) as T[];
    }

    run(sql: string, params: Params = {}): { changes: number; id: number } {
        const r = this.prepare(sql).run(params);
        return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
    }

    meta(key: string): string | null {
        return (
            this.get<{ value: string }>("SELECT value FROM meta WHERE key = $key", { key })
                ?.value ?? null
        );
    }

    setMeta(key: string, value: string): void {
        this.run(
            "INSERT INTO meta (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            { key, value },
        );
    }

    /** Runs `fn` in a transaction (a savepoint when nested): all of it happens or none of it. */
    tx<T>(fn: () => T): T {
        return this.scoped(fn, false);
    }

    /** Runs `fn` and then undoes every change it made: a dry run with real validation. */
    rollback<T>(fn: () => T): T {
        return this.scoped(fn, true);
    }

    private scoped<T>(fn: () => T, undo: boolean): T {
        const name = `sp${this.depth}`;
        this.sql.exec(this.depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`);
        this.depth++;
        try {
            const result = fn();
            this.depth--;
            if (undo) this.abort(name);
            else this.sql.exec(this.depth === 0 ? "COMMIT" : `RELEASE ${name}`);
            return result;
        } catch (err) {
            this.depth--;
            this.abort(name);
            throw err;
        }
    }

    private abort(name: string): void {
        if (this.depth === 0) this.sql.exec("ROLLBACK");
        else this.sql.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
    }

    close(): void {
        this.statements.clear();
        this.sql.close();
    }
}
