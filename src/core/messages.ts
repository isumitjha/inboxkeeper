import { badRequest, conflict, notFound } from "../errors.ts";
import { CATEGORIES } from "../model/decision.ts";
import { cleanText, dayOf, dayRange, fold, iso } from "../text.ts";
import { audit, type Ctx, type P } from "./context.ts";

export interface MessageRow {
    id: number;
    account_id: number;
    folder: string;
    uid_validity: string;
    uid: number;
    message_id: string | null;
    fingerprint: string | null;
    refs: string;
    from_name: string;
    from_addr: string;
    reply_to: string | null;
    subject: string;
    received_at: number;
    automated: number;
    excerpt: string | null;
    status: "suggested" | "applied" | "partial" | "undone" | "failed" | "skipped";
    category: string | null;
    reason: string;
    source: "model" | "rule" | "system";
    created_at: number;
    updated_at: number;
}

export interface ActionRow {
    id: number;
    message_id: number;
    position: number;
    type: "move" | "flag" | "mark_read" | "label";
    arg: string | null;
    status: "suggested" | "applied" | "failed" | "undone" | "skipped";
    undo: string | null;
    error: string | null;
}

export interface DraftRow {
    message_id: number;
    status: "proposed" | "saved" | "discarded";
    body: string | null;
    to_addr: string;
    subject: string;
    warnings: string;
    saved_folder: string | null;
    saved_at: number | null;
}

export const STATUSES = ["suggested", "applied", "partial", "undone", "failed", "skipped"] as const;

export function messageRow(ctx: Ctx, id: unknown): MessageRow {
    const row = ctx.db.get<MessageRow>("SELECT * FROM messages WHERE id = $id", { id: Number(id) });
    if (row === undefined) throw notFound("no such message");
    return row;
}

export function actionsOf(ctx: Ctx, messageId: number): ActionRow[] {
    return ctx.db.all<ActionRow>("SELECT * FROM actions WHERE message_id = $id ORDER BY position", {
        id: messageId,
    });
}

export function draftOf(ctx: Ctx, messageId: number): DraftRow | null {
    return (
        ctx.db.get<DraftRow>("SELECT * FROM drafts WHERE message_id = $id", { id: messageId }) ??
        null
    );
}

function messageJson(ctx: Ctx, row: MessageRow, account: string) {
    const draft = draftOf(ctx, row.id);
    return {
        id: row.id,
        accountId: row.account_id,
        account,
        folder: row.folder,
        from: { name: row.from_name, address: row.from_addr },
        subject: row.subject,
        receivedAt: iso(row.received_at),
        automated: row.automated === 1,
        status: row.status,
        category: row.category,
        reason: row.reason,
        source: row.source,
        text: row.excerpt,
        actions: actionsOf(ctx, row.id).map((a) => ({
            type: a.type,
            target: a.arg,
            status: a.status,
            error: a.error,
        })),
        draft: draft && {
            status: draft.status,
            to: draft.to_addr,
            subject: draft.subject,
            body: draft.body,
            warnings: JSON.parse(draft.warnings) as string[],
            savedTo: draft.saved_folder,
            savedAt: iso(draft.saved_at),
        },
    };
}

const accountName = (ctx: Ctx, id: number) =>
    ctx.db.get<{ name: string }>("SELECT name FROM accounts WHERE id = $id", { id })?.name ?? "";

export function listMessages(ctx: Ctx, p: P) {
    const day = p.day === undefined ? dayOf(ctx.now()) : String(p.day);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)))
        throw badRequest("day must be a date such as 2026-12-11");
    const [from, to] = dayRange(day);
    const where = ["received_at BETWEEN $from AND $to"];
    const params: Record<string, string | number> = { from, to };
    if (p.account !== undefined) {
        where.push("account_id = $account");
        params.account = p.account as number;
    }
    if (p.category !== undefined) {
        where.push("category = $category");
        params.category = String(p.category);
    }
    if (p.status !== undefined) {
        where.push("status = $status");
        params.status = String(p.status);
    }
    return { day, ...newest(ctx, where, params, (p.limit as number | undefined) ?? 200) };
}

