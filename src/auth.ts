import {
    createHash,
    createHmac,
    randomBytes,
    type ScryptOptions,
    scrypt,
    timingSafeEqual,
} from "node:crypto";
import type { SecretBox } from "./crypto.ts";
import type { Db } from "./db.ts";

// Sign-in for the one owner: a password plus a six-digit code from an authenticator app, or a
// one-time link printed by `inboxkeeper login-link` on the server (first setup and recovery).
// Every token is stored only as a SHA-256 hash.

export const SESSION_MS = 14 * 86_400_000;
export const LINK_MS = 15 * 60_000;
/** Changing the password or the code needs a session that a login link started this recently. */
export const SETUP_MS = 30 * 60_000;
export const MIN_PASSWORD = 12;

export function newSecret(bytes = 32): string {
    return randomBytes(bytes).toString("base64url");
}

export function sha256(text: string): string {
    return createHash("sha256").update(text).digest("base64url");
}

export function sameText(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
}

/** Pages a redirect never goes to: they sign in or out, and could swap or end the session. */
const SIGN_IN = /^\/(link|login|logout|setup)(?:\/|$)/;

/**
 * A path on this server to redirect to, or `fallback`. The value is read the way a browser will
 * read it: backslashes (which browsers take as "/"), encoded slashes and dots, and anything that
 * normalises to "//host" are refused, and only the normalised path and query are returned.
 */
export function localPath(next: string | null | undefined, fallback: string): string {
    if (typeof next !== "string" || next.length > 2000) return fallback;
    if (!/^\/(?![/\\])[\x21-\x7e]*$/.test(next) || /\\|%5c|%2f|%2e/i.test(next)) return fallback;
    let u: URL;
    try {
        u = new URL(next, "http://local");
    } catch {
        return fallback;
    }
    if (u.origin !== "http://local" || u.pathname.startsWith("//") || SIGN_IN.test(u.pathname))
        return fallback;
    return u.pathname + u.search;
}

const SCRYPT: ScryptOptions = { N: 32_768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function derive(password: string, salt: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        scrypt(password.normalize("NFKC"), salt, 32, SCRYPT, (err, key) =>
            err ? reject(err) : resolve(key),
        );
    });
}

