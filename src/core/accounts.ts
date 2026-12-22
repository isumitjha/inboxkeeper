import { isIP } from "node:net";
import { badRequest, notFound } from "../errors.ts";
import { isHeaderAddress } from "../mail/compose.ts";
import type { AccountConn } from "../mail/mailbox.ts";
import { type Allowed, CATEGORIES, type Category } from "../model/decision.ts";
import { asciiDomain, cleanLine, cleanText, iso, lines, normalizeEmail } from "../text.ts";
import { audit, type Ctx, needBox, type P } from "./context.ts";

export interface AccountRow {
    id: number;
    name: string;
    email: string;
    host: string;
    port: number;
    username: string;
    password_sealed: string;
    active: number;
    mode: "suggest" | "auto";
    allow_hosted_model: number;
    drafts: number;
    rules: string;
    allow_senders: string;
    deny_senders: string;
    folders: string;
    extra_folders: string;
    labels: string;
    tone_guide: string;
    digest: number;
    digest_hour: number;
    drafts_folder: string | null;
    known_folders: string;
    uid_validity: string | null;
    last_uid: number;
    last_sync_at: number | null;
    last_error: string | null;
    created_at: number;
    updated_at: number;
}

export const MODES = ["suggest", "auto"] as const;

/** The folder each category goes to unless the owner changes it; FYI and needs-reply stay. */
export const DEFAULT_FOLDERS: Partial<Record<Category, string>> = {
    newsletters: "Newsletters",
    receipts: "Receipts",
    notifications: "Notifications",
    cold_outreach: "Cold outreach",
};

/** The API's parameter for each category's folder: folderNeedsReply, folderFyi, ... */
export const folderParam = (c: Category): string =>
    `folder${c.replace(/(^|_)([a-z])/g, (_m, _s, ch: string) => ch.toUpperCase())}`;

const list = (json: string): string[] => JSON.parse(json) as string[];

export function categoryFolders(row: AccountRow): Partial<Record<Category, string>> {
    return JSON.parse(row.folders) as Partial<Record<Category, string>>;
}

/** Folders and labels the model may choose; anything else in its answer is refused. */
export function allowedTargets(row: AccountRow): Allowed {
    const folders = new Set<string>(Object.values(categoryFolders(row)));
    for (const f of list(row.extra_folders)) folders.add(f);
    folders.delete("INBOX");
    return { folders: [...folders], labels: list(row.labels) };
}

/** "ana@example.com" matches that address; "example.com" or "@example.com" the domain and its subdomains. */
export function senderMatches(entries: string[], address: string): boolean {
    // International domains are compared in their ASCII form, however each side wrote them.
    const split = (a: string) => {
        const at = a.lastIndexOf("@");
        const d = a.slice(at + 1);
        return [a.slice(0, at + 1), asciiDomain(d) || d] as const;
    };
    const [local, domain] = split(address.toLowerCase());
    return entries.some((raw) => {
        const e = raw.toLowerCase().trim();
        const [l, d] = split(e);
        if (l.length > 1) return l === local && d === domain;
        return d !== "" && (domain === d || domain.endsWith(`.${d}`));
    });
}

export function accountJson(row: AccountRow) {
    const folders = categoryFolders(row);
    return {
        id: row.id,
        name: row.name,
        email: row.email,
        host: row.host,
        port: row.port,
        username: row.username,
        active: row.active === 1,
        mode: row.mode,
        allowHostedModel: row.allow_hosted_model === 1,
        drafts: row.drafts === 1,
        rules: row.rules,
        allowSenders: list(row.allow_senders),
        denySenders: list(row.deny_senders),
        folders: Object.fromEntries(CATEGORIES.map((c) => [c, folders[c] ?? null])),
        extraFolders: list(row.extra_folders),
        labels: list(row.labels),
        toneGuide: row.tone_guide,
        digest: row.digest === 1,
        digestHour: row.digest_hour,
        draftsFolder: row.drafts_folder,
        knownFolders: list(row.known_folders),
        lastSyncAt: iso(row.last_sync_at),
        lastError: row.last_error,
        createdAt: iso(row.created_at),
    };
}

