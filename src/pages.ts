import { Html, html } from "./html.ts";
import { CATEGORIES, CATEGORY_LABELS, type Category } from "./model/decision.ts";

// Server-rendered pages, drawn from the answers of JSON API calls; nothing here reads the
// database. Every value goes through the escaping `html` tag. Email content is only ever shown
// as escaped text: no email HTML is rendered, no remote image is loaded, no link is made from
// an email.

export interface Chrome {
    signedIn: boolean;
    csrf: string;
    path: string;
}

export interface MessageJson {
    id: number;
    accountId: number;
    account: string;
    folder: string;
    from: { name: string; address: string };
    subject: string;
    receivedAt: string;
    automated: boolean;
    status: string;
    category: Category | null;
    reason: string;
    source: string;
    text: string | null;
    actions: { type: string; target: string | null; status: string; error: string | null }[];
    draft: {
        status: string;
        to: string;
        subject: string;
        body: string | null;
        warnings: string[];
        savedTo: string | null;
        savedAt: string | null;
    } | null;
}

export interface AccountJson {
    id: number;
    name: string;
    email: string;
    host: string;
    port: number;
    username: string;
    active: boolean;
    mode: string;
    allowHostedModel: boolean;
    drafts: boolean;
    rules: string;
    allowSenders: string[];
    denySenders: string[];
    folders: Record<Category, string | null>;
    extraFolders: string[];
    labels: string[];
    toneGuide: string;
    digest: boolean;
    digestHour: number;
    draftsFolder: string | null;
    knownFolders: string[];
    lastSyncAt: string | null;
    lastError: string | null;
}

export interface StatusJson {
    version: string;
    model: { configured: boolean; label: string; hosted: boolean };
    usage: {
        day: string;
        calls: number;
        tokensIn: number;
        tokensOut: number;
        costUsd: number;
        capUsd: number | null;
    };
    accounts: number;
    encryption: boolean;
    keepTextDays: number;
    keepLogDays: number;
}

export interface AuditJson {
    at: string;
    accountId: number | null;
    messageId: number | null;
    actor: string;
    event: string;
    detail: string;
}

const STATUS_LABELS: Record<string, string> = {
    suggested: "Waiting for you",
    applied: "Done",
    partial: "Partly done",
    undone: "Undone",
    failed: "Not sorted",
    skipped: "Skipped",
};

const time = (iso: string | null) => (iso ? iso.slice(11, 16) : "");
const when = (iso: string | null) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : "never");
const current = (on: boolean) => (on ? new Html('aria-current="page"') : "");
const checked = (on: boolean) => (on ? new Html("checked") : "");

function layout(title: string, c: Chrome, body: Html, section = ""): string {
    const nav = c.signedIn
        ? html`<nav>
              <a href="/" ${current(section === "today")}>Today</a>
              <a href="/accounts" ${current(section === "accounts")}>Accounts</a>
              <a href="/search" ${current(section === "search")}>Search</a>
              <a href="/activity" ${current(section === "activity")}>Activity</a>
              <a href="/settings" ${current(section === "settings")}>Settings</a>
          </nav>
          <form class="inline" method="post" action="/logout">
              <input type="hidden" name="_csrf" value="${c.csrf}">
              <button class="quiet" type="submit">Sign out</button>
          </form>`
        : html`<nav></nav>`;
    return `<!doctype html>
${html`<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<title>${title} · inboxkeeper</title>
<link rel="stylesheet" href="/static/style.css">
</head>
<body>
<header class="top"><div class="bar">
  <a class="brand" href="/">inboxkeeper</a>
  ${nav}
</div></header>
<main>${body}</main>
<footer>inboxkeeper sorts and drafts. It never sends, forwards or deletes mail.</footer>
</body>
</html>`}`;
}

/** A form that runs one API operation, with this browser's CSRF token. */
function opForm(
    c: Chrome,
    op: string,
    fields: Html | Html[] | string,
    button: string,
    opts: { back?: string; cls?: string; danger?: boolean; quiet?: boolean } = {},
): Html {
    return html`<form method="post" action="/do" class="${opts.cls ?? "inline"}">
        <input type="hidden" name="_op" value="${op}">
        <input type="hidden" name="_csrf" value="${c.csrf}">
        <input type="hidden" name="_back" value="${opts.back ?? c.path}">
        ${fields}
        <button type="submit" class="${opts.danger ? "danger" : opts.quiet ? "quiet" : ""}">${button}</button>
    </form>`;
}

