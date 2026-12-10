import { KNOWLEDGE, PROMPT_VERSION } from "./agent/prompt";
import { agentCard } from "./agentCard";
import { budgetStatus } from "./budget";
import type { Env } from "./env";
import { ApiError, invalidRequest, notFound, toApiError } from "./errors";
import { compactResponse } from "./handlers/compact";
import { createResponse, getResponse, json } from "./handlers/responses";
import { safeEqual } from "./util";

// El runtime necesita la clase del Durable Object exportada desde el módulo principal.
export { UsageBudget } from "./budget";

const MAX_BODY_BYTES = 8 * 1024 * 1024;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "OPTIONS") return preflight(request);
    const res = await route(request, env, ctx).catch((err) => {
      const apiErr = toApiError(err);
      if (!(err instanceof ApiError)) console.error("unhandled_error", String(err));
      return json(apiErr.toJSON(), apiErr.status);
    });
    return withCors(res);
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const { method } = request;

  // Rutas públicas
  if (method === "GET" && path === "/") return json(info(env));
  if (method === "GET" && ["/.well-known/agent-card.json", "/.well-known/agent.json"].includes(path)) {
    return json(agentCard(url.origin, env), 200, { "cache-control": "public, max-age=300" });
  }
  if (method === "GET" && path === "/health") {
    return json({ status: "ok", model: env.GEMINI_MODEL, fallback_model: env.GEMINI_FALLBACK_MODEL ?? null, kv: !!env.RESPONSES, prompt_version: PROMPT_VERSION });
  }

  // Rutas protegidas
  authorize(request, env);
  await rateLimit(request, env);

  if (method === "POST" && ["/v1/responses", "/responses", "/"].includes(path)) {
    return createResponse(await readJson(request), env, ctx);
  }
  if (method === "POST" && ["/v1/responses/compact", "/responses/compact"].includes(path)) {
    return compactResponse(await readJson(request), env);
  }
  if (method === "GET" && ["/v1/usage", "/usage"].includes(path)) return json(await budgetStatus(env));
  const match = path.match(/^\/(?:v1\/)?responses\/(resp_[A-Za-z0-9]+)$/);
  if (method === "GET" && match) return getResponse(match[1], env);

  throw notFound(`Ruta no encontrada: ${method} ${path}`);
}

function authorize(request: Request, env: Env) {
  if (!env.AGENT_API_KEY) return; // sin key configurada el endpoint queda abierto (solo para desarrollo)
  const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  const token = bearer || request.headers.get("x-api-key") || request.headers.get("api-key") || "";
  if (!token || !safeEqual(token, env.AGENT_API_KEY.trim())) {
    throw new ApiError(401, "authentication_error", "API key inválida o ausente.", "invalid_api_key");
  }
}

async function rateLimit(request: Request, env: Env) {
  if (!env.RATE_LIMITER) return;
  const ip = request.headers.get("cf-connecting-ip") ?? "anon";
  const { success } = await env.RATE_LIMITER.limit({ key: ip });
  if (!success) throw new ApiError(429, "too_many_requests", "Demasiadas peticiones; espera un minuto.", "rate_limit_exceeded");
}

async function readJson(request: Request): Promise<unknown> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY_BYTES) throw new ApiError(413, "invalid_request_error", "El cuerpo excede 8 MB.", "payload_too_large");
  try {
    return await request.json();
  } catch {
    throw invalidRequest("El cuerpo no es JSON válido.", null, "invalid_json");
  }
}

function info(env: Env) {
  return {
    name: "Agente de CV — Carlos Alejandro Huerta Vergara",
    description: "Agente conversacional sobre la trayectoria profesional de Carlos, compatible con Open Responses.",
    spec: "https://www.openresponses.org/specification",
    endpoints: {
      create: "POST /v1/responses",
      retrieve: "GET /v1/responses/{id}",
      compact: "POST /v1/responses/compact",
      health: "GET /health",
      agent_card: "GET /.well-known/agent-card.json (tarjeta de agente A2A para descubrimiento)",
      usage: "GET /v1/usage (consumo del día contra el tope diario)",
    },
    auth: env.AGENT_API_KEY ? "Authorization: Bearer <API_KEY>" : "none",
    model: env.AGENT_MODEL_NAME ?? "carlos-cv-agent",
    knowledge_chars: KNOWLEDGE.length,
    prompt_version: PROMPT_VERSION,
    source: env.REPO_URL || null,
  };
}

// CORS abierto: el compliance tester de Open Responses corre en el navegador.
const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-expose-headers": "x-request-id, x-upstream-model",
  "access-control-max-age": "86400",
};

function preflight(request: Request): Response {
  const requested = request.headers.get("access-control-request-headers");
  return new Response(null, {
    status: 204,
    headers: { ...CORS_HEADERS, "access-control-allow-headers": requested || "authorization, content-type, x-api-key, api-key" },
  });
}

function withCors(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS_HEADERS)) out.headers.set(k, v);
  return out;
}
