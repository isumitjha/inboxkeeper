import { Api } from "./api.ts";
import { Auth } from "./auth.ts";
import type { Settings } from "./config.ts";
import { type Ctx, Locks } from "./core/context.ts";
import { SecretBox } from "./crypto.ts";
import { Db } from "./db.ts";
import { Limiter } from "./limits.ts";
import { imapConnector } from "./mail/imap.ts";
import type { Connector } from "./mail/mailbox.ts";
import { type Model, OpenAiCompatible } from "./model/client.ts";
import { CostMeter } from "./model/cost.ts";
import { Web } from "./web.ts";

export interface App {
    db: Db;
    ctx: Ctx;
    api: Api;
    web: Web;
}

export interface AppOptions {
    dbPath: string;
    baseUrl: string;
    settings: Settings;
    secretKey: Buffer | null;
    connect?: Connector;
    model?: Model;
    now?: () => number;
    log?: (m: string) => void;
}

export function openApp(o: AppOptions): App {
    const now = o.now ?? Date.now;
    const db = new Db(o.dbPath);
    const box = o.secretKey ? new SecretBox(o.secretKey) : null;
    if (box) {
        // A known value sealed with the key: a wrong key fails here, at start-up, not later.
        const check = db.meta("key_check");
        if (check === null) db.setMeta("key_check", box.seal("inboxkeeper", "key-check"));
        else {
            try {
                box.open(check, "key-check");
            } catch (err) {
                db.close();
                throw err;
            }
        }
    }
    const ctx: Ctx = {
        db,
        baseUrl: o.baseUrl,
        box,
        auth: new Auth(db, box, now),
        limiter: new Limiter(now),
        settings: o.settings,
        model: o.model ?? new OpenAiCompatible(o.settings.model),
        cost: new CostMeter(db, o.settings.model, now),
        connect: o.connect ?? imapConnector(),
        locks: new Locks(),
        now,
        log: o.log ?? (() => {}),
    };
    const api = new Api(ctx);
    const web = new Web({ api, baseUrl: o.baseUrl, log: ctx.log });
    return { db, ctx, api, web };
}