/** Messages matching `where`, newest first, at most `limit` of them. */
function newest(ctx: Ctx, where: string[], params: Record<string, string | number>, limit: number) {
    const rows = ctx.db.all<MessageRow>(
        `SELECT * FROM messages WHERE ${where.join(" AND ")} ORDER BY received_at DESC, id DESC LIMIT $limit`,
        { ...params, limit: limit + 1 },
    );
    const names = new Map<number, string>();
    const name = (id: number) => {
        if (!names.has(id)) names.set(id, accountName(ctx, id));
        return names.get(id) as string;
    };
    return {
        messages: rows.slice(0, limit).map((r) => messageJson(ctx, r, name(r.account_id))),
        hasMore: rows.length > limit,
    };
}

/**
 * Every message whose sender, subject, reason or kept excerpt holds each of the words, in any
 * case and with or without accents. Bodies are not stored, so they are not searched.
 */
export function searchMessages(ctx: Ctx, p: P) {
    const words = [...new Set(fold(String(p.q)).split(/\s+/).filter(Boolean))].slice(0, 10);
    if (words.length === 0) throw badRequest("q needs at least one word");
    const text =
        "fold(from_name || ' ' || from_addr || ' ' || subject || ' ' || reason || ' ' || COALESCE(excerpt, ''))";
    const where = words.map((_, i) => `instr(${text}, $w${i}) > 0`);
    const params: Record<string, string | number> = Object.fromEntries(
        words.map((w, i) => [`w${i}`, w]),
    );
    if (p.account !== undefined) {
        where.push("account_id = $account");
        params.account = p.account as number;
    }
    if (p.category !== undefined) {
        where.push("category = $category");
        params.category = String(p.category);
    }
    return newest(ctx, where, params, (p.limit as number | undefined) ?? 50);
}

export function auditOf(ctx: Ctx, where: string, params: Record<string, number>, limit: number) {
    return ctx.db
        .all<{
            id: number;
            account_id: number | null;
            message_id: number | null;
            at: number;
            actor: string;
            event: string;
            detail: string;
        }>(`SELECT * FROM audit WHERE ${where} ORDER BY at DESC, id DESC LIMIT $limit`, {
            ...params,
            limit,
        })
        .map((a) => ({
            at: iso(a.at),
            accountId: a.account_id,
            messageId: a.message_id,
            actor: a.actor,
            event: a.event,
            detail: a.detail,
        }));
}

export function getMessage(ctx: Ctx, p: P) {
    const row = messageRow(ctx, p.message);
    return {
        message: messageJson(ctx, row, accountName(ctx, row.account_id)),
        audit: auditOf(ctx, "message_id = $id", { id: row.id }, 200),
    };
}

export function listAudit(ctx: Ctx, p: P) {
    const limit = (p.limit as number | undefined) ?? 100;
    if (p.account !== undefined)
        return { entries: auditOf(ctx, "account_id = $a", { a: p.account as number }, limit) };
    return { entries: auditOf(ctx, "1 = 1", {}, limit) };
}

export function getMessageJson(ctx: Ctx, id: number) {
    const row = messageRow(ctx, id);
    return messageJson(ctx, row, accountName(ctx, row.account_id));
}

export function updateDraft(ctx: Ctx, p: P) {
    const row = messageRow(ctx, p.message);
    const draft = draftOf(ctx, row.id);
    if (draft === null || draft.status !== "proposed")
        throw conflict(
            "only a proposed draft can be edited; a saved one is edited in your mail app",
        );
    const body = cleanText(String(p.body));
    if (body === "") throw badRequest("the draft can't be empty; discard it instead");
    ctx.db.run("UPDATE drafts SET body = $b, updated_at = $now WHERE message_id = $id", {
        b: body.slice(0, 10_000),
        now: ctx.now(),
        id: row.id,
    });
    audit(ctx, row.account_id, row.id, "owner", "draft edited");
    return { message: getMessageJson(ctx, row.id) };
}

export function discardDraft(ctx: Ctx, p: P) {
    const row = messageRow(ctx, p.message);
    const draft = draftOf(ctx, row.id);
    if (draft === null || draft.status !== "proposed")
        throw conflict("there is no proposed draft to discard");
    ctx.db.run(
        "UPDATE drafts SET status = 'discarded', body = NULL, updated_at = $now WHERE message_id = $id",
        { now: ctx.now(), id: row.id },
    );
    audit(ctx, row.account_id, row.id, "owner", "draft discarded");
    return { message: getMessageJson(ctx, row.id) };
}

export const CATEGORY_ENUM = [...CATEGORIES];
