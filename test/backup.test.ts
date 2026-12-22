import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BackupError, backup, inspect, restore, takeLease } from "../src/backup.ts";
import { Db } from "../src/db.ts";
import { mail, world } from "./helpers.ts";

describe("backups", () => {
    it("copies a running database to a file only its owner can read, and restores it", async () => {
        const dir = mkdtempSync(join(tmpdir(), "inboxkeeper-"));
        const dbPath = join(dir, "inboxkeeper.db");
        const w = world({ dbPath });
        const id = await w.account();
        w.deliver(mail({ subject: "Kept" }));
        await w.sync(id);
        const file = join(dir, "backup.db");
        expect(backup(w.app.db, file).bytes).toBeGreaterThan(0);
        expect(statSync(file).mode & 0o777).toBe(0o600);
        expect(() => backup(w.app.db, file)).toThrow(BackupError);
        expect(inspect(file)).toMatchObject({ accounts: 1, messages: 1 });

        expect(takeLease(w.app.db, "server-1", Date.now())).toBe(true);
        expect(() => restore(dbPath, file, Date.now(), (p) => new Db(p))).toThrow(/stop it first/);
        w.app.db.close();
        const lease = new Db(dbPath);
        lease.run("DELETE FROM lease");
        lease.run("DELETE FROM accounts");
        lease.close();
        const r = restore(dbPath, file, Date.now(), (p) => new Db(p));
        expect(r.saved && existsSync(r.saved)).toBe(true);
        const back = new Db(dbPath);
        expect(back.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages")?.n).toBe(1);
        back.close();
    });

    it("refuses files that are not a inboxkeeper database", () => {
        const dir = mkdtempSync(join(tmpdir(), "inboxkeeper-"));
        const junk = join(dir, "junk.db");
        writeFileSync(junk, "not sqlite");
        expect(() => inspect(junk)).toThrow(BackupError);
        expect(() => inspect(join(dir, "missing.db"))).toThrow(/does not exist/);
    });
});
