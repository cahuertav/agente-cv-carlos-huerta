import type { Env } from "../env";
import { UpstreamError, invalidRequest } from "../errors";
import { allowedToolNames } from "../openresponses/request";
import type { FunctionToolDef, TextFormat, ToolChoice, Turn } from "../openresponses/types";
import { bytesToBase64 } from "../util";

/** Eventos neutrales que el adaptador emite hacia la capa Open Responses. */
export type ModelEvent =
  | { type: "model"; model: string; fallback: boolean }
  | { type: "text"; delta: string }
  | { type: "function_call"; name: string; args: unknown; id?: string }
  | { type: "finish"; reason: FinishReason; usage: TokenUsage };

export type FinishReason = "stop" | "max_tokens" | "content_filter";

export interface TokenUsage {
  input: number;
  cached: number;
  output: number;
  reasoning: number;
}

export interface GenerateParams {
  system: string;
  turns: Turn[];
  tools: FunctionToolDef[];
  toolChoice: ToolChoice;
  maxOutputTokens: number;
  textFormat?: TextFormat;
}

const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
/** Firma de "pensamiento" para llamadas a función que no generó Gemini en esta sesión (historial externo). */
const DUMMY_THOUGHT_SIGNATURE = "skip_thought_signature_validator";
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const FIRST_BYTE_TIMEOUT_MS = 30_000;

type GeminiPart = Record<string, unknown>;
type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

/**
 * Genera una respuesta en streaming con respaldo automático:
 *  1. modelo principal (con el nivel de razonamiento configurado),
 *  2. mismo modelo sin thinkingConfig si Gemini rechaza esa opción (400),
 *  3. modelo de respaldo si el principal falla con un error recuperable (429/5xx/404/timeout).
 * El respaldo solo aplica si aún no se emitió ningún evento (no se mezclan respuestas).
 */
export async function* generate(params: GenerateParams, env: Env, fetchImpl: typeof fetch = fetch): AsyncGenerator<ModelEvent> {
  if (!env.GEMINI_API_KEY) throw new UpstreamError(500, "GEMINI_API_KEY no está configurada.");

  const contents = await toContents(params.turns, fetchImpl);
  if (contents.length === 0) throw invalidRequest("No hay mensajes para responder.", "input", "missing_required_parameter");

  const models = [env.GEMINI_MODEL, env.GEMINI_FALLBACK_MODEL].filter((m): m is string => !!m);
  const thinking = (env.GEMINI_THINKING_LEVEL ?? "").trim();
  let lastError: unknown;

  for (const [i, model] of models.entries()) {
    const variants = thinking ? [thinking, ""] : [""];
    for (const thinkingLevel of variants) {
      let started = false;
      try {
        const body = buildBody(params, contents, thinkingLevel);
        const res = await callGemini(env.GEMINI_API_BASE || API_BASE, model, body, env.GEMINI_API_KEY, fetchImpl);
        for await (const ev of parseStream(res.body!)) {
          if (!started) {
            started = true;
            yield { type: "model", model, fallback: i > 0 };
          }
          yield ev;
        }
        return;
      } catch (err) {
        if (started) throw err;
        lastError = err;
        if (err instanceof UpstreamError && err.status === 400 && thinkingLevel) continue; // reintenta sin thinking
        if (err instanceof UpstreamError && err.retryable) break; // siguiente modelo
        throw err;
      }
    }
  }
  throw lastError;
}

export function buildBody(params: GenerateParams, contents: GeminiContent[], thinkingLevel: string): Record<string, unknown> {
  const generationConfig: Record<string, unknown> = { maxOutputTokens: params.maxOutputTokens };
  if (thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel };
  if (params.textFormat?.type === "json_object") generationConfig.responseMimeType = "application/json";
  if (params.textFormat?.type === "json_schema") {
    generationConfig.responseMimeType = "application/json";
    if (params.textFormat.schema) generationConfig.responseJsonSchema = params.textFormat.schema;
  }

  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: params.system }] },
    contents,
    generationConfig,
  };

  // tool_choice como restricción dura: solo se declaran al modelo las funciones permitidas.
  const allowed = allowedToolNames(params.tools, params.toolChoice);
  const declared = params.tools.filter((t) => allowed.has(t.name));
  if (declared.length) {
    body.tools = [
      {
        functionDeclarations: declared.map((t) => ({
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          ...(t.parameters ? { parametersJsonSchema: t.parameters } : {}),
        })),
      },
    ];
    const required =
      params.toolChoice === "required" ||
      (typeof params.toolChoice === "object" && (params.toolChoice.type === "function" || params.toolChoice.mode === "required"));
    body.toolConfig = { functionCallingConfig: { mode: required ? "ANY" : "AUTO" } };
  }
  return body;
}

