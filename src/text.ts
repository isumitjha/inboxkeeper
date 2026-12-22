// Helpers for text that other people control: subjects, names, addresses, model output.

import { domainToASCII } from "node:url";

const HTML_ESCAPES: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
};

/** Safe in HTML text and in quoted attributes. */
export function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] as string);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// Bidirectional overrides can make a subject read differently from what it says.
const BIDI = /[‪-‮⁦-⁩]/g;

/** Text for a multi-line field: no control characters except newlines and tabs, LF endings. */
export function cleanText(text: string): string {
    return text.replace(/\r\n?/g, "\n").replace(CONTROL, "").replace(BIDI, "").trim();
}

/** Text for a one-line field: whitespace runs (including newlines) become one space. */
export function cleanLine(text: string): string {
    return cleanText(text).replace(/\s+/g, " ");
}

/** Cuts text to `max` characters, marking the cut. */
export function clip(text: string, max: number): string {
    return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

/** A lower-cased email address, or null if it doesn't look like one. */
export function normalizeEmail(value: string): string | null {
    const email = value.trim().toLowerCase();
    return email.length <= 254 && EMAIL.test(email) ? email : null;
}

/** Text for matching: lower case, accents dropped, so "Zoë" and "zoe" find each other. */
export function fold(text: string): string {
    return text
        .normalize("NFKD")
        .replace(/\p{Mn}/gu, "")
        .toLowerCase();
}

/**
 * A domain in its ASCII form, so "bücher.example" and "xn--bcher-kva.example" compare equal;
 * "" if it can't be one.
 */
export const asciiDomain = (domain: string): string => domainToASCII(domain.trim());

/** One entry per line or comma; blank entries dropped, duplicates removed. */
export function lines(text: string, max = 200): string[] {
    const seen = new Set<string>();
    for (const part of text.split(/[\n,]/)) {
        const v = cleanLine(part);
        if (v !== "" && v.length <= 200) seen.add(v);
    }
    return [...seen].slice(0, max);
}

/** The calendar day of a time in the server's time zone, as YYYY-MM-DD. */
export function dayOf(ms: number): string {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The first and last millisecond of a YYYY-MM-DD day in the server's time zone. */
export function dayRange(day: string): [number, number] {
    const [y, m, d] = day.split("-").map(Number) as [number, number, number];
    const start = new Date(y, m - 1, d).getTime();
    return [start, new Date(y, m - 1, d + 1).getTime() - 1];
}

export const iso = (ms: number | null): string | null =>
    ms === null ? null : new Date(ms).toISOString();
