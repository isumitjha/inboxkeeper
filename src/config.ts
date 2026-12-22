import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { parseKey } from "./crypto.ts";

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

export interface ModelConfig {
    /** An OpenAI-compatible base URL, such as http://127.0.0.1:11434/v1 for Ollama. */
    url: string;
    /** The model name; empty means no model is set up yet and nothing is sorted. */
    name: string;
    apiKey: string | null;
    /** A model on someone else's server: each account must allow it, and the daily cap applies. */
    hosted: boolean;
    /** US dollars per million input and output tokens. */
    priceIn: number;
    priceOut: number;
    /** US dollars a day; once reached, mail waits until the next day. */
    dailyCap: number;
    /** The most a prompt may hold, in (over-)estimated tokens; longer emails are cut to fit. */
    maxInputTokens: number;
}

export interface Settings {
    model: ModelConfig;
    /** 0: message text is never stored. N: a short excerpt is kept for N days. */
    keepTextDays: number;
    /** Messages, decisions and the audit log are kept this many days. */
    keepLogDays: number;
    /** How often to check for mail when the server sends nothing (IDLE covers the rest). */
    pollSeconds: number;
}

export interface Config extends Settings {
    dataDir: string;
    dbPath: string;
    baseUrl: string;
    host: string;
    port: number;
    trustProxy: boolean;
    secretKey: Buffer | null;
}

/** A setting, or its value read from the file named by NAME_FILE (for container secrets). */
function secret(env: Env, name: string): string | undefined {
    const file = env[`${name}_FILE`];
    if (file) return readFileSync(file, "utf8").trim();
    return env[name] || undefined;
}

function number(env: Env, name: string, fallback: number, min: number, max: number): number {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || n > max)
        throw new ConfigError(`${name} must be a number from ${min} to ${max}`);
    return n;
}

export const dataDir = (env: Env): string => resolve(env.INBOXKEEPER_DATA_DIR || "./data");
export const dbPath = (env: Env): string => join(dataDir(env), "inboxkeeper.db");

/**
 * Whether a model URL points at someone else's server. Loopback, private and link-local
 * addresses, `.local` names and one-word names (a container next to this one, such as
 * "ollama") count as your own.
 */
export function isHosted(url: URL): boolean {
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "localhost" || host.endsWith(".local") || host === "host.docker.internal")
        return false;
    if (isIP(host) === 4) {
        const [a = 0, b = 0] = host.split(".").map(Number);
        return !(
            a === 127 ||
            a === 10 ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 169 && b === 254) ||
            (a === 100 && b >= 64 && b <= 127)
        );
    }
    if (isIP(host) === 6) return !(host === "::1" || /^f[cd]/.test(host) || /^fe80/.test(host));
    return host.includes(".");
}

export function loadModel(env: Env): ModelConfig {
    const raw = (env.INBOXKEEPER_MODEL_URL || "http://127.0.0.1:11434/v1").replace(/\/+$/, "");
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new ConfigError(`INBOXKEEPER_MODEL_URL is not a URL: ${raw}`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:")
        throw new ConfigError("INBOXKEEPER_MODEL_URL must be an http or https URL");
    if (url.username || url.password)
        throw new ConfigError(
            "INBOXKEEPER_MODEL_URL must not contain a password; use INBOXKEEPER_MODEL_API_KEY",
        );
    const flag = (env.INBOXKEEPER_MODEL_HOSTED ?? "").toLowerCase();
    const hosted = flag === "" ? isHosted(url) : ["1", "true", "yes"].includes(flag);
    const price = (env.INBOXKEEPER_MODEL_PRICE ?? "").trim();
    let priceIn = 0;
    let priceOut = 0;
    if (price !== "") {
        const m = /^(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)$/.exec(price);
        if (!m)
            throw new ConfigError(
                "INBOXKEEPER_MODEL_PRICE must be two numbers, dollars per million input and output tokens, such as 0.15,0.60",
            );
        priceIn = Number(m[1]);
        priceOut = Number(m[2]);
    } else if (hosted && env.INBOXKEEPER_MODEL) {
        throw new ConfigError(
            "the model is hosted, so set INBOXKEEPER_MODEL_PRICE (dollars per million input and output tokens, such as 0.15,0.60) for the daily cost cap to work; use 0,0 for a flat-rate plan",
        );
    }
    if (hosted && url.protocol !== "https:")
        throw new ConfigError("a hosted model must be reached over https");
    return {
        url: url.href.replace(/\/+$/, ""),
        name: (env.INBOXKEEPER_MODEL ?? "").trim(),
        apiKey: secret(env, "INBOXKEEPER_MODEL_API_KEY") ?? null,
        hosted,
        priceIn,
        priceOut,
        dailyCap: number(env, "INBOXKEEPER_DAILY_COST_CAP", 1, 0, 10_000),
        maxInputTokens: Math.floor(
            number(env, "INBOXKEEPER_MODEL_MAX_INPUT_TOKENS", 3000, 1000, 1_000_000),
        ),
    };
}

export function loadConfig(env: Env, opts: { needKey?: boolean } = {}): Config {
    const raw = (env.INBOXKEEPER_BASE_URL || "http://localhost:8080").replace(/\/+$/, "");
    let base: URL;
    try {
        base = new URL(raw);
    } catch {
        throw new ConfigError(`INBOXKEEPER_BASE_URL is not a URL: ${raw}`);
    }
    if (
        (base.protocol !== "https:" && base.protocol !== "http:") ||
        base.pathname !== "/" ||
        base.search ||
        base.hash
    ) {
        throw new ConfigError(
            "INBOXKEEPER_BASE_URL must be an origin such as https://mail.example.com, without a path",
        );
    }
    const port = number(env, "INBOXKEEPER_PORT", 8080, 1, 65535);
    if (!Number.isInteger(port)) throw new ConfigError("INBOXKEEPER_PORT must be a port number");
    const keyText = secret(env, "INBOXKEEPER_SECRET_KEY");
    if (keyText === undefined && opts.needKey) {
        throw new ConfigError(
            "INBOXKEEPER_SECRET_KEY (or INBOXKEEPER_SECRET_KEY_FILE) is required: it encrypts mailbox passwords. Make one with: inboxkeeper key",
        );
    }
    let secretKey: Buffer | null = null;
    try {
        secretKey = keyText === undefined ? null : parseKey(keyText);
    } catch (err) {
        throw new ConfigError(`INBOXKEEPER_SECRET_KEY: ${(err as Error).message}`);
    }
    return {
        dataDir: dataDir(env),
        dbPath: dbPath(env),
        baseUrl: base.origin,
        host: env.INBOXKEEPER_HOST || "127.0.0.1",
        port,
        trustProxy: ["1", "true", "yes"].includes(
            (env.INBOXKEEPER_TRUST_PROXY ?? "").toLowerCase(),
        ),
        secretKey,
        model: loadModel(env),
        keepTextDays: Math.floor(number(env, "INBOXKEEPER_KEEP_TEXT_DAYS", 0, 0, 3650)),
        keepLogDays: Math.floor(number(env, "INBOXKEEPER_KEEP_LOG_DAYS", 90, 1, 3650)),
        pollSeconds: Math.floor(number(env, "INBOXKEEPER_POLL_SECONDS", 300, 30, 86_400)),
    };
}
