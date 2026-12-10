import { buildSystemPrompt, PROMPT_VERSION } from "../agent/prompt";
import { budgetExhaustedReply, consumeBudget, withQuotaFallback, type BudgetStatus } from "../budget";
import type { Env } from "../env";
import { invalidRequest, notFound, toApiError } from "../errors";
import { finishStatus, initialResponse, OutputBuilder, toUsage, type Emit } from "../openresponses/builder";
import { applyTruncation, itemsToTurns, outputToItems } from "../openresponses/context";
import { allowedToolNames, parseCreateRequest } from "../openresponses/request";
import type { CanonicalItem, ResponseResource } from "../openresponses/types";
import { generate, type FinishReason, type GenerateParams, type TokenUsage } from "../providers/gemini";
import { loadResponse, saveResponse } from "../store";
import { clone, intVar, newId, nowSeconds } from "../util";

export interface Deps {
  fetch: typeof fetch;
}

/** Carga el contexto de previous_response_id: input previo, luego output previo, luego input nuevo. */
export async function buildContext(env: Env, previousResponseId: string | null, input: CanonicalItem[]): Promise<CanonicalItem[]> {
  if (!previousResponseId) return input;
  const prev = await loadResponse(env, previousResponseId);
  if (!prev) {
    throw notFound(`No se encontró la respuesta previa '${previousResponseId}'.`, "previous_response_not_found", "previous_response_id");
  }
  return [...prev.context, ...outputToItems(prev.response.output), ...input];
}

export async function createResponse(body: unknown, env: Env, ctx: ExecutionContext, deps: Deps = { fetch }): Promise<Response> {
  const startedAt = Date.now();
  const req = parseCreateRequest(body);
  const context = await buildContext(env, req.previousResponseId, req.inputItems);
  const { turns, systemTexts } = itemsToTurns(context);
  if (turns.length === 0) throw invalidRequest("Falta un mensaje de usuario en `input`.", "input", "missing_required_parameter");

  // Se reserva el presupuesto solo para peticiones válidas que de verdad llamarían al modelo.
  const budget = await consumeBudget(env);

  const cap = intVar(env.MAX_OUTPUT_TOKENS, 1500);
  const params: GenerateParams = {
    system: buildSystemPrompt({
      today: new Date().toISOString().slice(0, 10),
      clientInstructions: [req.instructions ?? "", ...systemTexts],
    }),
    turns: applyTruncation(turns, req.truncation),
    tools: req.tools,
    toolChoice: req.toolChoice,
    maxOutputTokens: Math.min(req.maxOutputTokens ?? cap, cap),
    textFormat: req.textFormat,
  };

  const response = initialResponse(req, {
    id: newId("resp"),
    model: req.model || env.AGENT_MODEL_NAME || "carlos-cv-agent",
    createdAt: nowSeconds(),
  });
  const meta = { model: "", fallback: false };
  const allowed = allowedToolNames(req.tools, req.toolChoice);

  const runModel = async (emit: Emit) => {
    const builder = new OutputBuilder(emit, allowed);
    response.output = builder.items;
    let reason: FinishReason = "stop";
    let usage: TokenUsage = { input: 0, cached: 0, output: 0, reasoning: 0 };
    try {
      // Sin presupuesto no se llama a Gemini: se responde un mensaje amable con los mismos ítems y eventos.
      const events = budget.allowed ? withQuotaFallback(generate(params, env, deps.fetch)) : budgetExhaustedReply();
      for await (const ev of events) {
        if (ev.type === "model") Object.assign(meta, { model: ev.model, fallback: ev.fallback });
        else if (ev.type === "text") builder.textDelta(ev.delta);
        else if (ev.type === "function_call") builder.functionCall(ev.name, ev.args, ev.id);
        else if (ev.type === "finish") ({ reason, usage } = ev);
      }
    } catch (err) {
      builder.abort();
      throw err;
    }
    builder.finish(reason);
    Object.assign(response, finishStatus(reason), { usage: toUsage(usage), completed_at: nowSeconds() });
  };

  const persist = () => (req.store ? saveResponse(env, { response, context }) : Promise.resolve());
  const log = () => logResponse(response, { stream: req.stream, meta, startedAt, turns: params.turns.length, budget });

  if (!req.stream) {
    try {
      await runModel(() => {});
    } catch (err) {
      response.status = "failed";
      log();
      throw toApiError(err);
    }
    await persist().catch((e) => console.error("kv_save_failed", String(e)));
    log();
    return json(response, 200, { "x-request-id": response.id, "x-upstream-model": meta.model });
  }

  // Streaming SSE: `event` coincide con `type`; cada evento lleva sequence_number.
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  let seq = 0;
  const emit: Emit = (ev) => {
    const { type, ...rest } = ev;
    const payload = { type, sequence_number: seq++, ...rest };
    writer.write(encoder.encode(`event: ${ev.type}\ndata: ${JSON.stringify(payload)}\n\n`)).catch(() => {});
  };

  const task = (async () => {
    try {
      emit({ type: "response.created", response: clone(response) });
      emit({ type: "response.in_progress", response: clone(response) });
      await runModel(emit);
      // Se guarda antes del evento terminal para que el cliente pueda continuar de inmediato.
      await persist().catch((e) => console.error("kv_save_failed", String(e)));
      emit({ type: response.status === "incomplete" ? "response.incomplete" : "response.completed", response: clone(response) });
    } catch (err) {
      const apiErr = toApiError(err);
      Object.assign(response, {
        status: "failed",
        error: { code: apiErr.code ?? apiErr.type, message: apiErr.message },
        completed_at: nowSeconds(),
      } satisfies Partial<ResponseResource>);
      emit({ type: "response.failed", response: clone(response) });
    } finally {
      log();
      await writer.close().catch(() => {});
    }
  })();
  ctx.waitUntil(task);

  return new Response(readable, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
      "x-request-id": response.id,
    },
  });
}

export async function getResponse(id: string, env: Env): Promise<Response> {
  const stored = await loadResponse(env, id);
  if (!stored) throw notFound(`No se encontró la respuesta '${id}'.`);
  return json(stored.response);
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}

/** Log estructurado (sin contenido de la conversación) para Workers Observability. */
function logResponse(
  r: ResponseResource,
  info: { stream: boolean; meta: { model: string; fallback: boolean }; startedAt: number; turns: number; budget: BudgetStatus },
) {
  console.log(
    JSON.stringify({
      evt: "response",
      id: r.id,
      status: r.status,
      stream: info.stream,
      upstream_model: info.meta.model,
      fallback: info.meta.fallback,
      latency_ms: Date.now() - info.startedAt,
      turns: info.turns,
      continued: !!r.previous_response_id,
      input_tokens: r.usage?.input_tokens ?? 0,
      cached_tokens: r.usage?.input_tokens_details.cached_tokens ?? 0,
      output_tokens: r.usage?.output_tokens ?? 0,
      tool_calls: r.output.filter((o) => o.type === "function_call").length,
      error: r.error?.code ?? null,
      budget_blocked: !info.budget.allowed,
      budget_used: info.budget.used,
      budget_limit: info.budget.limit,
      prompt_version: PROMPT_VERSION,
    }),
  );
}
