import { type FetchMessageObject, ImapFlow, type ImapTransport } from "imapflow";
import {
    type AccountConn,
    type Connector,
    type FolderInfo,
    MailError,
    type MailSession,
    type RawMessage,
} from "./mailbox.ts";

// The only module that talks IMAP, through imapflow (MIT, maintained by the author of
// Nodemailer; handles literals, IDLE, UIDPLUS, MOVE and the many server quirks). It calls only
// what MailSession needs: no messageDelete, mailboxDelete or expunge, and no SMTP anywhere.

export interface ImapOptions {
    /** Tests connect to an in-process IMAP server through this instead of a TLS socket. */
    transport?: ImapTransport;
    autoIdleDelay?: number;
}

/** A message for the owner, without the password even if a server echoed it back. */
function describe(err: unknown, password: string): string {
    const e = err as {
        message?: string;
        responseText?: string;
        code?: string;
        authenticationFailed?: boolean;
    };
    let text = e.responseText || e.message || String(err);
    if (e.code === "ENOTFOUND") text = "the IMAP server's name could not be found";
    else if (e.code === "ECONNREFUSED") text = "the IMAP server refused the connection";
    else if (e.authenticationFailed || /authenticat/i.test(text))
        text = `sign-in failed (check the username and app password): ${text}`;
    if (password.length >= 4) text = text.split(password).join("***");
    return text.replace(/\s+/g, " ").slice(0, 300);
}

const toRaw = (m: FetchMessageObject): RawMessage => ({
    uid: m.uid,
    flags: [...(m.flags ?? [])],
    internalDate: m.internalDate ? new Date(m.internalDate).getTime() : Date.now(),
    size: m.size ?? m.source?.length ?? 0,
    source: m.source ?? Buffer.alloc(0),
});

class ImapSession implements MailSession {
    private readonly client: ImapFlow;
    private readonly password: string;

    constructor(client: ImapFlow, password: string) {
        this.client = client;
        this.password = password;
    }

    private async in<T>(folder: string, fn: () => Promise<T>): Promise<T> {
        try {
            const lock = await this.client.getMailboxLock(folder);
            try {
                return await fn();
            } finally {
                lock.release();
            }
        } catch (err) {
            if (err instanceof MailError) throw err;
            throw new MailError(describe(err, this.password));
        }
    }

    async folders(): Promise<FolderInfo[]> {
        try {
            const list = await this.client.list();
            return list.map((f) => ({
                path: f.path,
                specialUse: f.specialUse ?? null,
                flags: [...f.flags],
            }));
        } catch (err) {
            throw new MailError(describe(err, this.password));
        }
    }

    async uidValidity(folder: string): Promise<string> {
        try {
            const st = await this.client.status(folder, { uidValidity: true });
            if (!st || st.uidValidity === undefined)
                throw new MailError(`the server did not say how ${folder} is numbered`);
            return String(st.uidValidity);
        } catch (err) {
            if (err instanceof MailError) throw err;
            throw new MailError(describe(err, this.password));
        }
    }

    async open(folder: string): Promise<{ uidValidity: string; uidNext: number }> {
        try {
            const box = await this.client.mailboxOpen(folder);
            return { uidValidity: String(box.uidValidity), uidNext: box.uidNext };
        } catch (err) {
            throw new MailError(describe(err, this.password));
        }
    }

    list(
        folder: string,
        q: { afterUid?: number; since?: Date; limit: number; maxBytes: number },
    ): Promise<RawMessage[]> {
        return this.in(folder, async () => {
            let uids: number[];
            if (q.since !== undefined) {
                const found = await this.client.search({ since: q.since }, { uid: true });
                uids = (found || []).sort((a, b) => a - b).slice(-q.limit);
            } else {
                const after = q.afterUid ?? 0;
                const found = await this.client.search({ uid: `${after + 1}:*` }, { uid: true });
                // "n:*" also matches the last message when every UID is below n.
                uids = (found || [])
                    .filter((u) => u > after)
                    .sort((a, b) => a - b)
                    .slice(0, q.limit);
            }
            if (uids.length === 0) return [];
            const out: RawMessage[] = [];
            for await (const m of this.client.fetch(
                uids.join(","),
                {
                    uid: true,
                    flags: true,
                    internalDate: true,
                    size: true,
                    // BODY.PEEK: reading a message never marks it as read.
                    source: { maxLength: q.maxBytes },
                },
                { uid: true },
            )) {
                out.push(toRaw(m));
            }
            return out.sort((a, b) => a.uid - b.uid);
        });
    }

