import type { Env } from "./env";
import type { CanonicalItem, ResponseResource } from "./openresponses/types";
import { intVar } from "./util";

export interface StoredResponse {
  response: ResponseResource;
  /** Contexto completo (cadena previa + input nuevo) usado para generar esta respuesta. */
  context: CanonicalItem[];
}

const key = (id: string) => `resp:${id}`;

export async function saveResponse(env: Env, record: StoredResponse): Promise<void> {
  if (!env.RESPONSES) return;
  const ttl = intVar(env.RESPONSE_TTL_DAYS, 30) * 86_400;
  await env.RESPONSES.put(key(record.response.id), JSON.stringify(record), { expirationTtl: ttl });
}

export async function loadResponse(env: Env, id: string): Promise<StoredResponse | null> {
  if (!env.RESPONSES || !/^resp_[a-zA-Z0-9]+$/.test(id)) return null;
  return env.RESPONSES.get<StoredResponse>(key(id), "json");
}
