import { type Duplex, duplexPair } from "node:stream";
import type { ImapTransport, ImapTransportConnectOptions, ImapTransportSocket } from "imapflow";

// A small IMAP4rev1 server that runs in the test process. imapflow talks to it through its
// `transport` option over an in-memory stream pair, so the real adapter is tested without a
// network or a port. It speaks only what imapflow needs, and records every command so tests
// can prove nothing was deleted or expunged.

export interface FakeMessage {
    uid: number;
    flags: Set<string>;
    internalDate: Date;
    raw: Buffer;
}

export interface FakeMailbox {
    name: string;
    specialUse: string | null;
    uidValidity: number;
    uidNext: number;
    messages: FakeMessage[];
}

type Token = string | Buffer | Token[];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function imapDate(d: Date): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

function parseSearchDate(s: string): Date {
    const [d, m, y] = s.split("-");
    return new Date(Date.UTC(Number(y), MONTHS.indexOf(m as string), Number(d)));
}

const quote = (s: string) => `"${s.replace(/["\\]/g, "\\$&")}"`;

/** Tokens of one command: atoms, quoted strings, literals (Buffers) and parenthesised lists. */
function tokenize(parts: (string | Buffer)[]): Token[] {
    const root: Token[] = [];
    const stack: Token[][] = [root];
    const top = () => stack[stack.length - 1] as Token[];
    for (const part of parts) {
        if (Buffer.isBuffer(part)) {
            top().push(part);
            continue;
        }
        let i = 0;
        while (i < part.length) {
            const ch = part[i] as string;
            if (ch === " ") {
                i++;
            } else if (ch === "(") {
                const list: Token[] = [];
                top().push(list);
                stack.push(list);
                i++;
            } else if (ch === ")") {
                stack.pop();
                i++;
            } else if (ch === '"') {
                let s = "";
                i++;
                while (i < part.length && part[i] !== '"') {
                    if (part[i] === "\\") i++;
                    s += part[i];
                    i++;
                }
                i++;
                top().push(s);
            } else {
                let s = "";
                let depth = 0;
                while (i < part.length) {
                    const c = part[i] as string;
                    if (c === "[") depth++;
                    if (c === "]") depth--;
                    if (depth === 0 && (c === " " || c === "(" || c === ")")) break;
                    s += c;
                    i++;
                }
                top().push(s);
            }
        }
    }
    return root;
}

function inSet(set: string, n: number, max: number): boolean {
    return set.split(",").some((range) => {
        const [a, b] = range.split(":");
        const lo = a === "*" ? max : Number(a);
        const hi = b === undefined ? lo : b === "*" ? max : Number(b);
        return n >= Math.min(lo, hi) && n <= Math.max(lo, hi);
    });
}

export interface ServerOptions {
    user: string;
    password: string;
    /** Leave MOVE out to act like a server without RFC 6851. */
    move?: boolean;
    /** Leave SPECIAL-USE out: no capability and no \\Trash-style flags in LIST. */
    specialUse?: boolean;
    /** Repeat the attempted password in the sign-in error, as a careless server might. */
    echoPassword?: boolean;
}

export class FakeImapServer {
    readonly mailboxes = new Map<string, FakeMailbox>();
    /** Every command received, upper-cased command name plus arguments (passwords hidden). */
    readonly log: string[] = [];
    /** What imapflow asked the transport for: TLS or not, and the TLS options. */
    readonly connects: ImapTransportConnectOptions[] = [];
    readonly opts: ServerOptions;
    private readonly sessions = new Set<Session>();

    constructor(opts: ServerOptions) {
        this.opts = opts;
        for (const [name, use] of [
            ["INBOX", null],
            ["Drafts", "\\Drafts"],
            ["Sent", "\\Sent"],
            ["Archive", "\\Archive"],
            ["Trash", "\\Trash"],
            ["Spam", "\\Junk"],
            ["Newsletters", null],
            ["Receipts", null],
            ["Notifications", null],
            ["Cold outreach", null],
        ] as const) {
            this.mailboxes.set(name, {
                name,
                specialUse: use,
                uidValidity: 1000 + this.mailboxes.size,
                uidNext: 1,
                messages: [],
            });
        }
    }

