import { KNOWLEDGE } from "./agent/prompt";
import type { Env } from "./env";
import { UpstreamError } from "./errors";
import type { ModelEvent } from "./providers/gemini";
import { intVar } from "./util";

/**
 * Tope diario de llamadas al modelo (protege la cuota/créditos de Gemini).
 *
 * El contador vive en un Durable Object: es un solo punto de verdad con consistencia fuerte, así que el tope se
 * respeta aunque lleguen muchas peticiones al mismo tiempo desde distintas regiones (KV es eventualmente consistente
 * y no serviría para esto). Cuando se alcanza el tope el agente NO llama a Gemini: responde un mensaje amable como
 * una respuesta normal de Open Responses, para que cualquier cliente lo muestre en el chat sin tratarlo como error.
 */

export const BUDGET_TIMEZONE = "America/Mexico_City";

export interface BudgetStatus {
  allowed: boolean;
  used: number;
  limit: number;
  day: string;
}

/** Día del tope (YYYY-MM-DD) en hora del centro de México: el contador se reinicia a la medianoche local. */
export function budgetDay(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: BUDGET_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

const dailyLimit = (env: Env) => intVar(env.DAILY_REQUEST_LIMIT, 0);

async function callCounter(env: Env, action: "consume" | "status"): Promise<BudgetStatus> {
  const stub = env.BUDGET!.get(env.BUDGET!.idFromName("global"));
  const res = await stub.fetch(`https://budget/${action}`, {
    method: "POST",
    body: JSON.stringify({ day: budgetDay(), limit: dailyLimit(env) }),
  });
  if (!res.ok) throw new Error(`budget HTTP ${res.status}`);
  return res.json<BudgetStatus>();
}

/**
 * Reserva una llamada al modelo dentro del tope del día.
 * Sin binding o sin límite configurado no hay tope. Si el contador falla se deja pasar (fail-open) y se registra:
 * la API key y el rate limit por IP siguen acotando el uso, y una falla de infraestructura no tumba al agente.
 */
export async function consumeBudget(env: Env): Promise<BudgetStatus> {
  const limit = dailyLimit(env);
  if (!env.BUDGET || !limit) return { allowed: true, used: 0, limit, day: budgetDay() };
  try {
    return await callCounter(env, "consume");
  } catch (err) {
    console.error("budget_check_failed", String(err));
    return { allowed: true, used: -1, limit, day: budgetDay() };
  }
}

/** Consumo del día sin reservar nada (para GET /v1/usage). */
export async function budgetStatus(env: Env): Promise<BudgetStatus & { remaining: number | null; timezone: string }> {
  const limit = dailyLimit(env);
  const status = env.BUDGET && limit ? await callCounter(env, "status") : { allowed: true, used: 0, limit, day: budgetDay() };
  return { ...status, remaining: limit ? Math.max(0, limit - status.used) : null, timezone: BUDGET_TIMEZONE };
}

const contact = (label: string) => KNOWLEDGE.match(new RegExp(`${label}:\\s*(\\S+)`, "i"))?.[1];

/** Por qué el agente responde sin el modelo. */
export type DegradedReason = "daily" | "quota" | "unavailable";

/**
 * Mensaje cuando no se puede usar el modelo: natural, útil y con una salida (contacto directo).
 * - "daily": se alcanzó el tope diario del agente (se sabe cuándo se reinicia).
 * - "quota": Gemini rechazó la petición por cuota o por el límite de gasto de Google (no se sabe cuándo vuelve).
 * - "unavailable": ambos modelos fallaron (caída, timeout, error de red): es temporal y ajeno al usuario.
 */
export function budgetMessage(reason: DegradedReason = "daily"): string {
  const email = contact("Correo");
  const linkedin = contact("LinkedIn");
  const ways = [email && `por correo (${email})`, linkedin && `en LinkedIn (${linkedin})`].filter(Boolean).join(" o ");
  const bodies: Record<DegradedReason, string[]> = {
    daily: [
      "¡Gracias por tu interés en el perfil de Carlos! Por hoy ya alcancé el número de conversaciones que tengo configurado para cuidar los recursos de este proyecto, así que en este momento no puedo darte una respuesta completa.",
      "El límite se reinicia a la medianoche (hora del centro de México): vuelve a escribirme mañana y con gusto te cuento sobre su experiencia, proyectos y habilidades.",
    ],
    quota: [
      "¡Gracias por tu interés en el perfil de Carlos! En este momento llegué al límite de uso que tengo configurado para cuidar los recursos de este proyecto, así que no puedo darte una respuesta completa.",
      "Vuelve a escribirme un poco más tarde y con gusto te cuento sobre su experiencia, proyectos y habilidades.",
    ],
    unavailable: [
      "¡Gracias por tu interés en el perfil de Carlos! En este momento no logro conectarme con el modelo de lenguaje que uso para responder; es una falla temporal del servicio, no de tu pregunta.",
      "Vuelve a intentarlo en unos minutos y con gusto te cuento sobre su experiencia, proyectos y habilidades.",
    ],
  };
  const body = bodies[reason];
  return [
    ...body,
    ways ? `Si te urge, puedes contactar a Carlos directamente ${ways}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Sustituye al modelo: mismos eventos, cero tokens, sin llamar a Gemini. El nombre `guard:<motivo>` queda en el log
 * (upstream_model) y en el header x-upstream-model, para distinguir en observabilidad cada tipo de degradación.
 */
export async function* budgetExhaustedReply(reason: DegradedReason = "daily"): AsyncGenerator<ModelEvent> {
  yield { type: "model", model: `guard:${reason}`, fallback: false };
  yield { type: "text", delta: budgetMessage(reason) };
  yield { type: "finish", reason: "stop", usage: { input: 0, cached: 0, output: 0, reasoning: 0 } };
}

/**
 * Degradación segura: si ambos modelos fallan antes de emitir nada, responde un mensaje amable en vez de un error.
 * - 429 (límite de gasto de Google, cuota agotada o saturación) → "quota".
 * - Caída, timeout, error de red o 5xx → "unavailable".
 * Un 400 (petición inválida) sí se reporta como error: es del cliente y reintentar no lo arregla. Con la respuesta
 * ya iniciada tampoco se sustituye nada: no se mezclan textos y el cliente recibe response.failed.
 */
export async function* withGracefulFallback(events: AsyncGenerator<ModelEvent>): AsyncGenerator<ModelEvent> {
  let started = false;
  try {
    for await (const ev of events) {
      started = true;
      yield ev;
    }
  } catch (err) {
    if (started || !(err instanceof UpstreamError) || !err.retryable) throw err;
    const reason: DegradedReason = err.status === 429 ? "quota" : "unavailable";
    console.error(reason === "quota" ? "gemini_quota_exhausted" : "gemini_unavailable", err.status, err.message.slice(0, 200));
    yield* budgetExhaustedReply(reason);
  }
}

/**
 * Durable Object con el contador diario. Las "input gates" de los Durable Objects garantizan que la lectura y la
 * escritura de una petición no se intercalen con otra, así que el incremento es atómico.
 */
export class UsageBudget {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const action = new URL(request.url).pathname.slice(1);
    const { day, limit } = await request.json<{ day: string; limit: number }>();
    const key = `count:${day}`;
    const used = (await this.state.storage.get<number>(key)) ?? 0;

    if (action === "status") return Response.json({ allowed: used < limit, used, limit, day });
    if (action !== "consume") return new Response("not found", { status: 404 });
    if (used >= limit) return Response.json({ allowed: false, used, limit, day });

    if (used === 0) {
      // Primer uso del día: borra contadores de días anteriores.
      const old = await this.state.storage.list<number>({ prefix: "count:" });
      const stale = [...old.keys()].filter((k) => k !== key);
      if (stale.length) await this.state.storage.delete(stale);
    }
    await this.state.storage.put(key, used + 1);
    return Response.json({ allowed: true, used: used + 1, limit, day });
  }
}