export function accountRow(ctx: Ctx, id: unknown): AccountRow {
    const row = ctx.db.get<AccountRow>("SELECT * FROM accounts WHERE id = $id", {
        id: Number(id),
    });
    if (row === undefined) throw notFound("no such account");
    return row;
}

/** What a mailbox connection was opened with; a change means the session is for another mailbox. */
export const connKey = (row: AccountRow): string =>
    [row.id, row.created_at, row.host, row.port, row.username, row.password_sealed].join("\u0000");

export function conn(ctx: Ctx, row: AccountRow): AccountConn {
    return {
        host: row.host,
        port: row.port,
        username: row.username,
        password: needBox(ctx).open(row.password_sealed, `account:${row.id}`),
    };
}

function host(value: unknown): string {
    const h = String(value).trim().toLowerCase();
    if (
        isIP(h) === 0 &&
        !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(
            h,
        )
    ) {
        throw badRequest("host must be a server name such as imap.example.com, without imaps://");
    }
    return h;
}

function folderName(value: unknown, what: string): string {
    const f = cleanLine(String(value));
    if (f.length > 200 || /[*%]/.test(f)) throw badRequest(`${what} is not a usable folder name`);
    return f;
}

function folderList(value: unknown, what: string): string[] {
    const items = Array.isArray(value) ? value.map(String) : lines(String(value));
    return [...new Set(items.map((f) => folderName(f, what)).filter(Boolean))].slice(0, 50);
}