    get capabilities(): string {
        return `IMAP4rev1 LITERAL+ IDLE UIDPLUS${this.opts.specialUse === false ? "" : " SPECIAL-USE"}${this.opts.move === false ? "" : " MOVE"}`;
    }

    /** Adds a folder; several may carry the same special-use flag, as on real servers. */
    addMailbox(name: string, specialUse: string | null = null): FakeMailbox {
        const b = {
            name,
            specialUse,
            uidValidity: 1000 + this.mailboxes.size,
            uidNext: 1,
            messages: [],
        };
        this.mailboxes.set(name, b);
        return b;
    }

    /**
     * The server renumbers a folder (a restore, a migration): a new UIDVALIDITY, and every
     * message gets a new UID, in reverse order, so an old UID now names another message.
     */
    renumber(name: string): void {
        const b = this.box(name);
        b.uidValidity += 7000;
        b.messages.reverse();
        b.messages.forEach((m, i) => {
            m.uid = i + 1;
        });
        b.uidNext = b.messages.length + 1;
    }

    box(name: string): FakeMailbox {
        const b = this.mailboxes.get(name);
        if (!b) throw new Error(`no mailbox ${name}`);
        return b;
    }

    /** Puts a message in a mailbox, as the outside world would, and tells watching sessions. */
    deliver(
        name: string,
        raw: string | Buffer,
        opts: { flags?: string[]; date?: Date } = {},
    ): number {
        const b = this.box(name);
        const msg: FakeMessage = {
            uid: b.uidNext++,
            flags: new Set(opts.flags ?? []),
            internalDate: opts.date ?? new Date(),
            raw: Buffer.isBuffer(raw) ? raw : Buffer.from(raw.replace(/\r?\n/g, "\r\n")),
        };
        b.messages.push(msg);
        for (const s of this.sessions) s.notify(name, `* ${b.messages.length} EXISTS`);
        return msg.uid;
    }

    expunged(name: string, seq: number, except: Session): void {
        for (const s of this.sessions) if (s !== except) s.notify(name, `* ${seq} EXPUNGE`);
    }

    added(name: string, except: Session): void {
        const b = this.box(name);
        for (const s of this.sessions)
            if (s !== except) s.notify(name, `* ${b.messages.length} EXISTS`);
    }

    find(name: string, uid: number): FakeMessage | undefined {
        return this.box(name).messages.find((m) => m.uid === uid);
    }

    /** Commands of these kinds would destroy mail; tests assert none ever arrive. */
    destructive(): string[] {
        return this.log.filter((l) =>
            /^(EXPUNGE|UID EXPUNGE|DELETE|RENAME|CREATE)\b|\\DELETED/i.test(l),
        );
    }

    transport(): ImapTransport {
        return {
            connect: (options, onConnect) => {
                this.connects.push(options);
                const [client, server] = duplexPair();
                const sock = client as unknown as ImapTransportSocket;
                sock.setTimeout = () => sock;
                const session = new Session(this, server);
                this.sessions.add(session);
                server.on("close", () => this.sessions.delete(session));
                setImmediate(() => {
                    onConnect();
                    session.greet();
                });
                return sock;
            },
        };
    }
}

class Session {
    private readonly srv: FakeImapServer;
    private readonly io: Duplex;
    private buf = Buffer.alloc(0);
    private parts: (string | Buffer)[] = [];
    private want = 0;
    private authed = false;
    private selected: FakeMailbox | null = null;
    private idleTag: string | null = null;
    private pending: string[] = [];

    constructor(srv: FakeImapServer, io: Duplex) {
        this.srv = srv;
        this.io = io;
        io.on("data", (d: Buffer) => {
            this.buf = Buffer.concat([this.buf, d]);
            this.pump();
        });
        io.on("error", () => {});
    }

    greet(): void {
        this.send(`* OK [CAPABILITY ${this.srv.capabilities}] fake IMAP ready`);
    }

    private send(line: string | Buffer): void {
        if (!this.io.writableEnded) this.io.write(Buffer.isBuffer(line) ? line : `${line}\r\n`);
    }