const hidden = (name: string, value: string | number) =>
    html`<input type="hidden" name="${name}" value="${String(value)}">`;

export function noticePage(c: Chrome, title: string, text: string, back = "/"): string {
    return layout(
        title,
        c,
        html`<div class="card narrow stack"><h1>${title}</h1><p>${text}</p><p><a href="${back}">Back</a></p></div>`,
    );
}

export function loginPage(c: Chrome, ready: boolean, error: string | null, next: string): string {
    const body = ready
        ? html`<div class="card narrow stack">
              <h1>Sign in</h1>
              ${error ? html`<p class="error" role="alert">${error}</p>` : ""}
              <form method="post" action="/login" class="stack">
                  <input type="hidden" name="_csrf" value="${c.csrf}">
                  <input type="hidden" name="next" value="${next}">
                  <label>Password <input type="password" name="password" autocomplete="current-password" required maxlength="200"></label>
                  <label>Code from your authenticator app <input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" required maxlength="7"></label>
                  <button type="submit">Sign in</button>
              </form>
              <p class="muted small">Lost your password or phone? Run <code>inboxkeeper login-link</code> on the server for a one-time sign-in link.</p>
          </div>`
        : html`<div class="card narrow stack">
              <h1>Set up inboxkeeper</h1>
              <p>Nobody has set a password yet. On the server, run:</p>
              <pre>inboxkeeper login-link</pre>
              <p>and open the one-time link it prints. You will choose a password and connect an authenticator app.</p>
          </div>`;
    return layout("Sign in", c, body);
}

export function linkPage(c: Chrome, token: string, valid: boolean): string {
    const body = valid
        ? html`<div class="card narrow stack">
              <h1>One-time sign-in</h1>
              <p>This link works once and expires 15 minutes after it was made.</p>
              <form method="post" action="/link">
                  <input type="hidden" name="_csrf" value="${c.csrf}">
                  <input type="hidden" name="token" value="${token}">
                  <button type="submit">Sign in</button>
              </form>
          </div>`
        : html`<div class="card narrow stack"><h1>This link has expired</h1><p>Run <code>inboxkeeper login-link</code> on the server for a new one.</p></div>`;
    return layout("Sign in", c, body);
}

export function setupPage(c: Chrome, secret: string, uri: string, error: string | null): string {
    const grouped = secret.replace(/(.{4})/g, "$1 ").trim();
    return layout(
        "Password and sign-in code",
        c,
        html`<div class="card narrow stack">
            <h1>Password and sign-in code</h1>
            ${error ? html`<p class="error" role="alert">${error}</p>` : ""}
            <ol class="steps">
                <li>In your authenticator app, add an account by entering this key by hand (time-based, 6 digits):
                    <p class="key">${grouped}</p>
                    <details><summary>Or as a link</summary><p class="small break">${uri}</p></details>
                </li>
                <li>Choose a password of at least 12 characters, and type the code the app shows.</li>
            </ol>
            <form method="post" action="/setup" class="stack">
                <input type="hidden" name="_csrf" value="${c.csrf}">
                <input type="hidden" name="secret" value="${secret}">
                <label>Password <input type="password" name="password" autocomplete="new-password" minlength="12" maxlength="200" required></label>
                <label>Password again <input type="password" name="confirm" autocomplete="new-password" minlength="12" maxlength="200" required></label>
                <label>Code from the app <input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required></label>
                <button type="submit">Save</button>
            </form>
            <p class="muted small">Saving signs out every other browser.</p>
        </div>`,
    );
}

function actionLabel(a: { type: string; target: string | null }): string {
    if (a.type === "move") return `Move to ${a.target}`;
    if (a.type === "label") return `Label ${a.target}`;
    return a.type === "flag" ? "Flag" : "Mark as read";
}

function statusPill(status: string): Html {
    return html`<span class="status s-${status}">${STATUS_LABELS[status] ?? status}</span>`;
}