    fetch(folder: string, uid: number, maxBytes: number): Promise<RawMessage | null> {
        return this.in(folder, async () => {
            const m = await this.client.fetchOne(
                String(uid),
                {
                    uid: true,
                    flags: true,
                    internalDate: true,
                    size: true,
                    source: { maxLength: maxBytes },
                },
                { uid: true },
            );
            return m && m.uid === uid ? toRaw(m) : null;
        });
    }

    flags(folder: string, uid: number): Promise<string[] | null> {
        return this.in(folder, async () => {
            const m = await this.client.fetchOne(
                String(uid),
                { uid: true, flags: true },
                { uid: true },
            );
            return m && m.uid === uid ? [...(m.flags ?? [])] : null;
        });
    }

    addFlags(folder: string, uid: number, flags: string[]): Promise<void> {
        return this.in(folder, async () => {
            if (!(await this.client.messageFlagsAdd(String(uid), flags, { uid: true })))
                throw new MailError(`could not set ${flags.join(" ")} on message ${uid}`);
        });
    }

    removeFlags(folder: string, uid: number, flags: string[]): Promise<void> {
        return this.in(folder, async () => {
            if (!(await this.client.messageFlagsRemove(String(uid), flags, { uid: true })))
                throw new MailError(`could not clear ${flags.join(" ")} on message ${uid}`);
        });
    }

    move(folder: string, uid: number, target: string): Promise<number | null> {
        // Without the MOVE extension imapflow would copy, mark the original \Deleted and
        // expunge, which also removes anything else the owner had marked deleted. Refuse.
        if (!this.client.capabilities.has("MOVE")) {
            return Promise.reject(
                new MailError(
                    "this server does not support IMAP MOVE, and moving without it means deleting, so inboxkeeper does not move mail here",
                ),
            );
        }
        return this.in(folder, async () => {
            const r = await this.client.messageMove(String(uid), target, { uid: true });
            if (!r) throw new MailError(`could not move message ${uid} to ${target}`);
            return r.uidMap?.get(uid) ?? null;
        });
    }

    async append(folder: string, raw: Buffer, flags: string[]): Promise<number | null> {
        try {
            const r = await this.client.append(folder, raw, flags);
            if (!r) throw new MailError(`could not save to ${folder}`);
            return r.uid ?? null;
        } catch (err) {
            if (err instanceof MailError) throw err;
            throw new MailError(describe(err, this.password));
        }
    }

    findByMessageId(folder: string, messageId: string): Promise<number[]> {
        return this.in(folder, async () => {
            const found = await this.client.search(
                { header: { "message-id": messageId } },
                { uid: true },
            );
            return (found || []).sort((a, b) => a - b);
        });
    }

    async waitForChange(ms: number, signal?: AbortSignal): Promise<void> {
        if (this.client.mailbox === false || this.client.mailbox.path !== "INBOX")
            await this.open("INBOX");
        // imapflow starts IDLE by itself once the connection is quiet and reports new mail as
        // "exists"; servers without IDLE are polled with NOOP.
        await new Promise<void>((resolve) => {
            const done = () => {
                clearTimeout(timer);
                this.client.off("exists", done);
                this.client.off("close", done);
                signal?.removeEventListener("abort", done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            this.client.on("exists", done);
            this.client.on("close", done);
            signal?.addEventListener("abort", done);
        });
        if (!this.client.usable) throw new MailError("the IMAP connection closed");
    }

    async close(): Promise<void> {
        try {
            await this.client.logout();
        } catch {
            this.client.close();
        }
    }
}

/** Connects over TLS only (port 993 style), with the certificate checked. */
export function imapConnector(opts: ImapOptions = {}): Connector {
    return async (a: AccountConn) => {
        const client = new ImapFlow({
            host: a.host,
            port: a.port,
            secure: true,
            auth: { user: a.username, pass: a.password },
            tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
            logger: false,
            emitLogs: false,
            connectionTimeout: 30_000,
            greetingTimeout: 16_000,
            socketTimeout: 10 * 60_000,
            maxLiteralSize: 64 * 1024 * 1024,
            maxResponseSize: 128 * 1024 * 1024,
            ...(opts.autoIdleDelay === undefined ? {} : { autoIdleDelay: opts.autoIdleDelay }),
            ...(opts.transport ? { transport: opts.transport } : {}),
        });
        // Errors after connect also reject the call in progress; without a listener an
        // EventEmitter "error" would stop the whole process.
        client.on("error", () => {});
        try {
            await client.connect();
        } catch (err) {
            client.close();
            throw new MailError(describe(err, a.password));
        }
        return new ImapSession(client, a.password);
    };
}
