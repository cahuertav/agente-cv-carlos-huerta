import { consumeBudget } from "../budget";
import type { Env } from "../env";
import { invalidRequest } from "../errors";
import { toUsage } from "../openresponses/builder";
import { encodeCompaction, itemsToTurns, transcript } from "../openresponses/context";
import { parseInput } from "../openresponses/request";
import { generate, type TokenUsage } from "../providers/gemini";
import { newId, nowSeconds } from "../util";
import { buildContext, json, type Deps } from "./responses";

const COMPACT_PROMPT = `Eres un compactador de conversaciones. Resume la conversación entre un usuario y el agente de CV de Carlos Alejandro Huerta Vergara.
Conserva: qué quiere saber el usuario, qué datos ya se le dieron, decisiones o pendientes y el idioma de la conversación.
Escribe un resumen breve en viñetas, sin inventar nada que no esté en la conversación.`;

/** POST /v1/responses/compact: reduce una conversación larga a un ítem `compaction` reutilizable como input. */
export async function compactResponse(body: unknown, env: Env, deps: Deps = { fetch }): Promise<Response> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw invalidRequest("El cuerpo debe ser un objeto JSON.");
  const b = body as Record<string, unknown>;
  if (typeof b.model !== "string" || !b.model) throw invalidRequest("`model` es requerido.", "model", "missing_required_parameter");

  const previous = typeof b.previous_response_id === "string" ? b.previous_response_id : null;
  const context = await buildContext(env, previous, parseInput(b.input));
  const { turns } = itemsToTurns(context);
  if (turns.length === 0) throw invalidRequest("No hay conversación que compactar.", "input", "missing_required_parameter");

  const text = transcript(turns);
  let summary = "";
  let usage: TokenUsage = { input: 0, cached: 0, output: 0, reasoning: 0 };
  // Sin presupuesto se usa directamente el respaldo determinista (sin llamar a Gemini).
  const budget = await consumeBudget(env);
  if (budget.allowed) try {
    const events = generate(
      {
        system: COMPACT_PROMPT,
        turns: [{ kind: "message", role: "user", parts: [{ type: "text", text }] }],
        tools: [],
        toolChoice: "none",
        maxOutputTokens: 800,
      },
      env,
      deps.fetch,
    );
    for await (const ev of events) {
      if (ev.type === "text") summary += ev.delta;
      if (ev.type === "finish") usage = ev.usage;
    }
  } catch (err) {
    console.error("compact_llm_failed", String(err));
  }
  // Respaldo determinista: si el modelo falla, se conserva el final de la transcripción.
  if (!summary.trim()) summary = text.slice(-8_000);

  return json({
    id: newId("resp"),
    object: "response.compaction",
    created_at: nowSeconds(),
    output: [{ type: "compaction", id: newId("cmp"), encrypted_content: encodeCompaction(summary.trim()) }],
    usage: toUsage(usage),
  });
}