async function callGemini(base: string, model: string, body: unknown, apiKey: string, fetchImpl: typeof fetch): Promise<Response> {
  let res: Response;
  try {
    res = await fetchImpl(`${base}/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FIRST_BYTE_TIMEOUT_MS),
    });
  } catch (err) {
    throw new UpstreamError(0, `Fallo de red con Gemini: ${(err as Error).message}`);
  }
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => "");
    throw new UpstreamError(res.status, detail.slice(0, 500) || res.statusText);
  }
  return res;
}

/** Lee el SSE de Gemini y lo traduce a eventos neutrales. */
export async function* parseStream(body: ReadableStream<Uint8Array>): AsyncGenerator<ModelEvent> {
  let finish: FinishReason = "stop";
  let usage: TokenUsage = { input: 0, cached: 0, output: 0, reasoning: 0 };

  for await (const chunk of sseJson(body)) {
    if (chunk.error) throw new UpstreamError(Number(chunk.error.code) || 500, String(chunk.error.message ?? "error"));
    if (chunk.promptFeedback?.blockReason) finish = "content_filter";

    const cand = chunk.candidates?.[0];
    for (const part of cand?.content?.parts ?? []) {
      if (part.thought) continue; // no exponemos el razonamiento interno
      if (typeof part.text === "string" && part.text.length) yield { type: "text", delta: part.text };
      if (part.functionCall?.name) {
        yield { type: "function_call", name: part.functionCall.name, args: part.functionCall.args ?? {}, id: part.functionCall.id };
      }
    }
    if (cand?.finishReason) finish = mapFinish(cand.finishReason);
    if (chunk.usageMetadata) {
      const u = chunk.usageMetadata;
      usage = {
        input: u.promptTokenCount ?? 0,
        cached: u.cachedContentTokenCount ?? 0,
        output: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
        reasoning: u.thoughtsTokenCount ?? 0,
      };
    }
  }
  yield { type: "finish", reason: finish, usage };
}

function mapFinish(reason: string): FinishReason {
  if (reason === "MAX_TOKENS") return "max_tokens";
  if (["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"].includes(reason)) return "content_filter";
  return "stop";
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function* sseJson(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const flush = function* (block: string) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (data && data !== "[DONE]") yield JSON.parse(data);
  };
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let m: RegExpMatchArray | null;
    while ((m = buffer.match(/\r?\n\r?\n/))) {
      const idx = m.index!;
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + m[0].length);
      yield* flush(block);
    }
  }
  if (buffer.trim()) yield* flush(buffer);
}

/** Turnos neutrales -> `contents` de Gemini (roles user/model, partes fusionadas). */
export async function toContents(turns: Turn[], fetchImpl: typeof fetch): Promise<GeminiContent[]> {
  const contents: GeminiContent[] = [];
  const callNames = new Map<string, string>();
  const push = (role: "user" | "model", part: GeminiPart) => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(part);
    else contents.push({ role, parts: [part] });
  };

  for (const t of turns) {
    switch (t.kind) {
      case "message": {
        const role = t.role === "assistant" ? "model" : "user";
        for (const p of t.parts) {
          if (p.type === "text") {
            if (p.text) push(role, { text: p.text });
          } else if (role === "user") {
            push(role, await imagePart(p.url, fetchImpl));
          }
        }
        break;
      }
      case "function_call": {
        callNames.set(t.callId, t.name);
        let args: unknown = {};
        try {
          args = t.arguments ? JSON.parse(t.arguments) : {};
        } catch {
          args = { raw: t.arguments };
        }
        push("model", { functionCall: { name: t.name, args, id: t.callId }, thoughtSignature: DUMMY_THOUGHT_SIGNATURE });
        break;
      }
      case "function_call_output": {
        let response: unknown;
        try {
          response = JSON.parse(t.output);
        } catch {
          response = undefined;
        }
        if (typeof response !== "object" || response === null || Array.isArray(response)) response = { result: t.output };
        push("user", { functionResponse: { name: callNames.get(t.callId) ?? "function", id: t.callId, response } });
        break;
      }
      case "context":
        push("user", { text: `[Resumen de la conversación previa]\n${t.text}` });
        break;
    }
  }
  if (contents[0]?.role === "model") contents.unshift({ role: "user", parts: [{ text: "(continúa la conversación)" }] });
  return contents;
}

async function imagePart(url: string, fetchImpl: typeof fetch): Promise<GeminiPart> {
  const dataUrl = url.match(/^data:([^;,]+);base64,(.+)$/s);
  if (dataUrl) return { inlineData: { mimeType: dataUrl[1], data: dataUrl[2] } };
  // Si la imagen no se puede usar, se avisa al modelo en texto en lugar de fallar toda la petición.
  const unavailable = (why: string): GeminiPart => ({ text: `[El usuario compartió una imagen que no se pudo procesar (${why}): ${url.slice(0, 200)}]` });
  if (!/^https?:\/\//i.test(url)) return unavailable("URL no soportada");
  try {
    const res = await fetchImpl(url, {
      headers: { "user-agent": "agente-cv-carlos/1.0 (Cloudflare Worker; image fetch)", accept: "image/*" },
      signal: AbortSignal.timeout(10_000),
    });
    const mimeType = (res.headers.get("content-type") ?? "").split(";")[0].trim();
    if (!res.ok || !mimeType.startsWith("image/")) return unavailable(`HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > MAX_IMAGE_BYTES) return unavailable("excede 5 MB");
    return { inlineData: { mimeType, data: bytesToBase64(bytes) } };
  } catch {
    return unavailable("no se pudo descargar");
  }
}
