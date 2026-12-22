# Changelog

Notable changes to this project. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0]

### Added

- A daily digest per account, off by default: from the hour you choose (`digestHour`, in the server's time zone), a plain-text summary of the day before is added to the inbox with IMAP APPEND. It lists the emails that need a reply, counts the rest by category, says what is waiting for you and links to that day. It is never sent, and never sorted when it comes back as new mail.
- Reply drafts to addresses with international domain names, such as `jörg@bücher.example`: the draft's headers carry the domain in its ASCII form (`xn--bcher-kva.example`), and an account's own address may have such a domain too. Sender lists match an international domain whether it is written in Unicode or in ASCII, and draft warnings also catch international host names and addresses, look-alikes of real domains included.
- Search for kept mail by sender, subject or the reason for its decision: a Search page in the web app, `GET /api/search`, `inboxkeeper search-messages` and the read-only MCP tool `search_messages`. Every word must match; case and accents are ignored. Message text is searched only where excerpts are kept.

## [0.1.0]

### Added

- Watches IMAP mailboxes over TLS with app passwords, several accounts at once, through IDLE with polling as a fallback. The first look at a mailbox covers the last day.
- Sorts each new email with any OpenAI-compatible model (Ollama, llama.cpp, a hosted API) into needs reply, FYI, newsletters, receipts, notifications or cold outreach, with a one-sentence reason. Each category can go to a folder of your choice; your rules in plain language are followed by the model.
- A fixed set of actions: move to one of your folders, flag, mark as read, add one of your labels. Suggest-only mode (the default) waits for your approval; automatic mode acts at once.
- Sender lists: always keep in the inbox, and never send to the model.
- Reply drafts for mail that needs a reply, saved to the Drafts folder as a threaded reply (In-Reply-To and References) after you approve or edit them, or at once in automatic mode. They are never sent.
- A writing style for drafts, written by you or learned once from a few sent emails (opt-in; the emails are not stored).
- Undo for every action, sorting a message again, and an audit log of every decision and action with its reason.
- A web app: the day's mail by category, message pages with the decision and draft, accounts, rules, settings and activity. Light and dark, works on a phone, no JavaScript.
- Sign-in for the owner with a password and an authenticator code, or a one-time link from `inboxkeeper login-link`.
- A JSON API described in `openapi.json`, generated from the same table of operations that the pages, the `inboxkeeper` CLI and the MCP server use. Every change can run as a dry run. The MCP server only reads unless started with `--allow-actions`.
- A daily cost cap for hosted models; a hosted model only gets mail from accounts that allow it.
- `inboxkeeper backup` and `inboxkeeper restore`, `inboxkeeper key`, a health endpoint, a Dockerfile and a compose example with an optional Ollama container.

### Security

- Email content is passed to the model as data in its own message; the model's answer must match a strict schema whose folders and labels come only from your settings, or it is refused and nothing happens. There is no send, forward or delete action, and draft recipients are set by code.
- No SMTP code or dependency. The mailbox code can't delete or expunge, and refuses to move on servers without IMAP MOVE. It never moves mail into a folder flagged Trash, Junk or All Mail or named like Trash or Junk, and only moves to folders that are still in your settings and that the server lists by exact name.
- Before acting on a stored decision, the folder's UIDVALIDITY, the email's Message-ID and a fingerprint of its sender, date, subject and size are checked; several emails with one Message-ID, or a mismatch, leave it for review. A renumbered folder or a copied Message-ID can't make an action land on another email.
- An email the model refuses (too long for it, say) is marked as not sorted and the others carry on; emails are cut to a token budget before they reach the model.
- Drafts with a link, bare host name or address found neither in the email nor in your own rules and writing style, or with a Reply-To on another domain than the sender, carry a warning and are never saved automatically.
- Links and attachments are never fetched or opened; email HTML is reduced to text in linear time and never rendered in the web app.
- Mailbox passwords and the sign-in code secret are encrypted with AES-256-GCM using a key from the environment, bound to their row, never logged or returned. Changing an account's server, port or username needs its password again, and the mailbox watcher reconnects when they change. Message text is not stored unless you ask for excerpts, and SQLite's secure delete is on.
- CSRF tokens on every form, `__Host-` cookies that are Secure, HttpOnly and SameSite=Lax, a Content-Security-Policy that allows no scripts, one-time sign-in codes, redirects only to normalised paths on this server, rate limits on sign-in (per address, so nobody can lock the owner out) and the API, and API tokens that are read-only unless made for writing.
- Backups and the copy kept before a restore are readable by their owner only.
