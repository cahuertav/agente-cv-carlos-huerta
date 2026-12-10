import { vi } from "vitest";
import type { Env } from "../src/env";

/** Respuesta SSE simulada de Gemini (streamGenerateContent?alt=sse). */
export function geminiSSE(chunks: unknown[], status = 200): Response {
  if (status !== 200) return new Response(JSON.stringify({ error: { code: status, message: "boom" } }), { status });
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

export const textChunks = (parts: string[], finishReason = "STOP") => [
  ...parts.map((text) => ({ candidates: [{ content: { role: "model", parts: [{ text }] } }] })),
  {
    candidates: [{ content: { role: "model", parts: [] }, finishReason }],
    usageMetadata: { promptTokenCount: 4200, cachedContentTokenCount: 4000, candidatesTokenCount: 30, thoughtsTokenCount: 10, totalTokenCount: 4240 },
  },
];

export class MemoryKV {
  store = new Map<string, string>();
  async put(key: string, value: string) {
    this.store.set(key, value);
  }
  async get(key: string, type?: string) {
    const v = this.store.get(key);
    if (v === undefined) return null;
    return type === "json" ? JSON.parse(v) : v;
  }
}

export function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    GEMINI_API_KEY: "test-gemini-key",
    GEMINI_MODEL: "gemini-3.5-flash",
    GEMINI_FALLBACK_MODEL: "gemini-3.1-flash-lite",
    GEMINI_THINKING_LEVEL: "low",
    AGENT_MODEL_NAME: "carlos-cv-agent",
    MAX_OUTPUT_TOKENS: "1500",
    RESPONSES: new MemoryKV() as unknown as KVNamespace,
    ...overrides,
  };
}

export function makeCtx() {
  const tasks: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil: (p: Promise<unknown>) => tasks.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext,
    settle: () => Promise.all(tasks),
  };
}

/** Instala un fetch simulado que devuelve las respuestas en orden y registra las llamadas. */
export function mockFetch(...responses: Response[]) {
  const calls: Array<{ url: string; body: any }> = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    const next = responses.shift();
    if (!next) throw new Error("fetch inesperado");
    return next;
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

export function parseSSE(text: string) {
  return text
    .split("\n\n")
    .filter((b) => b.trim())
    .map((block) => {
      const event = block.match(/^event: (.+)$/m)?.[1];
      const data = JSON.parse(block.match(/^data: (.+)$/m)![1]);
      return { event, data };
    });
}

/** Campos requeridos del esquema ResponseResource de Open Responses. */
export const RESPONSE_FIELDS = [
  "id", "object", "created_at", "completed_at", "status", "incomplete_details", "model", "previous_response_id",
  "instructions", "output", "error", "tools", "tool_choice", "truncation", "parallel_tool_calls", "text", "top_p",
  "presence_penalty", "frequency_penalty", "top_logprobs", "temperature", "reasoning", "usage", "max_output_tokens",
  "max_tool_calls", "store", "background", "service_tier", "metadata", "safety_identifier", "prompt_cache_key",
];

/** Almacenamiento en memoria con la API que usa el Durable Object del tope diario. */
export class MemoryStorage {
  map = new Map<string, unknown>();
  async get<T>(key: string) {
    return this.map.get(key) as T | undefined;
  }
  async put(key: string, value: unknown) {
    this.map.set(key, value);
  }
  async list<T>({ prefix = "" }: { prefix?: string } = {}) {
    return new Map([...this.map].filter(([k]) => k.startsWith(prefix))) as Map<string, T>;
  }
  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.map.delete(k);
  }
}

/** Namespace de Durable Object simulado: todas las llamadas llegan a una sola instancia de UsageBudget. */
export function makeBudget(Budget: new (state: DurableObjectState) => { fetch(r: Request): Promise<Response> }) {
  const storage = new MemoryStorage();
  const instance = new Budget({ storage } as unknown as DurableObjectState);
  const ns = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: (url: string, init?: RequestInit) => instance.fetch(new Request(url, init)) }),
  } as unknown as DurableObjectNamespace;
  return { ns, storage, instance };
}