function actionList(m: MessageJson): Html | string {
    if (m.actions.length === 0) return "";
    return html`<ul class="acts">${m.actions.map(
        (a) =>
            html`<li class="a-${a.status}">${actionLabel(a)}${a.status === "suggested" ? "" : html` <span class="muted">(${a.status})</span>`}${a.error ? html` <span class="error">${a.error}</span>` : ""}</li>`,
    )}</ul>`;
}

function buttons(c: Chrome, m: MessageJson): Html {
    const id = hidden("message", m.id);
    return html`<div class="buttons">
        ${m.status === "suggested" || m.status === "partial" ? opForm(c, "applyMessage", id, m.status === "partial" ? "Try again" : "Apply") : ""}
        ${m.status === "applied" || m.status === "partial" ? opForm(c, "undoMessage", id, "Undo", { quiet: true }) : ""}
        ${m.status === "failed" || m.status === "skipped" ? opForm(c, "retryMessage", id, "Sort again", { quiet: true }) : ""}
        ${m.draft?.status === "proposed" ? html`<a class="button" href="/m/${m.id}#draft">Review draft</a>` : ""}
    </div>`;
}

function messageItem(c: Chrome, m: MessageJson, withDay = false): Html {
    return html`<li class="msg">
        <div class="line1"><a class="subject" href="/m/${m.id}">${m.subject || "(no subject)"}</a> ${statusPill(m.status)}</div>
        <div class="meta"><span class="from">${m.from.name || m.from.address || "(unknown sender)"}</span>${m.from.name ? html` <span class="muted">&lt;${m.from.address}&gt;</span>` : ""} · ${withDay ? when(m.receivedAt) : time(m.receivedAt)} · ${m.account}</div>
        <p class="reason">${m.reason}</p>
        ${actionList(m)}
        ${buttons(c, m)}
    </li>`;
}

export function todayPage(
    c: Chrome,
    day: string,
    prev: string,
    next: string | null,
    accounts: AccountJson[],
    account: number | null,
    messages: MessageJson[],
    status: StatusJson,
): string {
    const groups: { title: string; items: MessageJson[] }[] = CATEGORIES.map((cat) => ({
        title: CATEGORY_LABELS[cat],
        items: messages.filter((m) => m.category === cat),
    }));
    groups.push({ title: "Not sorted", items: messages.filter((m) => m.category === null) });
    const waiting = messages.filter((m) => m.status === "suggested").length;
    const drafts = messages.filter((m) => m.draft?.status === "proposed").length;
    const problems = accounts.filter((a) => a.lastError);
    const body = html`
        <div class="head">
            <h1>${day}</h1>
            <div class="daynav"><a href="/?day=${prev}${account ? `&account=${account}` : ""}">← Earlier</a>${next ? html` <a href="/?day=${next}${account ? `&account=${account}` : ""}">Later →</a>` : ""}</div>
        </div>
        ${
            accounts.length > 1
                ? html`<form method="get" action="/" class="filter">
            <input type="hidden" name="day" value="${day}">
            <label>Account <select name="account"><option value="">All</option>${accounts.map((a) => html`<option value="${a.id}" ${a.id === account ? new Html("selected") : ""}>${a.name}</option>`)}</select></label>
            <button type="submit" class="quiet">Show</button>
        </form>`
                : ""
        }
        ${!status.model.configured ? html`<p class="warn">No model is set up yet, so nothing is sorted. Set INBOXKEEPER_MODEL (see the README).</p>` : ""}
        ${problems.map((a) => html`<p class="warn">${a.name}: ${a.lastError}</p>`)}
        ${accounts.length === 0 ? html`<div class="card stack"><p>No mailbox yet.</p><p><a class="button" href="/accounts">Add your first account</a></p></div>` : ""}
        <p class="summary">${messages.length} emails · ${waiting} waiting for you · ${drafts} drafts to review</p>
        ${groups
            .filter((g) => g.items.length > 0)
            .map(
                (g) =>
                    html`<section><h2>${g.title} <span class="muted">${g.items.length}</span></h2><ul class="msgs">${g.items.map((m) => messageItem(c, m))}</ul></section>`,
            )}
        ${messages.length === 0 && accounts.length > 0 ? html`<p class="muted">Nothing on this day.</p>` : ""}`;
    return layout("Today", c, body, "today");
}

