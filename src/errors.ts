/** Error de API con el formato de Open Responses: {"error": {message, type, param, code}}. */
export class ApiError extends Error {
  constructor(
    public status: number,
    public type: string,
    message: string,
    public code: string | null = null,
    public param: string | null = null,
  ) {
    super(message);
  }

  toJSON() {
    return { error: { message: this.message, type: this.type, param: this.param, code: this.code } };
  }
}

export const invalidRequest = (message: string, param: string | null = null, code: string | null = "invalid_request") =>
  new ApiError(400, "invalid_request_error", message, code, param);

export const notFound = (message: string, code: string | null = "not_found", param: string | null = null) =>
  new ApiError(404, "not_found", message, code, param);

/** Error del proveedor del modelo (Gemini). */
export class UpstreamError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }

  /** ¿Conviene intentar con el modelo de respaldo? */
  get retryable(): boolean {
    return this.status === 0 || this.status === 404 || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof UpstreamError) {
    if (err.status === 429) {
      return new ApiError(429, "too_many_requests", "El proveedor del modelo está saturado; intenta de nuevo en unos segundos.", "rate_limit_exceeded");
    }
    if (err.status === 400) {
      return new ApiError(400, "invalid_request_error", `El modelo rechazó la petición: ${err.message}`, "model_rejected_request");
    }
    return new ApiError(500, "model_error", "El modelo no está disponible en este momento.", "model_unavailable");
  }
  return new ApiError(500, "server_error", "Error interno del servidor.", "server_error");
}