function senderList(value: unknown): string[] {
    const items = Array.isArray(value) ? value.map(String) : lines(String(value));
    return items
        .map((s) => s.trim().toLowerCase())
        .filter((s) => {
            if (s === "") return false;
            const ok =
                s.includes("@") && !s.startsWith("@")
                    ? normalizeEmail(s) !== null
                    : /^[a-z0-9.-]+\.(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(
                          asciiDomain(s.replace(/^@/, "")),
                      );
            if (!ok) throw badRequest(`${s} is not an address or a domain`);
            return true;
        })
        .slice(0, 500);
}

export function listAccounts(ctx: Ctx) {
    const rows = ctx.db.all<AccountRow>("SELECT * FROM accounts ORDER BY id");
    return { accounts: rows.map(accountJson) };
}

export function getAccount(ctx: Ctx, p: P) {
    return { account: accountJson(accountRow(ctx, p.account)) };
}

export function createAccount(ctx: Ctx, p: P) {
    const box = needBox(ctx);
    const name = cleanLine(String(p.name));
    if (name === "") throw badRequest("name is required");
    const email = normalizeEmail(String(p.email));
    if (email === null || !isHeaderAddress(email))
        throw badRequest("email must be the account's email address");
    const password = String(p.password);
    if (password === "" || password.length > 500) throw badRequest("password is required");
    const now = ctx.now();
    const { id } = ctx.db.run(
        `INSERT INTO accounts (name, email, host, port, username, password_sealed, folders, created_at, updated_at)
         VALUES ($name, $email, $host, $port, $user, '', $folders, $now, $now)`,
        {
            name: name.slice(0, 80),
            email,
            host: host(p.host),
            port: (p.port as number | undefined) ?? 993,
            user: cleanLine(String(p.username ?? email)).slice(0, 254),
            folders: JSON.stringify(DEFAULT_FOLDERS),
            now,
        },
    );
    // Sealed after the insert: the ciphertext is bound to the row's ID.
    ctx.db.run("UPDATE accounts SET password_sealed = $s WHERE id = $id", {
        s: box.seal(password, `account:${id}`),
        id,
    });
    audit(ctx, id, null, "owner", "account added", `${email} on ${String(p.host)}`);
    return { account: accountJson(accountRow(ctx, id)) };
}

export function updateAccount(ctx: Ctx, p: P) {
    const row = accountRow(ctx, p.account);
    const set: Record<string, string | number | null> = {};
    if (p.name !== undefined) set.name = cleanLine(String(p.name)).slice(0, 80) || row.name;
    if (p.email !== undefined) {
        const email = normalizeEmail(String(p.email));
        if (email === null || !isHeaderAddress(email))
            throw badRequest("email must be an email address");
        set.email = email;
    }
    if (p.host !== undefined) set.host = host(p.host);
    if (p.port !== undefined) set.port = p.port as number;
    if (p.username !== undefined) {
        set.username = cleanLine(String(p.username)).slice(0, 254);
        if (set.username === "") throw badRequest("username can't be empty");
    }
    const newPassword = p.password !== undefined && p.password !== "";
    const moved =
        (set.host !== undefined && set.host !== row.host) ||
        (set.port !== undefined && set.port !== row.port) ||
        (set.username !== undefined && set.username !== row.username);
    // Otherwise anyone holding a write token could point the account at their own server
    // and receive the saved password at the next connection.
    if (moved && !newPassword)
        throw badRequest("enter the app password again to change the server, port or username");
    if (moved) {
        set.uid_validity = null;
        set.last_uid = 0;
        set.drafts_folder = null;
        set.known_folders = "[]";
    }
    if (newPassword) {
        set.password_sealed = needBox(ctx).seal(String(p.password), `account:${row.id}`);
    }
    if (p.active !== undefined) set.active = p.active ? 1 : 0;
    if (p.mode !== undefined) set.mode = String(p.mode);
    if (p.allowHostedModel !== undefined) set.allow_hosted_model = p.allowHostedModel ? 1 : 0;
    if (p.drafts !== undefined) set.drafts = p.drafts ? 1 : 0;
    if (p.digest !== undefined) set.digest = p.digest ? 1 : 0;
    if (p.digestHour !== undefined) set.digest_hour = p.digestHour as number;
    if (p.rules !== undefined) set.rules = cleanText(String(p.rules)).slice(0, 4000);
    if (p.toneGuide !== undefined) set.tone_guide = cleanText(String(p.toneGuide)).slice(0, 1500);
    if (p.allowSenders !== undefined)
        set.allow_senders = JSON.stringify(senderList(p.allowSenders));
    if (p.denySenders !== undefined) set.deny_senders = JSON.stringify(senderList(p.denySenders));
    if (p.extraFolders !== undefined)
        set.extra_folders = JSON.stringify(folderList(p.extraFolders, "extraFolders"));
    if (p.labels !== undefined) {
        const labels = (Array.isArray(p.labels) ? p.labels.map(String) : lines(String(p.labels)))
            .map((l) => l.trim())
            .filter(Boolean);
        for (const l of labels) {
            // IMAP keywords are atoms: no spaces, brackets, quotes or backslashes.
            if (!/^\$?[A-Za-z0-9_.-]{1,60}$/.test(l))
                throw badRequest(
                    `label ${l} must be letters, digits, ".", "_" or "-" (an IMAP keyword)`,
                );
        }
        set.labels = JSON.stringify([...new Set(labels)].slice(0, 30));
    }
    if (p.draftsFolder !== undefined)
        set.drafts_folder = folderName(p.draftsFolder, "draftsFolder") || null;
    const folders = categoryFolders(row);
    let foldersChanged = false;
    for (const c of CATEGORIES) {
        const v = p[folderParam(c)];
        if (v === undefined) continue;
        const f = folderName(v, folderParam(c));
        if (f === "" || f.toUpperCase() === "INBOX") delete folders[c];
        else folders[c] = f;
        foldersChanged = true;
    }
    if (foldersChanged) set.folders = JSON.stringify(folders);
    const keys = Object.keys(set);
    if (keys.length === 0) return { account: accountJson(row) };
    ctx.db.run(
        `UPDATE accounts SET ${keys.map((k) => `${k} = $${k}`).join(", ")}, updated_at = $now WHERE id = $id`,
        { ...set, now: ctx.now(), id: row.id },
    );
    const changed = keys.map((k) => (k === "password_sealed" ? "password" : k)).join(", ");
    audit(ctx, row.id, null, "owner", "account settings changed", changed);
    return { account: accountJson(accountRow(ctx, row.id)) };
}

export function deleteAccount(ctx: Ctx, p: P) {
    const row = accountRow(ctx, p.account);
    ctx.db.run("DELETE FROM accounts WHERE id = $id", { id: row.id });
    audit(ctx, null, null, "owner", "account removed", `${row.email}; its mail was not touched`);
    return { removed: row.id };
}