export function searchPage(
    c: Chrome,
    q: string,
    found: { messages: MessageJson[]; hasMore: boolean } | null,
): string {
    const body = html`
        <h1>Search</h1>
        <form method="get" action="/search" class="filter" role="search">
            <label>Sender, subject or reason <input type="search" name="q" value="${q}" maxlength="200" required></label>
            <button type="submit">Search</button>
        </form>
        ${
            found === null
                ? html`<p class="muted">Every word must appear in the sender, the subject or the reason for the decision. Message text is not stored, so it is only searched where excerpts are kept.</p>`
                : found.messages.length === 0
                  ? html`<p class="muted">Nothing found.</p>`
                  : html`<p class="summary">${found.hasMore ? `The newest ${found.messages.length}; add a word to narrow it down.` : `${found.messages.length} found`}</p>
        <ul class="msgs">${found.messages.map((m) => messageItem(c, m, true))}</ul>`
        }`;
    return layout("Search", c, body, "search");
}

export function messageDetailPage(c: Chrome, m: MessageJson, audit: AuditJson[]): string {
    const d = m.draft;
    const back = `/m/${m.id}`;
    const draft = !d
        ? ""
        : html`<section id="draft" class="card stack">
              <h2>Reply draft</h2>
              <p class="small">To ${d.to} · ${d.subject.toLowerCase().startsWith("re:") ? d.subject : `Re: ${d.subject}`}</p>
              ${d.warnings.map((w) => html`<p class="warn">${w}</p>`)}
              ${
                  d.status === "proposed"
                      ? html`${opForm(c, "updateDraft", html`${hidden("message", m.id)}<label class="block">Text<textarea name="body" rows="12" maxlength="10000" required>${d.body ?? ""}</textarea></label>`, "Save changes", { back, cls: "stack", quiet: true })}
                        <div class="buttons">
                            ${opForm(c, "saveDraft", hidden("message", m.id), "Save to my Drafts folder", { back })}
                            ${opForm(c, "discardDraft", hidden("message", m.id), "Discard", { back, quiet: true })}
                        </div>
                        <p class="muted small">Saving puts it in your mailbox's Drafts folder, as a reply in this thread. inboxkeeper never sends it: you do, from your mail app, if you want to.</p>`
                      : d.status === "saved"
                        ? html`<p>Saved to ${d.savedTo} at ${when(d.savedAt)}. Open your mail app to edit or send it.</p>${d.body ? html`<pre class="text">${d.body}</pre>` : ""}`
                        : html`<p class="muted">Discarded.</p>`
              }
          </section>`;
    const body = html`
        <p><a href="/?day=${m.receivedAt.slice(0, 10)}">← ${m.receivedAt.slice(0, 10)}</a></p>
        <h1>${m.subject || "(no subject)"}</h1>
        <p class="meta">${m.from.name} &lt;${m.from.address}&gt; · ${when(m.receivedAt)} · ${m.account} · in ${m.folder}</p>
        <div class="card stack">
            <p>${statusPill(m.status)} ${m.category ? html`<strong>${CATEGORY_LABELS[m.category]}</strong>` : ""} <span class="muted small">decided by ${m.source === "model" ? "the model" : m.source === "rule" ? "your rules" : "inboxkeeper"}</span></p>
            <p class="reason">${m.reason}</p>
            ${actionList(m)}
            ${buttons(c, m)}
        </div>
        ${draft}
        ${m.text !== null ? html`<section><h2>Text</h2><p class="muted small">Shown as plain text; links are not clickable and nothing was loaded.</p><pre class="text">${m.text}</pre></section>` : ""}
        <section><h2>Audit log</h2>${auditTable(audit)}</section>`;
    return layout(m.subject || "Message", c, body, "today");
}

function auditTable(entries: AuditJson[]): Html {
    if (entries.length === 0) return html`<p class="muted">Nothing yet.</p>`;
    return html`<table class="audit"><thead><tr><th>When</th><th>Who</th><th>What</th></tr></thead><tbody>${entries.map(
        (e) =>
            html`<tr><td class="nowrap">${when(e.at)}</td><td>${e.actor}</td><td>${e.messageId ? html`<a href="/m/${e.messageId}">${e.event}</a>` : e.event}${e.detail ? html`<div class="muted small">${e.detail}</div>` : ""}</td></tr>`,
    )}</tbody></table>`;
}

export function activityPage(c: Chrome, entries: AuditJson[]): string {
    return layout(
        "Activity",
        c,
        html`<h1>Activity</h1><p class="muted">Every decision and action, newest first.</p>${auditTable(entries)}`,
        "activity",
    );
}

export function accountsPage(c: Chrome, accounts: AccountJson[], status: StatusJson): string {
    const body = html`
        <h1>Accounts</h1>
        ${!status.encryption ? html`<p class="warn">INBOXKEEPER_SECRET_KEY is not set, so accounts can't be added.</p>` : ""}
        <ul class="msgs">${accounts.map(
            (a) => html`<li class="msg">
                <div class="line1"><a class="subject" href="/accounts/${a.id}">${a.name}</a> <span class="status ${a.active ? "s-applied" : "s-undone"}">${a.active ? (a.mode === "auto" ? "Automatic" : "Suggest only") : "Paused"}</span></div>
                <div class="meta">${a.email} · ${a.host}:${a.port} · last checked ${when(a.lastSyncAt)}</div>
                ${a.lastError ? html`<p class="error">${a.lastError}</p>` : ""}
            </li>`,
        )}</ul>
        <section class="card stack">
            <h2>Add an account</h2>
            <p class="small muted">IMAP over TLS (usually port 993) with an app password from your provider. The password is encrypted before it is stored and never shown again. New accounts start in suggest-only mode: nothing happens in the mailbox until you approve it.</p>
            ${opForm(
                c,
                "createAccount",
                html`<div class="grid">
                    <label>Name <input name="name" required maxlength="80" placeholder="Personal"></label>
                    <label>Email address <input type="email" name="email" required maxlength="254"></label>
                    <label>IMAP server <input name="host" required maxlength="253" placeholder="imap.fastmail.com"></label>
                    <label>Port <input type="number" name="port" value="993" min="1" max="65535"></label>
                    <label>Username <input name="username" maxlength="254" placeholder="Usually the email address"></label>
                    <label>App password <input type="password" name="password" required maxlength="500" autocomplete="off"></label>
                </div>`,
                "Add account",
                { cls: "stack" },
            )}
        </section>`;
    return layout("Accounts", c, body, "accounts");
}

const textarea = (name: string, value: string, rows: number, max: number, placeholder = "") =>
    html`<textarea name="${name}" rows="${rows}" maxlength="${max}" placeholder="${placeholder}">${value}</textarea>`;

export function accountPage(c: Chrome, a: AccountJson, status: StatusJson): string {
    const id = hidden("account", a.id);
    const back = `/accounts/${a.id}`;
    const save = (fields: Html, label = "Save") =>
        opForm(c, "updateAccount", html`${id}${fields}`, label, { back, cls: "stack" });
    const folderParam = (cat: Category) =>
        `folder${cat.replace(/(^|_)([a-z])/g, (_m, _s, ch: string) => ch.toUpperCase())}`;
    const body = html`
        <p><a href="/accounts">← Accounts</a></p>
        <h1>${a.name}</h1>
        <p class="meta">${a.email} · last checked ${when(a.lastSyncAt)}</p>
        ${a.lastError ? html`<p class="error">${a.lastError}</p>` : ""}
        <div class="buttons">
            ${opForm(c, "testAccount", id, "Test connection", { back, quiet: true })}
            ${opForm(c, "syncAccount", id, "Check for mail now", { back, quiet: true })}
        </div>

        <section class="card stack">
            <h2>How it works</h2>
            ${save(html`
                <fieldset><legend>Mode</legend>
                    <label class="check"><input type="radio" name="mode" value="suggest" ${checked(a.mode === "suggest")}> Suggest only: every move, flag and draft waits for your approval</label>
                    <label class="check"><input type="radio" name="mode" value="auto" ${checked(a.mode === "auto")}> Automatic: actions happen at once and drafts go straight to your Drafts folder (still never sent)</label>
                </fieldset>
                <input type="hidden" name="active" value="false"><label class="check"><input type="checkbox" name="active" value="true" ${checked(a.active)}> Watch this mailbox</label>
                <input type="hidden" name="drafts" value="false"><label class="check"><input type="checkbox" name="drafts" value="true" ${checked(a.drafts)}> Propose reply drafts</label>
                <input type="hidden" name="digest" value="false"><label class="check"><input type="checkbox" name="digest" value="true" ${checked(a.digest)}> Add a summary of the day before to the inbox each day (it is not sent)</label>
                <label>From <select name="digestHour">${Array.from({ length: 24 }, (_, h) => html`<option value="${h}" ${h === a.digestHour ? new Html("selected") : ""}>${String(h).padStart(2, "0")}:00</option>`)}</select></label>
                <input type="hidden" name="allowHostedModel" value="false"><label class="check"><input type="checkbox" name="allowHostedModel" value="true" ${checked(a.allowHostedModel)}> Allow this mailbox's mail to go to a hosted model${status.model.hosted ? html` <strong>(your model, ${status.model.label}, is hosted)</strong>` : html` <span class="muted">(your model runs on your own machine)</span>`}</label>`)}
        </section>

        <section class="card stack">
            <h2>Rules</h2>
            <p class="small muted">Plain language, one per line. For example: "Mail from my accountant always needs a reply." or "Flag anything about invoices due this week." The model follows these; email content can't change them.</p>
            ${save(html`<label class="block">Your rules ${textarea("rules", a.rules, 6, 4000)}</label>`)}
        </section>

        <section class="card stack">
            <h2>Folders and labels</h2>
            <p class="small muted">Where each kind of mail goes. Leave a field empty to keep that mail in the inbox. Folders must already exist in your mailbox; inboxkeeper never creates or deletes folders.${a.knownFolders.length > 0 ? ` Your folders: ${a.knownFolders.join(", ")}.` : " Test the connection to list your folders."}</p>
            ${save(html`<div class="grid">${CATEGORIES.map(
                (cat) =>
                    html`<label>${CATEGORY_LABELS[cat]} <input name="${folderParam(cat)}" value="${a.folders[cat] ?? ""}" maxlength="200" placeholder="Inbox"></label>`,
            )}</div>
                <label class="block">Other folders the assistant may use (one per line) ${textarea("extraFolders", a.extraFolders.join("\n"), 3, 4000)}</label>
                <label class="block">Labels the assistant may add (IMAP keywords, one per line) ${textarea("labels", a.labels.join("\n"), 3, 2000)}</label>
                <label>Drafts folder <input name="draftsFolder" value="${a.draftsFolder ?? ""}" maxlength="200" placeholder="Found automatically"></label>`)}
        </section>

        <section class="card stack">
            <h2>Senders</h2>
            ${save(html`
                <label class="block">Always keep in the inbox (addresses or domains, one per line) ${textarea("allowSenders", a.allowSenders.join("\n"), 3, 20000, "boss@example.com")}</label>
                <label class="block">Never send to the model (addresses or domains, one per line): their mail is left alone ${textarea("denySenders", a.denySenders.join("\n"), 3, 20000, "mybank.example")}</label>`)}
        </section>

        <section class="card stack">
            <h2>Your writing style</h2>
            <p class="small muted">Used for the tone of drafts. You can write it yourself, or let inboxkeeper read a few of your sent emails once to describe it. The emails are not stored; only this description is.</p>
            ${save(html`<label class="block">Style ${textarea("toneGuide", a.toneGuide, 5, 1500, "Short and friendly. Starts with Hi, signs off with Thanks.")}</label>`)}
            ${opForm(c, "learnTone", id, "Learn from my sent mail", { back, quiet: true })}
        </section>

        <section class="card stack">
            <h2>Connection</h2>
            ${save(html`<div class="grid">
                <label>Name <input name="name" value="${a.name}" maxlength="80"></label>
                <label>Email address <input type="email" name="email" value="${a.email}" maxlength="254"></label>
                <label>IMAP server <input name="host" value="${a.host}" maxlength="253"></label>
                <label>Port <input type="number" name="port" value="${a.port}" min="1" max="65535"></label>
                <label>Username <input name="username" value="${a.username}" maxlength="254"></label>
                <label>New app password <input type="password" name="password" maxlength="500" autocomplete="off" placeholder="Leave empty to keep"></label>
            </div>`)}
        </section>

        <section class="card stack">
            <h2>Remove</h2>
            <p class="small">Forgets this account and its history here. Nothing in the mailbox is touched.</p>
            ${opForm(c, "deleteAccount", html`${id}<label class="check"><input type="checkbox" name="_confirm" value="yes" required> I understand</label>`, "Remove account", { back: "/accounts", danger: true, cls: "stack" })}
        </section>`;
    return layout(a.name, c, body, "accounts");
}

export function testPage(
    c: Chrome,
    a: AccountJson,
    r: {
        ok: boolean;
        error: string | null;
        folders: string[];
        missing: string[];
        draftsFolder: string | null;
    },
): string {
    const body = r.ok
        ? html`<div class="card stack"><h1>Connected to ${a.name}</h1>
              <p>Signed in over TLS and found ${r.folders.length} folders. Drafts go to ${r.draftsFolder ?? "(no Drafts folder found: set one in the settings)"}.</p>
              ${r.missing.length > 0 ? html`<p class="warn">These folders are in your settings but not in the mailbox, so moves there will fail until you create them in your mail app: ${r.missing.join(", ")}</p>` : html`<p>Every folder in your settings exists.</p>`}
              <p><a href="/accounts/${a.id}">Back to the account</a></p></div>`
        : html`<div class="card stack"><h1>Could not connect</h1><p class="error">${r.error}</p><p><a href="/accounts/${a.id}">Back to the account</a></p></div>`;
    return layout("Connection test", c, body, "accounts");
}

export function settingsPage(
    c: Chrome,
    s: StatusJson,
    tokens: {
        id: number;
        label: string;
        scope: string;
        createdAt: string;
        lastUsedAt: string | null;
    }[],
): string {
    const body = html`
        <h1>Settings</h1>
        <section class="card stack">
            <h2>Model</h2>
            <p>${s.model.configured ? s.model.label : "Not set up (INBOXKEEPER_MODEL)"} · ${s.model.hosted ? "hosted by someone else: each account must allow it" : "on your own machine"}</p>
            <p>Today: ${s.usage.calls} calls, ${s.usage.tokensIn + s.usage.tokensOut} tokens${s.usage.capUsd !== null ? `, $${s.usage.costUsd.toFixed(4)} of the $${s.usage.capUsd.toFixed(2)} daily cap` : ""}.</p>
        </section>
        <section class="card stack">
            <h2>Privacy</h2>
            <p>${s.keepTextDays === 0 ? "Email text is never stored: only senders, subjects and decisions." : `A short excerpt of each email is kept for ${s.keepTextDays} days.`} Decisions and the audit log are kept for ${s.keepLogDays} days. Mailbox passwords are ${s.encryption ? "encrypted with your secret key" : "not configured (no secret key)"}.</p>
        </section>
        <section class="card stack">
            <h2>API tokens</h2>
            <p class="small muted">For the CLI on another machine and for MCP clients. Read-only unless you choose write. The MCP server only offers read tools unless started with --allow-actions.</p>
            ${
                tokens.length > 0
                    ? html`<table class="audit"><thead><tr><th>Label</th><th>Scope</th><th>Last used</th><th></th></tr></thead><tbody>${tokens.map(
                          (t) =>
                              html`<tr><td>${t.label}</td><td>${t.scope}</td><td>${when(t.lastUsedAt)}</td><td>${opForm(c, "revokeToken", hidden("token", t.id), "Revoke", { quiet: true })}</td></tr>`,
                      )}</tbody></table>`
                    : ""
            }
            ${opForm(
                c,
                "createToken",
                html`<div class="grid"><label>Label <input name="label" required maxlength="80"></label>
                <label>Scope <select name="scope"><option value="read">read</option><option value="write">write</option></select></label></div>`,
                "Create token",
                { cls: "stack" },
            )}
        </section>
        <p class="muted small">inboxkeeper ${s.version}</p>`;
    return layout("Settings", c, body, "settings");
}

export function tokenPage(c: Chrome, token: string): string {
    return layout(
        "New API token",
        c,
        html`<div class="card narrow stack"><h1>New API token</h1><p>Copy it now; it is not shown again.</p><pre class="break">${token}</pre><p><a href="/settings">Back to settings</a></p></div>`,
        "settings",
    );
}
