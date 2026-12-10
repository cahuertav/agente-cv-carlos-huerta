export interface Env {
  /** API key de Google AI Studio (secret). */
  GEMINI_API_KEY: string;
  /** API key que deben enviar los clientes (secret). Si no se define, el endpoint queda abierto. */
  AGENT_API_KEY?: string;

  /** Solo para pruebas locales: URL base alternativa de la API de Gemini. */
  GEMINI_API_BASE?: string;
  GEMINI_MODEL: string;
  GEMINI_FALLBACK_MODEL?: string;
  GEMINI_THINKING_LEVEL?: string;
  AGENT_MODEL_NAME?: string;
  MAX_OUTPUT_TOKENS?: string;
  RESPONSE_TTL_DAYS?: string;
  REPO_URL?: string;

  /** Respuestas guardadas para previous_response_id. Opcional: sin KV el agente funciona sin estado. */
  RESPONSES?: KVNamespace;
  /** Tope diario de llamadas al modelo (protege los créditos de Gemini). Sin valor o "0": sin tope. */
  DAILY_REQUEST_LIMIT?: string;
  /** Durable Object con el contador del tope diario (ver src/budget.ts). Opcional. */
  BUDGET?: DurableObjectNamespace;
  /** Rate limiting por IP. Opcional. */
  RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}
