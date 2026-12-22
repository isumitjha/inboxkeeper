import { randomBytes } from "node:crypto";
import { asciiDomain, cleanLine } from "../text.ts";
import type { Address } from "./parse.ts";
import { msgId } from "./parse.ts";

// Builds a reply as an RFC 5322 message for IMAP APPEND into Drafts, and the daily digest for
// the inbox. Every header value is one line (an email's subject can't add a Bcc), non-ASCII text
// uses RFC 2047 encoded words, and the body is base64 UTF-8.

export interface Reply {
    from: Address;
    to: Address;
    subject: string;
    /** The Message-ID of the email being answered, and its References. */
    inReplyTo: string | null;
    references: string[];
    body: string;
    date: Date;
}

const LOCAL = /^[^\s@<>()[\]\\,;:"]{1,64}$/;
const DOMAIN = /^[a-z0-9.-]{1,253}$/;

/**
 * An address as it goes in a header, or null if it can't: an international domain in its ASCII
 * form (xn--bcher-kva.example), which every mail program reads. Letters beyond ASCII before
 * the @ stay UTF-8, as RFC 6532 allows; they have no ASCII form.
 */
export function headerAddress(a: string): string | null {
    const at = a.lastIndexOf("@");
    const local = a.slice(0, at);
    const domain = asciiDomain(a.slice(at + 1));
    return at > 0 && LOCAL.test(local) && DOMAIN.test(domain) ? `${local}@${domain}` : null;
}

export const isHeaderAddress = (a: string): boolean => headerAddress(a) !== null;

/** "Re: " once, however many the original carried. */
export function replySubject(subject: string): string {
    const s = cleanLine(subject).replace(/^((re|aw|sv|antw)\s*:\s*)+/i, "");
    return `Re: ${s}`.slice(0, 900);
}

function encodeWords(text: string): string {
    if (/^[\x20-\x7e]*$/.test(text) && !/=\?/.test(text)) return text;
    const words: string[] = [];
    let chunk = "";
    for (const ch of text) {
        if (Buffer.byteLength(chunk + ch) > 45) {
            words.push(chunk);
            chunk = "";
        }
        chunk += ch;
    }
    if (chunk) words.push(chunk);
    return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString("base64")}?=`).join("\r\n ");
}

function mailbox(a: Address): string {
    const address = headerAddress(a.address);
    if (address === null) throw new Error(`not an address that can go in a header`);
    const name = cleanLine(a.name);
    if (name === "") return address;
    const display = /^[\x20-\x7e]*$/.test(name)
        ? `"${name.replace(/["\\]/g, "\\$&")}"`
        : encodeWords(name);
    return `${display} <${address}>`;
}

function fold(name: string, ids: string[]): string {
    let line = `${name}:`;
    const out: string[] = [];
    for (const id of ids) {
        if (line.length + id.length + 1 > 76 && line !== `${name}:`) {
            out.push(line);
            line = "";
        }
        line += ` ${id}`;
    }
    out.push(line);
    return out.join("\r\n");
}

const newMessageId = (from: string, date: Date) =>
    `<${randomBytes(12).toString("hex")}.${date.getTime()}@${headerAddress(from)?.split("@")[1] ?? "invalid"}>`;

/** The headers, then the text as base64 UTF-8 with CRLF line ends. */
function message(headers: string[], text: string): Buffer {
    const body = Buffer.from(`${text.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n")}\r\n`)
        .toString("base64")
        .replace(/.{76}/g, "$&\r\n");
    return Buffer.from(
        `${[
            ...headers,
            "MIME-Version: 1.0",
            "Content-Type: text/plain; charset=utf-8",
            "Content-Transfer-Encoding: base64",
        ].join("\r\n")}\r\n\r\n${body.replace(/\r\n$/, "")}\r\n`,
    );
}

export function composeReply(r: Reply): { raw: Buffer; messageId: string; subject: string } {
    const messageId = newMessageId(r.from.address, r.date);
    const subject = replySubject(r.subject);
    const parent = msgId(r.inReplyTo);
    const refs = [...r.references.filter((id) => msgId(id) !== null)];
    if (parent && !refs.includes(parent)) refs.push(parent);
    const headers = [
        `Date: ${r.date.toUTCString()}`,
        `From: ${mailbox(r.from)}`,
        `To: ${mailbox(r.to)}`,
        `Subject: ${encodeWords(subject)}`,
        `Message-ID: ${messageId}`,
        ...(parent ? [`In-Reply-To: ${parent}`] : []),
        ...(refs.length > 0 ? [fold("References", refs.slice(-20))] : []),
    ];
    return { raw: message(headers, r.body), messageId, subject };
}

/** A note from inboxkeeper to the account's own address, marked as machine-made. */
export function composeNote(n: { address: string; subject: string; text: string; date: Date }): {
    raw: Buffer;
    messageId: string;
} {
    const messageId = newMessageId(n.address, n.date);
    const headers = [
        `Date: ${n.date.toUTCString()}`,
        `From: ${mailbox({ name: "inboxkeeper", address: n.address })}`,
        `To: ${mailbox({ name: "", address: n.address })}`,
        `Subject: ${encodeWords(cleanLine(n.subject))}`,
        `Message-ID: ${messageId}`,
        "Auto-Submitted: auto-generated",
    ];
    return { raw: message(headers, n.text), messageId };
}
