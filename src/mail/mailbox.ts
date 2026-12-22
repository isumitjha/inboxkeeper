// Everything inboxkeeper can do to a mailbox is in this interface. There is no way to delete or
// expunge a message, delete a folder, or send mail: those methods do not exist.

export interface RawMessage {
    uid: number;
    flags: string[];
    /** When the server received it, in milliseconds. */
    internalDate: number;
    size: number;
    /** The start of the message, at most the `maxBytes` that were asked for. */
    source: Buffer;
}

export interface FolderInfo {
    path: string;
    /** "\\Drafts", "\\Sent", "\\Inbox" and so on, when the server says (one folder per kind). */
    specialUse: string | null;
    /** Every flag the server listed for the folder, such as "\\Trash" on each Trash-like folder. */
    flags: string[];
}

export interface MailSession {
    folders(): Promise<FolderInfo[]>;
    /** The folder's UIDVALIDITY, without selecting it: a change means its UIDs were renumbered. */
    uidValidity(folder: string): Promise<string>;
    /** Selects a folder and returns what identifies its messages. */
    open(folder: string): Promise<{ uidValidity: string; uidNext: number }>;
    /** Messages after `afterUid`, or received since `since` (the newest `limit`), oldest first. */
    list(
        folder: string,
        q: { afterUid?: number; since?: Date; limit: number; maxBytes: number },
    ): Promise<RawMessage[]>;
    fetch(folder: string, uid: number, maxBytes: number): Promise<RawMessage | null>;
    flags(folder: string, uid: number): Promise<string[] | null>;
    addFlags(folder: string, uid: number, flags: string[]): Promise<void>;
    removeFlags(folder: string, uid: number, flags: string[]): Promise<void>;
    /** Moves one message with IMAP MOVE; the UID it has in `target`, if the server says. */
    move(folder: string, uid: number, target: string): Promise<number | null>;
    /** Adds a message to a folder (IMAP APPEND); its UID there, if the server says. */
    append(folder: string, raw: Buffer, flags: string[]): Promise<number | null>;
    /** Every UID in `folder` whose Message-ID is `messageId`: senders reuse them, so there may be several. */
    findByMessageId(folder: string, messageId: string): Promise<number[]>;
    /** Resolves when new mail arrives in the selected folder, after `ms`, or on `signal`. */
    waitForChange(ms: number, signal?: AbortSignal): Promise<void>;
    close(): Promise<void>;
}

export interface AccountConn {
    host: string;
    port: number;
    username: string;
    password: string;
}

export type Connector = (account: AccountConn) => Promise<MailSession>;

/** A mailbox problem the owner can act on; its message never contains the password. */
export class MailError extends Error {}