export async function hashPassword(password: string): Promise<string> {
    const salt = randomBytes(16);
    const key = await derive(password, salt);
    return `scrypt$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
    const [kind, salt, key] = stored.split("$");
    if (kind !== "scrypt" || !salt || !key || password.length > 1000) return false;
    const got = await derive(password, Buffer.from(salt, "base64url"));
    const want = Buffer.from(key, "base64url");
    return got.length === want.length && timingSafeEqual(got, want);
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32(bytes: Buffer): string {
    let bits = 0;
    let value = 0;
    let out = "";
    for (const b of bytes) {
        value = (value << 8) | b;
        bits += 8;
        while (bits >= 5) {
            out += B32[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) out += B32[(value << (5 - bits)) & 31];
    return out;
}

function unbase32(text: string): Buffer {
    let bits = 0;
    let value = 0;
    const out: number[] = [];
    for (const ch of text.toUpperCase().replace(/[\s=]/g, "")) {
        const i = B32.indexOf(ch);
        if (i < 0) throw new Error("not base32");
        value = (value << 5) | i;
        bits += 5;
        if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 255);
            bits -= 8;
        }
    }
    return Buffer.from(out);
}

export const newTotpSecret = (): string => base32(randomBytes(20));

/** RFC 6238: six digits, 30-second steps, HMAC-SHA1, as authenticator apps expect. */
export function totp(secret: string, step: number): string {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const h = createHmac("sha1", unbase32(secret)).update(counter).digest();
    const offset = (h[h.length - 1] as number) & 15;
    const n = (h.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
    return String(n).padStart(6, "0");
}

/** The step a code matches, one step either side of now for clock drift; null if none. */
export function matchTotp(secret: string, code: string, nowMs: number): number | null {
    const c = code.replace(/\s/g, "");
    if (!/^\d{6}$/.test(c)) return null;
    const now = Math.floor(nowMs / 30_000);
    for (const step of [now, now - 1, now + 1]) if (sameText(totp(secret, step), c)) return step;
    return null;
}

export const otpauthUri = (secret: string, account: string): string =>
    `otpauth://totp/inboxkeeper:${encodeURIComponent(account)}?secret=${secret}&issuer=inboxkeeper&algorithm=SHA1&digits=6&period=30`;

export interface Session {
    via: "password" | "link";
    createdAt: number;
}

export class Auth {
    private readonly db: Db;
    private readonly key: string;
    private readonly now: () => number;
    private readonly box: SecretBox | null;

    constructor(db: Db, box: SecretBox | null, now: () => number) {
        this.db = db;
        this.box = box;
        this.key = db.meta("secret") as string;
        this.now = now;
    }

    sign(purpose: string, data: string): string {
        return createHmac("sha256", this.key).update(`${purpose}\u0000${data}`).digest("base64url");
    }

    checkSigned(purpose: string, data: string, mac: string | null | undefined): boolean {
        return typeof mac === "string" && sameText(mac, this.sign(purpose, data));
    }

    ownerReady(): boolean {
        return this.db.get("SELECT 1 FROM owner WHERE id = 1") !== undefined;
    }

    /** Sets the password and the code secret, after checking a code made from that secret. */
    async setOwner(password: string, secret: string, code: string): Promise<string | null> {
        if (this.box === null) return "INBOXKEEPER_SECRET_KEY is not set";
        if (password.length < MIN_PASSWORD || password.length > 200)
            return `the password must be ${MIN_PASSWORD} to 200 characters`;
        if (!/^[A-Z2-7]{32}$/.test(secret)) return "the code secret is malformed; reload the page";
        const step = matchTotp(secret, code, this.now());
        if (step === null)
            return "that code does not match; check the time on your phone and try again";
        const hash = await hashPassword(password);
        this.db.tx(() => {
            this.db.run(
                `INSERT INTO owner (id, password_hash, totp_sealed, totp_last_step, updated_at) VALUES (1, $h, $t, $s, $now)
                 ON CONFLICT (id) DO UPDATE SET password_hash = $h, totp_sealed = $t, totp_last_step = $s, updated_at = $now`,
                {
                    h: hash,
                    t: (this.box as SecretBox).seal(secret, "owner:totp"),
                    s: step,
                    now: this.now(),
                },
            );
            // Every other session ends: whoever held one no longer knows the password.
            this.db.run("DELETE FROM sessions");
        });
        return null;
    }

    /** Checks a password and a code; each code works once. */
    async verifyOwner(password: string, code: string): Promise<boolean> {
        const row = this.db.get<{
            password_hash: string;
            totp_sealed: string;
            totp_last_step: number;
        }>("SELECT password_hash, totp_sealed, totp_last_step FROM owner WHERE id = 1");
        if (row === undefined || this.box === null) return false;
        const passwordOk = await checkPassword(password, row.password_hash);
        const step = matchTotp(this.box.open(row.totp_sealed, "owner:totp"), code, this.now());
        if (!passwordOk || step === null || step <= row.totp_last_step) return false;
        const used = this.db.run(
            "UPDATE owner SET totp_last_step = $s WHERE id = 1 AND totp_last_step < $s",
            { s: step },
        );
        return used.changes === 1;
    }

    createSession(via: Session["via"]): string {
        const token = newSecret();
        const now = this.now();
        this.db.run(
            "INSERT INTO sessions (token_hash, via, created_at, expires_at) VALUES ($h, $via, $now, $exp)",
            { h: sha256(token), via, now, exp: now + SESSION_MS },
        );
        return token;
    }

    session(token: string | undefined): Session | null {
        if (token === undefined || token.length > 200) return null;
        const row = this.db.get<{ via: Session["via"]; created_at: number }>(
            "SELECT via, created_at FROM sessions WHERE token_hash = $h AND expires_at > $now",
            { h: sha256(token), now: this.now() },
        );
        return row ? { via: row.via, createdAt: row.created_at } : null;
    }

    /** Whether this session may change the password and code: started by a link, recently. */
    canSetUp(s: Session | null): boolean {
        return s !== null && s.via === "link" && this.now() - s.createdAt < SETUP_MS;
    }

    endSession(token: string | undefined): void {
        if (token !== undefined)
            this.db.run("DELETE FROM sessions WHERE token_hash = $h", { h: sha256(token) });
    }

    createLink(): string {
        const token = newSecret();
        const now = this.now();
        this.db.run(
            "INSERT INTO login_links (token_hash, created_at, expires_at) VALUES ($h, $now, $exp)",
            { h: sha256(token), now, exp: now + LINK_MS },
        );
        return token;
    }

    peekLink(token: string): boolean {
        return (
            token.length < 200 &&
            this.db.get(
                "SELECT 1 FROM login_links WHERE token_hash = $h AND used_at IS NULL AND expires_at > $now",
                { h: sha256(token), now: this.now() },
            ) !== undefined
        );
    }

    /** Uses a link: once, before it expires. */
    consumeLink(token: string): boolean {
        if (token.length >= 200) return false;
        return (
            this.db.run(
                "UPDATE login_links SET used_at = $now WHERE token_hash = $h AND used_at IS NULL AND expires_at > $now",
                { h: sha256(token), now: this.now() },
            ).changes === 1
        );
    }

    createToken(label: string, scope: "read" | "write"): { id: number; token: string } {
        const token = `ik_${newSecret()}`;
        const { id } = this.db.run(
            "INSERT INTO api_tokens (token_hash, label, scope, created_at) VALUES ($h, $l, $s, $now)",
            { h: sha256(token), l: label, s: scope, now: this.now() },
        );
        return { id, token };
    }

    tokenScope(token: string): "read" | "write" | null {
        if (!token.startsWith("ik_") || token.length > 200) return null;
        const h = sha256(token);
        const row = this.db.get<{ scope: "read" | "write" }>(
            "SELECT scope FROM api_tokens WHERE token_hash = $h",
            { h },
        );
        if (row === undefined) return null;
        this.db.run("UPDATE api_tokens SET last_used_at = $now WHERE token_hash = $h", {
            h,
            now: this.now(),
        });
        return row.scope;
    }
}