    notify(mailbox: string, line: string): void {
        if (this.selected?.name !== mailbox) return;
        if (this.idleTag) this.send(line);
        else this.pending.push(line);
    }

    private flush(): void {
        for (const l of this.pending) this.send(l);
        this.pending = [];
    }

    private pump(): void {
        for (;;) {
            if (this.want > 0) {
                if (this.buf.length < this.want) return;
                this.parts.push(this.buf.subarray(0, this.want));
                this.buf = this.buf.subarray(this.want);
                this.want = 0;
                continue;
            }
            const nl = this.buf.indexOf("\r\n");
            if (nl < 0) return;
            const line = this.buf.subarray(0, nl).toString("utf8");
            this.buf = this.buf.subarray(nl + 2);
            const lit = /\{(\d+)(\+?)\}$/.exec(line);
            if (lit) {
                this.parts.push(line.slice(0, lit.index));
                this.want = Number(lit[1]);
                if (lit[2] !== "+") this.send("+ go ahead");
                if (this.want === 0) this.parts.push(Buffer.alloc(0));
                continue;
            }
            this.parts.push(line);
            const parts = this.parts;
            this.parts = [];
            this.command(parts);
        }
    }

    private command(parts: (string | Buffer)[]): unknown {
        if (this.idleTag) {
            if (String(parts[0]).trim().toUpperCase() === "DONE") {
                this.send(`${this.idleTag} OK IDLE done`);
                this.idleTag = null;
            }
            return;
        }
        const tokens = tokenize(parts);
        const tag = String(tokens[0]);
        let name = String(tokens[1] ?? "").toUpperCase();
        let args = tokens.slice(2);
        let uid = false;
        if (name === "UID") {
            uid = true;
            name = `UID ${String(args[0]).toUpperCase()}`;
            args = args.slice(1);
        }
        const shown =
            name === "LOGIN"
                ? "LOGIN ***"
                : `${name} ${JSON.stringify(args, (_k, v) => (v?.type === "Buffer" ? `<${v.data.length} bytes>` : v))}`;
        this.srv.log.push(shown);
        const ok = (text = "done") => {
            this.flush();
            this.send(`${tag} OK ${text}`);
        };
        const no = (text: string) => this.send(`${tag} NO ${text}`);
        const bad = (text: string) => this.send(`${tag} BAD ${text}`);
        try {
            switch (name) {
                case "CAPABILITY":
                    this.send(`* CAPABILITY ${this.srv.capabilities}`);
                    return ok();
                case "NOOP":
                case "CHECK":
                    return ok();
                case "LOGOUT":
                    this.send("* BYE bye");
                    ok();
                    this.io.end();
                    return;
                case "ID":
                    this.send("* ID NIL");
                    return ok();
                case "ENABLE":
                    return ok();
                case "NAMESPACE":
                    this.send('* NAMESPACE (("" "/")) NIL NIL');
                    return ok();
                case "LOGIN": {
                    if (
                        String(args[0]) === this.srv.opts.user &&
                        String(args[1]) === this.srv.opts.password
                    ) {
                        this.authed = true;
                        return ok(`[CAPABILITY ${this.srv.capabilities}] logged in`);
                    }
                    return no(
                        `[AUTHENTICATIONFAILED] invalid credentials${this.srv.opts.echoPassword ? ` for ${String(args[0])} with ${String(args[1])}` : ""}`,
                    );
                }
                case "STARTTLS":
                case "AUTHENTICATE":
                    return no("not supported");
            }
            if (!this.authed) return no("log in first");
            switch (name) {
                case "LIST":
                case "LSUB": {
                    const pattern = String(args[1] ?? "*");
                    if (pattern === "") {
                        this.send(`* ${name} (\\Noselect) "/" ""`);
                        return ok();
                    }
                    for (const b of this.srv.mailboxes.values()) {
                        const use = this.srv.opts.specialUse === false ? null : b.specialUse;
                        const flags = ["\\HasNoChildren", ...(use ? [use] : [])];
                        this.send(`* ${name} (${flags.join(" ")}) "/" ${quote(b.name)}`);
                    }
                    return ok();
                }
                case "SELECT":
                case "EXAMINE": {
                    const b = this.srv.mailboxes.get(String(args[0]));
                    if (!b) return no("[NONEXISTENT] no such mailbox");
                    this.selected = b;
                    this.pending = [];
                    this.send("* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)");
                    this.send(
                        "* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*)] ok",
                    );
                    this.send(`* ${b.messages.length} EXISTS`);
                    this.send("* 0 RECENT");
                    this.send(`* OK [UIDVALIDITY ${b.uidValidity}] ok`);
                    this.send(`* OK [UIDNEXT ${b.uidNext}] ok`);
                    return ok(name === "SELECT" ? "[READ-WRITE] selected" : "[READ-ONLY] examined");
                }
                case "STATUS": {
                    const b = this.srv.mailboxes.get(String(args[0]));
                    if (!b) return no("[NONEXISTENT] no such mailbox");
                    const unseen = b.messages.filter((m) => !m.flags.has("\\Seen")).length;
                    this.send(
                        `* STATUS ${quote(b.name)} (MESSAGES ${b.messages.length} UIDNEXT ${b.uidNext} UIDVALIDITY ${b.uidValidity} UNSEEN ${unseen} RECENT 0)`,
                    );
                    return ok();
                }
                case "CLOSE":
                case "UNSELECT":
                    this.selected = null;
                    return ok();
                case "IDLE":
                    this.idleTag = tag;
                    this.send("+ idling");
                    this.flush();
                    return;
                case "APPEND": {
                    const b = this.srv.mailboxes.get(String(args[0]));
                    if (!b) return no("[TRYCREATE] no such mailbox");
                    const flags = Array.isArray(args[1]) ? (args[1] as string[]) : [];
                    const raw = args.find((a) => Buffer.isBuffer(a)) as Buffer;
                    const msg = {
                        uid: b.uidNext++,
                        flags: new Set(flags),
                        internalDate: new Date(),
                        raw: Buffer.from(raw),
                    };
                    b.messages.push(msg);
                    this.srv.added(b.name, this);
                    return ok(`[APPENDUID ${b.uidValidity} ${msg.uid}] appended`);
                }
                case "DELETE":
                case "RENAME":
                case "CREATE":
                    return no("not allowed here");
            }
            const box = this.selected;
            if (!box) return no("select a mailbox first");
            const max =
                box.messages.length > 0
                    ? (box.messages[box.messages.length - 1] as FakeMessage).uid
                    : 0;
            const pick = (set: string) =>
                box.messages.filter((m, i) =>
                    uid ? inSet(set, m.uid, max) : inSet(set, i + 1, box.messages.length),
                );
            switch (name) {
                case "SEARCH":
                case "UID SEARCH": {
                    let found = box.messages;
                    for (let i = 0; i < args.length; i++) {
                        const key = String(args[i]).toUpperCase();
                        if (key === "ALL") continue;
                        if (key === "UID") {
                            const set = String(args[++i]);
                            found = found.filter((m) => inSet(set, m.uid, max));
                        } else if (key === "SINCE") {
                            const d = parseSearchDate(String(args[++i]));
                            found = found.filter((m) => m.internalDate >= d);
                        } else if (key === "HEADER") {
                            const field = String(args[++i]).toLowerCase();
                            const value = String(args[++i]).toLowerCase();
                            found = found.filter((m) => {
                                const head = m.raw.toString("utf8").split("\r\n\r\n")[0] ?? "";
                                return head
                                    .split("\r\n")
                                    .some(
                                        (l) =>
                                            l.toLowerCase().startsWith(`${field}:`) &&
                                            l.toLowerCase().includes(value),
                                    );
                            });
                        } else {
                            return bad(`search key ${key} not supported`);
                        }
                    }
                    this.send(
                        `* SEARCH${found.map((m) => ` ${uid ? m.uid : box.messages.indexOf(m) + 1}`).join("")}`,
                    );
                    return ok();
                }
                case "FETCH":
                case "UID FETCH": {
                    const items = (Array.isArray(args[1]) ? args[1] : [args[1]]).map((t) =>
                        String(t).toUpperCase(),
                    );
                    for (const m of pick(String(args[0]))) {
                        const seq = box.messages.indexOf(m) + 1;
                        const out: (string | Buffer)[] = [`UID ${m.uid}`];
                        let body: Buffer | null = null;
                        let bodyName = "";
                        for (const item of items) {
                            if (item === "FLAGS") out.push(`FLAGS (${[...m.flags].join(" ")})`);
                            else if (item === "INTERNALDATE")
                                out.push(`INTERNALDATE "${imapDate(m.internalDate)}"`);
                            else if (item === "RFC822.SIZE")
                                out.push(`RFC822.SIZE ${m.raw.length}`);
                            else if (item.startsWith("BODY")) {
                                const part = /^BODY(\.PEEK)?\[\](?:<(\d+)(?:\.(\d+))?>)?$/.exec(
                                    item,
                                );
                                if (!part) return bad(`fetch item ${item} not supported`);
                                const start = Number(part[2] ?? 0);
                                const len = part[3] === undefined ? m.raw.length : Number(part[3]);
                                body = m.raw.subarray(start, start + len);
                                bodyName = part[2] === undefined ? "BODY[]" : `BODY[]<${start}>`;
                                if (!part[1]) m.flags.add("\\Seen");
                            }
                        }
                        const head = `* ${seq} FETCH (${out.join(" ")}`;
                        if (body) {
                            this.send(Buffer.from(`${head} ${bodyName} {${body.length}}\r\n`));
                            this.send(body);
                            this.send(")");
                        } else {
                            this.send(`${head})`);
                        }
                    }
                    return ok();
                }
                case "STORE":
                case "UID STORE": {
                    const mode = String(args[1]).toUpperCase();
                    const flags = (Array.isArray(args[2]) ? args[2] : [args[2]]).map(String);
                    for (const m of pick(String(args[0]))) {
                        for (const f of flags) {
                            if (mode.startsWith("+")) m.flags.add(f);
                            else if (mode.startsWith("-")) m.flags.delete(f);
                        }
                        if (!mode.endsWith(".SILENT"))
                            this.send(
                                `* ${box.messages.indexOf(m) + 1} FETCH (UID ${m.uid} FLAGS (${[...m.flags].join(" ")}))`,
                            );
                    }
                    return ok();
                }
                case "COPY":
                case "UID COPY":
                case "MOVE":
                case "UID MOVE": {
                    if (name.endsWith("MOVE") && this.srv.opts.move === false)
                        return bad("MOVE not supported");
                    const target = this.srv.mailboxes.get(String(args[1]));
                    if (!target) return no("[TRYCREATE] no such mailbox");
                    const src: number[] = [];
                    const dst: number[] = [];
                    const moving = pick(String(args[0]));
                    for (const m of moving) {
                        const copy = {
                            uid: target.uidNext++,
                            flags: new Set(m.flags),
                            internalDate: m.internalDate,
                            raw: m.raw,
                        };
                        target.messages.push(copy);
                        src.push(m.uid);
                        dst.push(copy.uid);
                    }
                    this.srv.added(target.name, this);
                    const code = `[COPYUID ${target.uidValidity} ${src.join(",")} ${dst.join(",")}]`;
                    if (name.endsWith("COPY")) return ok(`${code} copied`);
                    this.send(`* OK ${code} moved`);
                    for (const m of [...moving].reverse()) {
                        const seq = box.messages.indexOf(m) + 1;
                        box.messages.splice(seq - 1, 1);
                        this.send(`* ${seq} EXPUNGE`);
                        this.srv.expunged(box.name, seq, this);
                    }
                    return ok();
                }
                case "EXPUNGE":
                case "UID EXPUNGE": {
                    for (let i = box.messages.length - 1; i >= 0; i--) {
                        if ((box.messages[i] as FakeMessage).flags.has("\\Deleted")) {
                            box.messages.splice(i, 1);
                            this.send(`* ${i + 1} EXPUNGE`);
                        }
                    }
                    return ok();
                }
                default:
                    return bad(`unknown command ${name}`);
            }
        } catch (err) {
            return bad((err as Error).message);
        }
    }
}
