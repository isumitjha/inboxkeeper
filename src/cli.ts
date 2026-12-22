import { mkdirSync, readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { type App, openApp } from "./app.ts";
import { BackupError, backup, inspect, releaseLease, restore, takeLease } from "./backup.ts";
import { type Client, HttpClient, LocalClient } from "./client.ts";
import { ConfigError, dbPath, loadConfig } from "./config.ts";
import { KeyError, newKey } from "./crypto.ts";
import { Db } from "./db.ts";
import { McpServer, serveStdio } from "./mcp.ts";
import { listen } from "./node.ts";
import { buildOpenApi } from "./openapi.ts";
import { isChange, OPERATIONS, type Operation } from "./operations.ts";
import { VERSION } from "./version.ts";
import { Watcher } from "./worker.ts";

export interface Io {
    env: Record<string, string | undefined>;
    out: (text: string) => void;
    err: (text: string) => void;
    stdin?: Readable;
    stdout?: Writable;
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const COMMANDS = new Map<string, Operation>(OPERATIONS.map((op) => [kebab(op.name), op]));

const HELP = `inboxkeeper ${VERSION}: your inbox sorted and your replies drafted by your own model,
on your own server. It never sends anything.

Server:
  inboxkeeper serve                    run the web app and watch every mailbox
  inboxkeeper key                      print a new INBOXKEEPER_SECRET_KEY
  inboxkeeper login-link               print a one-time sign-in link (first setup, recovery)
  inboxkeeper backup FILE              copy the database to FILE (safe while the server runs)
  inboxkeeper restore FILE [--yes]     replace the database with a backup (server stopped)
  inboxkeeper mcp [--allow-actions]    an MCP server on stdin and stdout; read-only tools
                                     unless --allow-actions
  inboxkeeper openapi                  print the OpenAPI document

API (every operation of the JSON API; run "inboxkeeper ops" for the list):
  inboxkeeper create-account --name Personal --email you@example.com \\
      --host imap.example.com --password-file app-password.txt --yes
  inboxkeeper list-messages --day 2026-12-11
  inboxkeeper undo-message --message 42 --yes

Changes are dry runs unless --yes is given. Commands work on the local database
(INBOXKEEPER_DATA_DIR) as the owner, or on a server when INBOXKEEPER_URL and INBOXKEEPER_TOKEN
are set.
`;

/** "--name value", "--name=value" and bare "--flag" (true). */
function parseArgs(args: string[]): { positional: string[]; flags: Map<string, string> } {
    const positional: string[] = [];
    const flags = new Map<string, string>();
    for (let i = 0; i < args.length; i++) {
        const a = args[i] as string;
        if (!a.startsWith("--")) {
            positional.push(a);
            continue;
        }
        const eq = a.indexOf("=");
        if (eq > 0) flags.set(a.slice(2, eq), a.slice(eq + 1));
        else if (i + 1 < args.length && !(args[i + 1] as string).startsWith("--"))
            flags.set(a.slice(2), args[++i] as string);
        else flags.set(a.slice(2), "true");
    }
    return { positional, flags };
}

function localApp(env: Io["env"], log?: (m: string) => void, needKey = false): App {
    const config = loadConfig(env, { needKey });
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    return openApp({
        dbPath: config.dbPath,
        baseUrl: config.baseUrl,
        settings: config,
        secretKey: config.secretKey,
        ...(log ? { log } : {}),
    });
}

function client(io: Io): { client: Client; close: () => void } {
    const url = io.env.INBOXKEEPER_URL;
    if (url) {
        const file = io.env.INBOXKEEPER_TOKEN_FILE;
        const token = (file ? readFileSync(file, "utf8") : (io.env.INBOXKEEPER_TOKEN ?? "")).trim();
        if (!token)
            throw new ConfigError(
                "INBOXKEEPER_URL is set, so INBOXKEEPER_TOKEN (or INBOXKEEPER_TOKEN_FILE) is needed too",
            );
        return { client: new HttpClient(url, token), close: () => {} };
    }
    const app = localApp(io.env);
    return { client: new LocalClient(app.api), close: () => app.db.close() };
}

async function runOperation(op: Operation, flags: Map<string, string>, io: Io): Promise<number> {
    const yes = flags.get("yes") === "true";
    flags.delete("yes");
    for (const p of op.params.filter((x) => x.secret)) {
        if (flags.has(p.name))
            throw new ConfigError(
                `pass the ${p.name} with --${p.name}-file FILE, so it doesn't end up in your shell history`,
            );
        const file = flags.get(`${p.name}-file`);
        if (file !== undefined) {
            flags.delete(`${p.name}-file`);
            flags.set(p.name, readFileSync(file, "utf8").trim());
        }
    }
    const params: Record<string, unknown> = Object.fromEntries(flags);
    if (isChange(op)) params.dryRun = yes ? "false" : "true";
    const { client: c, close } = client(io);
    try {
        const r = await c.call(op.name, params, true);
        if (r.status >= 400) {
            io.err(
                `error ${r.status}: ${(r.data as { error?: string }).error ?? JSON.stringify(r.data)}\n`,
            );
            return 1;
        }
        io.out(`${JSON.stringify(r.data, null, 2)}\n`);
        if (isChange(op) && !yes)
            io.err("Dry run: nothing was changed. Rerun with --yes to do it.\n");
        return 0;
    } finally {
        close();
    }
}

async function serve(io: Io): Promise<number> {
    const config = loadConfig(io.env, { needKey: true });
    const log = (m: string) => io.err(`${new Date().toISOString()} ${m}\n`);
    const app = localApp(io.env, log, true);
    const owner = `${process.pid}-${Math.random().toString(36).slice(2)}`;
    if (!takeLease(app.db, owner, Date.now())) {
        io.err("another inboxkeeper server is using this database\n");
        app.db.close();
        return 1;
    }
    let server: Awaited<ReturnType<typeof listen>>;
    try {
        server = await listen((req, ip) => app.web.handle(req, ip), {
            host: config.host,
            port: config.port,
            baseUrl: config.baseUrl,
            trustProxy: config.trustProxy,
            log,
        });
    } catch (err) {
        releaseLease(app.db, owner);
        app.db.close();
        throw err;
    }
    const watcher = new Watcher(app.ctx);
    watcher.start();
    const lease = setInterval(() => {
        if (!takeLease(app.db, owner, Date.now())) log("lost the database lease to another server");
    }, 30_000);
    log(
        `inboxkeeper ${VERSION} listening on ${config.host}:${config.port}, served as ${config.baseUrl}`,
    );
    log(
        app.ctx.model.configured
            ? `model: ${app.ctx.model.label}${app.ctx.model.hosted ? ` (hosted; daily cap $${config.model.dailyCap})` : ""}`
            : "no model is set up (INBOXKEEPER_MODEL): mail is fetched but not sorted",
    );
    if (!app.ctx.auth.ownerReady())
        log("no owner yet: run `inboxkeeper login-link` to set a password");
    await new Promise<void>((resolve) => {
        const stop = () => {
            clearInterval(lease);
            server.close(() => resolve());
        };
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
    });
    await watcher.stop();
    releaseLease(app.db, owner);
    app.db.close();
    log("stopped");
    return 0;
}

export async function main(argv: string[], io: Io): Promise<number> {
    const [command, ...rest] = argv;
    const { positional, flags } = parseArgs(rest);
    try {
        switch (command) {
            case undefined:
            case "help":
            case "--help":
            case "-h":
                io.out(HELP);
                return 0;
            case "--version":
            case "version":
                io.out(`${VERSION}\n`);
                return 0;
            case "serve":
                return await serve(io);
            case "key":
                io.out(`${newKey()}\n`);
                io.err(
                    "Keep this key safe and separate from your backups: without it the saved mailbox passwords can't be read.\n",
                );
                return 0;
            case "login-link": {
                const app = localApp(io.env);
                try {
                    const token = app.ctx.auth.createLink();
                    io.out(`${loadConfig(io.env).baseUrl}/link?token=${token}\n`);
                    io.err("This link signs in once and expires in 15 minutes.\n");
                } finally {
                    app.db.close();
                }
                return 0;
            }
            case "openapi":
                io.out(`${JSON.stringify(buildOpenApi(), null, 2)}\n`);
                return 0;
            case "ops":
                for (const [name, op] of COMMANDS)
                    io.out(
                        `${name.padEnd(18)}${op.summary}${isChange(op) ? "" : " (read-only)"}\n`,
                    );
                return 0;
            case "mcp": {
                const { client: c, close } = client(io);
                try {
                    await serveStdio(
                        new McpServer(c, { allowActions: flags.get("allow-actions") === "true" }),
                        io.stdin ?? process.stdin,
                        io.stdout ?? process.stdout,
                    );
                } finally {
                    close();
                }
                return 0;
            }
            case "backup": {
                const file = positional[0];
                if (!file) throw new ConfigError("usage: inboxkeeper backup FILE");
                const db = new Db(dbPath(io.env));
                try {
                    const r = backup(db, file);
                    io.out(
                        `Backed up to ${r.file} (${r.bytes} bytes). Keep INBOXKEEPER_SECRET_KEY separately: the backup needs it.\n`,
                    );
                } finally {
                    db.close();
                }
                return 0;
            }
            case "restore": {
                const file = positional[0];
                if (!file) throw new ConfigError("usage: inboxkeeper restore FILE [--yes]");
                const summary = inspect(file);
                io.out(`${file} holds ${JSON.stringify(summary)}\n`);
                if (flags.get("yes") !== "true") {
                    io.err(
                        "Dry run: nothing was changed. Rerun with --yes to replace the database with it.\n",
                    );
                    return 0;
                }
                mkdirSync(loadConfig(io.env).dataDir, { recursive: true, mode: 0o700 });
                const r = restore(dbPath(io.env), file, Date.now(), (path) => new Db(path));
                io.out(
                    `Restored.${r.saved ? ` The previous database is saved as ${r.saved}` : ""}\n`,
                );
                return 0;
            }
            default: {
                const op = COMMANDS.get(command);
                if (op === undefined) {
                    io.err(`unknown command ${command}; see inboxkeeper help\n`);
                    return 2;
                }
                return await runOperation(op, flags, io);
            }
        }
    } catch (err) {
        if (err instanceof ConfigError || err instanceof BackupError || err instanceof KeyError) {
            io.err(`${err.message}\n`);
            return 1;
        }
        throw err;
    }
}
