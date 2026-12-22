import { createHash } from "node:crypto";
import PostalMime from "postal-mime";
import { cleanLine, cleanText, clip, normalizeEmail } from "../text.ts";

// Reads a message into the few fields inboxkeeper uses. Attachments are never decoded into
// anything the model or the web app sees, and links are never fetched: the model gets plain
// text only.

/** How much of a message is downloaded: enough for any real text body. */
export const MAX_SOURCE_BYTES = 256 * 1024;
/** How much text the model sees. */
export const MAX_TEXT = 8000;

export interface Address {
    name: string;
    address: string;
}

export interface ParsedMessage {
    messageId: string | null;
    references: string[];
    from: Address | null;
    replyTo: Address | null;
    to: string[];
    cc: string[];
    subject: string;
    date: number | null;
    text: string;
    attachments: number;
    /** Sent by a machine or to a list: no reply drafts. */
    automated: boolean;
}

const MSG_ID = /^<[^<>\s"]{1,250}>$/;

/** A Message-ID that is safe to put in a header: one `<...>` without spaces or line breaks. */
export function msgId(value: string | undefined | null): string | null {
    const v = (value ?? "").trim();
    return MSG_ID.test(v) ? v : null;
}

export function msgIds(value: string | undefined | null): string[] {
    return (value ?? "").match(/<[^<>\s"]{1,250}>/g) ?? [];
}

const ENTITIES: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    copy: "©",
    reg: "®",
    hellip: "…",
    mdash: "—",
    ndash: "–",
    rsquo: "’",
    lsquo: "‘",
    rdquo: "”",
    ldquo: "“",
};

/**
 * Drops comments and whole script, style, head, template and svg elements in one pass. A lazy
 * regex would rescan to the end for every unclosed opening tag, which a hostile email can use
 * to stall the worker.
 */
function dropBlocks(html: string): string {
    // ASCII-only lower case keeps every index the same as in `html`.
    const lower = html.replace(/[A-Z]/g, (c) => c.toLowerCase());
    const open = /<!--|<(script|style|head|template|svg)\b/g;
    let out = "";
    let at = 0;
    for (let m = open.exec(lower); m !== null; m = open.exec(lower)) {
        out += `${html.slice(at, m.index)} `;
        const comment = m[0] === "<!--";
        const end = lower.indexOf(comment ? "-->" : `</${m[1]}`, open.lastIndex);
        if (end < 0) return out;
        at = comment ? end + 3 : lower.indexOf(">", end) + 1 || lower.length;
        open.lastIndex = at;
    }
    return out + html.slice(at);
}

/** Text from HTML: no tags, no scripts or styles, entities decoded. Link targets are dropped. */
export function htmlToText(html: string): string {
    return (
        dropBlocks(html)
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<\/(p|div|li|tr|h[1-6]|table|blockquote|section|article)\s*>/gi, "\n")
            // [^<>] keeps this linear: a run of "<" without ">" can't make it rescan the rest.
            .replace(/<[^<>]*>/g, " ")
            .replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e: string) => {
                if (e[0] === "#") {
                    const code =
                        e[1] === "x" || e[1] === "X"
                            ? Number.parseInt(e.slice(2), 16)
                            : Number(e.slice(1));
                    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
                }
                return ENTITIES[e.toLowerCase()] ?? m;
            })
            .replace(/[ \t ]+/g, " ")
            .replace(/ *\n */g, "\n")
            .replace(/\n{3,}/g, "\n\n")
            .trim()
    );
}

function first(list: unknown): Address | null {
    const items = Array.isArray(list) ? list : list ? [list] : [];
    for (const a of items as { name?: string; address?: string; group?: unknown[] }[]) {
        const found = a.group ? first(a.group) : null;
        if (found) return found;
        const address = normalizeEmail(a.address ?? "");
        if (address) return { name: cleanLine(a.name ?? "").slice(0, 200), address };
    }
    return null;
}

function all(list: unknown): string[] {
    const out: string[] = [];
    for (const a of (Array.isArray(list) ? list : []) as {
        address?: string;
        group?: { address?: string }[];
    }[]) {
        for (const m of a.group ?? [a]) {
            const address = normalizeEmail(m.address ?? "");
            if (address) out.push(address);
        }
    }
    return out.slice(0, 50);
}

const NO_REPLY =
    /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?)([+.-].*)?@/i;

/**
 * A short hash of who sent a message, when, about what and how big it is. Message-IDs repeat
 * (senders reuse them, and anyone can copy one), so a message is only taken for the one on
 * record when this matches too.
 */
export function fingerprint(p: ParsedMessage, size: number): string {
    return createHash("sha256")
        .update([p.from?.address ?? "", p.date ?? "", p.subject, size].join("\u0000"))
        .digest("base64url")
        .slice(0, 22);
}

export async function parseMessage(source: Buffer): Promise<ParsedMessage> {
    const email = await PostalMime.parse(source, {
        attachmentEncoding: "arraybuffer",
        maxNestingDepth: 32,
        maxPartCount: 500,
        maxHeadersSize: 256 * 1024,
        maxRfc822NestingDepth: 0,
    });
    const header = (key: string) => email.headers.find((h) => h.key === key)?.value ?? "";
    const from = first(email.from);
    const auto = header("auto-submitted").toLowerCase();
    const precedence = header("precedence").toLowerCase();
    const automated =
        (auto !== "" && auto !== "no") ||
        ["bulk", "list", "junk"].includes(precedence) ||
        header("list-id") !== "" ||
        header("list-unsubscribe") !== "" ||
        (from !== null && NO_REPLY.test(from.address));
    const text = email.text?.trim() ? email.text : email.html ? htmlToText(email.html) : "";
    const date = email.date ? Date.parse(email.date) : Number.NaN;
    const refs = msgIds(email.references);
    const inReplyTo = msgId(msgIds(email.inReplyTo)[0]);
    if (inReplyTo && !refs.includes(inReplyTo)) refs.push(inReplyTo);
    return {
        messageId: msgId(email.messageId),
        references: refs.slice(-20),
        from,
        replyTo: first(email.replyTo),
        to: all(email.to),
        cc: all(email.cc),
        subject: cleanLine(email.subject ?? "").slice(0, 500),
        date: Number.isFinite(date) ? date : null,
        text: clip(cleanText(text), MAX_TEXT),
        attachments: email.attachments.filter((a) => a.disposition !== "inline").length,
        automated,
    };
}
