import type { ModelConfig } from "../config.ts";

// Any OpenAI-compatible chat completions endpoint: Ollama, llama.cpp's server, vLLM, LM Studio
// or a hosted API. Plain fetch, no SDK. The API key is only ever sent in the Authorization
// header to the configured URL, and never logged.

export interface ChatMessage {
    role: "system" | "user";
    content: string;
}

export interface Completion {
    text: string;
    tokensIn: number;
    tokensOut: number;
}

export interface JsonSchema {
    name: string;
    schema: Record<string, unknown>;
}

export interface Model {
    readonly configured: boolean;
    readonly hosted: boolean;
    /** Model name and host, for the status page. */
    readonly label: string;
    complete(
        messages: ChatMessage[],
        schema: JsonSchema | null,
        maxTokens: number,
    ): Promise<Completion>;
}

/** The model could not be reached, or refuses every call (key, URL, model name, overload): mail waits. */
export class ModelUnavailable extends Error {}

/** The model refused this one request (too long for it, say): that email fails, the rest go on. */
export class ModelRefused extends Error {}

/**
 * Answers that say nothing about the email itself: the server, the key, the model name or the
 * load is the problem, so every other email would fail the same way and should wait instead.
 */
const NOT_THE_EMAIL = new Set([401, 402, 403, 404, 405, 407, 408, 409, 423, 425, 429]);

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export class OpenAiCompatible implements Model {
    readonly configured: boolean;
    readonly hosted: boolean;
    readonly label: string;
    private readonly cfg: ModelConfig;
    private readonly fetch: FetchLike;
    /** Some servers only know `json_object`; learned from the first refusal. */
    private schemaSupported = true;

    constructor(cfg: ModelConfig, fetchFn: FetchLike = fetch) {
        this.cfg = cfg;
        this.fetch = fetchFn;
        this.configured = cfg.name !== "";
        this.hosted = cfg.hosted;
        this.label = cfg.name ? `${cfg.name} at ${new URL(cfg.url).host}` : "not set up";
    }

    /** Server error text without the API key, in case a server echoes it back. */
    private scrub(text: string): string {
        const key = this.cfg.apiKey;
        return (key && key.length >= 4 ? text.split(key).join("***") : text).slice(0, 200);
    }

    async complete(
        messages: ChatMessage[],
        schema: JsonSchema | null,
        maxTokens: number,
    ): Promise<Completion> {
        if (!this.configured) throw new ModelUnavailable("no model is set up (INBOXKEEPER_MODEL)");
        let res = await this.post(messages, schema, maxTokens);
        if (res.status === 400 && schema && this.schemaSupported) {
            const text = await res.text();
            if (/response_format|json_schema/i.test(text)) {
                this.schemaSupported = false;
                res = await this.post(messages, schema, maxTokens);
            } else {
                throw new ModelRefused(`the model answered 400: ${this.scrub(text)}`);
            }
        }
        if (!res.ok) {
            const text = this.scrub(await res.text().catch(() => ""));
            const message = `the model answered ${res.status}${text ? `: ${text}` : ""}`;
            if (res.status >= 500 || NOT_THE_EMAIL.has(res.status))
                throw new ModelUnavailable(message);
            throw new ModelRefused(message);
        }
        let data: {
            choices?: { message?: { content?: unknown } }[];
            usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        try {
            data = (await res.json()) as typeof data;
        } catch {
            throw new ModelUnavailable("the model's answer was not JSON");
        }
        const content = data.choices?.[0]?.message?.content;
        const text = typeof content === "string" ? content : "";
        const chars = messages.reduce((n, m) => n + m.content.length, 0);
        return {
            text,
            tokensIn: data.usage?.prompt_tokens ?? Math.ceil(chars / 3),
            tokensOut: data.usage?.completion_tokens ?? Math.ceil(text.length / 3),
        };
    }

    private async post(
        messages: ChatMessage[],
        schema: JsonSchema | null,
        maxTokens: number,
    ): Promise<Response> {
        const format = !schema
            ? undefined
            : this.schemaSupported
              ? { type: "json_schema", json_schema: { ...schema, strict: true } }
              : { type: "json_object" };
        try {
            return await this.fetch(`${this.cfg.url}/chat/completions`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    ...(this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {}),
                },
                body: JSON.stringify({
                    model: this.cfg.name,
                    messages,
                    temperature: 0,
                    max_tokens: maxTokens,
                    stream: false,
                    ...(format ? { response_format: format } : {}),
                }),
                redirect: "error",
                signal: AbortSignal.timeout(180_000),
            });
        } catch (err) {
            throw new ModelUnavailable(
                `the model at ${new URL(this.cfg.url).host} could not be reached: ${(err as Error).message}`,
            );
        }
    }
}
