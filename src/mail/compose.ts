import { randomBytes } from "node:crypto";
import { cleanLine } from "../text.ts";
import type { Address } from "./parse.ts";
import { msgId } from "./parse.ts";

// Builds a reply as an RFC 5322 message for IMAP APPEND into Drafts. Every header value is one
// line (an email's subject can't add a Bcc), non-ASCII text uses RFC 2047 encoded words, and the
// body is base64 UTF-8.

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

const ADDRESS = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9.-]{1,253}$/;

/** Whether an address can go in a header as it is (ASCII; no international domains yet). */
export const isHeaderAddress = (a: string): boolean => ADDRESS.test(a);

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
    if (!ADDRESS.test(a.address)) throw new Error(`not an address that can go in a header`);
    const name = cleanLine(a.name);
    if (name === "") return a.address;
    const display = /^[\x20-\x7e]*$/.test(name)
        ? `"${name.replace(/["\\]/g, "\\$&")}"`
        : encodeWords(name);
    return `${display} <${a.address}>`;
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

export function composeReply(r: Reply): { raw: Buffer; messageId: string; subject: string } {
    const domain = r.from.address.split("@")[1] as string;
    const messageId = `<${randomBytes(12).toString("hex")}.${r.date.getTime()}@${domain}>`;
    const subject = replySubject(r.subject);
    const parent = msgId(r.inReplyTo);
    const refs = [...r.references.filter((id) => msgId(id) !== null)];
    if (parent && !refs.includes(parent)) refs.push(parent);
    const body = Buffer.from(`${r.body.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n")}\r\n`)
        .toString("base64")
        .replace(/.{76}/g, "$&\r\n");
    const headers = [
        `Date: ${r.date.toUTCString()}`,
        `From: ${mailbox(r.from)}`,
        `To: ${mailbox(r.to)}`,
        `Subject: ${encodeWords(subject)}`,
        `Message-ID: ${messageId}`,
        ...(parent ? [`In-Reply-To: ${parent}`] : []),
        ...(refs.length > 0 ? [fold("References", refs.slice(-20))] : []),
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
    ];
    return {
        raw: Buffer.from(`${headers.join("\r\n")}\r\n\r\n${body.replace(/\r\n$/, "")}\r\n`),
        messageId,
        subject,
    };
}
