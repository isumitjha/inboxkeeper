import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export class KeyError extends Error {}

/**
 * The key that encrypts mailbox passwords and the sign-in code secret: 32 bytes, given as 64 hex
 * characters or as base64. It comes from the environment and is never written to the database.
 */
export function parseKey(text: string): Buffer {
    const t = text.trim();
    const key = /^[0-9a-f]{64}$/i.test(t) ? Buffer.from(t, "hex") : Buffer.from(t, "base64");
    if (key.length !== 32) {
        throw new KeyError(
            "the secret key must be 32 bytes, as 64 hex characters or base64; make one with: inboxkeeper key",
        );
    }
    return key;
}

export const newKey = (): string => randomBytes(32).toString("base64");

/**
 * AES-256-GCM. Each value is bound to what it is for (`purpose`, such as "account:3"), so a
 * ciphertext copied to another row of the database fails to decrypt instead of being used there.
 */
export class SecretBox {
    private readonly key: Buffer;

    constructor(key: Buffer) {
        if (key.length !== 32) throw new KeyError("the secret key must be 32 bytes");
        this.key = key;
    }

    seal(plain: string, purpose: string): string {
        const iv = randomBytes(12);
        const c = createCipheriv("aes-256-gcm", this.key, iv);
        c.setAAD(Buffer.from(purpose));
        const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
        const parts = [iv, c.getAuthTag(), body].map((p) => p.toString("base64url"));
        return `v1.${parts.join(".")}`;
    }

    open(sealed: string, purpose: string): string {
        const [v, iv, tag, body] = sealed.split(".");
        if (v !== "v1" || iv === undefined || tag === undefined || body === undefined) {
            throw new KeyError("not a sealed value");
        }
        try {
            const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64url"));
            d.setAAD(Buffer.from(purpose));
            d.setAuthTag(Buffer.from(tag, "base64url"));
            return Buffer.concat([d.update(Buffer.from(body, "base64url")), d.final()]).toString(
                "utf8",
            );
        } catch {
            throw new KeyError(
                "a stored secret could not be decrypted: wrong INBOXKEEPER_SECRET_KEY, or the database was changed",
            );
        }
    }
}
