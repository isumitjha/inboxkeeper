import { composeNote } from "../mail/compose.ts";
import { MailError, type MailSession } from "../mail/mailbox.ts";
import { CATEGORIES, CATEGORY_LABELS } from "../model/decision.ts";
import { clip, dayOf, dayRange } from "../text.ts";
import type { AccountRow } from "./accounts.ts";
import { audit, type Ctx } from "./context.ts";

// The daily digest: a plain-text summary of the day before, added to the inbox with IMAP APPEND
// for accounts that ask for one. It is a message in the owner's own mailbox; nothing is sent.

const LISTED = 20;

/** The digest of one account's day, or null if nothing arrived that day. */
export function digestOf(
    ctx: Ctx,
    acct: AccountRow,
    day: string,
): { subject: string; text: string } | null {
    const [from, to] = dayRange(day);
    const rows = ctx.db.all<{
        category: string | null;
        status: string;
        from_name: string;
        from_addr: string;
        subject: string;
        draft: string | null;
    }>(
        `SELECT m.category, m.status, m.from_name, m.from_addr, m.subject, d.status AS draft
         FROM messages m LEFT JOIN drafts d ON d.message_id = m.id
         WHERE m.account_id = $a AND m.received_at BETWEEN $from AND $to
         ORDER BY m.received_at, m.id`,
        { a: acct.id, from, to },
    );
    if (rows.length === 0) return null;
    const reply = rows.filter((r) => r.category === "needs_reply");
    const lines = [
        `inboxkeeper looked at ${rows.length} ${rows.length === 1 ? "email" : "emails"} in ${acct.name} (${acct.email}) on ${day}.`,
        "",
    ];
    if (reply.length > 0) {
        lines.push(`Needs a reply: ${reply.length} (names and subjects as the senders wrote them)`);
        for (const r of reply.slice(0, LISTED))
            lines.push(
                `- ${clip(r.from_name || r.from_addr, 80)}: ${clip(r.subject || "(no subject)", 120)}`,
            );
        if (reply.length > LISTED) lines.push(`- and ${reply.length - LISTED} more`);
        lines.push("");
    }
    for (const c of CATEGORIES) {
        const n = rows.filter((r) => r.category === c).length;
        if (c !== "needs_reply" && n > 0) lines.push(`${CATEGORY_LABELS[c]}: ${n}`);
    }
    const unsorted = rows.filter((r) => r.category === null).length;
    if (unsorted > 0) lines.push(`Not sorted: ${unsorted}`);
    const waiting = rows.filter((r) => r.status === "suggested").length;
    const drafts = rows.filter((r) => r.draft === "proposed").length;
    lines.push(
        "",
        `Waiting for you: ${waiting} ${waiting === 1 ? "suggestion" : "suggestions"} and ${drafts} reply ${drafts === 1 ? "draft" : "drafts"}.`,
        `${ctx.baseUrl}/?day=${day}&account=${acct.id}`,
        "",
        "inboxkeeper added this summary to your inbox. It was not sent to anyone.",
    );
    return {
        subject: `Your mail on ${day}: ${reply.length > 0 ? `${reply.length} to reply to` : `${rows.length} sorted`}`,
        text: lines.join("\n"),
    };
}

/**
 * Adds the digest of the day before to the inbox, once that day, from the account's hour on.
 * Recorded before it is added, so the message is known when it comes back as new mail and a
 * lost answer can't lead to a second one. A failure is logged, not retried, and never stops
 * the sorting.
 */
export async function addDigest(ctx: Ctx, acct: AccountRow, s: MailSession): Promise<void> {
    const now = ctx.now();
    if (acct.digest !== 1 || new Date(now).getHours() < acct.digest_hour) return;
    const day = dayOf(dayRange(dayOf(now))[0] - 1);
    const params = { a: acct.id, d: day };
    if (ctx.db.get("SELECT 1 FROM digests WHERE account_id = $a AND day = $d", params)) return;
    const digest = digestOf(ctx, acct, day);
    if (digest === null) return;
    const { raw, messageId } = composeNote({ address: acct.email, ...digest, date: new Date(now) });
    ctx.db.run(
        "INSERT INTO digests (account_id, day, message_id, created_at) VALUES ($a, $d, $m, $now)",
        { ...params, m: messageId, now },
    );
    try {
        await s.append("INBOX", raw, []);
        audit(ctx, acct.id, null, "system", "daily digest added", `for ${day}; it is not sent`);
    } catch (err) {
        if (!(err instanceof MailError)) throw err;
        audit(ctx, acct.id, null, "system", "adding the daily digest failed", err.message);
    }
}

/** Whether a message in the inbox is one of the account's own digests. */
export const isDigest = (ctx: Ctx, accountId: number, messageId: string | null): boolean =>
    messageId !== null &&
    ctx.db.get("SELECT 1 FROM digests WHERE account_id = $a AND message_id = $m", {
        a: accountId,
        m: messageId,
    }) !== undefined;
