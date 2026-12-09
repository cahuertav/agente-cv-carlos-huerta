import { invalidRequest } from "../errors";
import type {
  CanonicalItem,
  CanonicalPart,
  FunctionToolDef,
  FunctionToolEcho,
  MessageRole,
  TextFormat,
  ToolChoice,
} from "./types";

/** Petición ya validada y normalizada. */
export interface ParsedRequest {
  model: string | null;
  stream: boolean;
  store: boolean;
  instructions: string | null;
  inputItems: CanonicalItem[];
  previousResponseId: string | null;
  tools: FunctionToolDef[];
  toolsEcho: FunctionToolEcho[];
  toolChoice: ToolChoice;
  maxOutputTokens: number | null;
  truncation: "auto" | "disabled";
  parallelToolCalls: boolean;
  textFormat: TextFormat;
  temperature: number | null;
  topP: number | null;
  metadata: Record<string, string>;
  promptCacheKey: string | null;
  safetyIdentifier: string | null;
}

/** Tamaño máximo de un mensaje de usuario (protección de costo y abuso). */
export const MAX_MESSAGE_CHARS = 20_000;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

export function parseCreateRequest(body: unknown): ParsedRequest {
  if (!isObj(body)) throw invalidRequest("El cuerpo debe ser un objeto JSON.");

  const model = body.model === undefined || body.model === null ? null : str(body.model);
  if (body.model !== undefined && body.model !== null && model === null) {
    throw invalidRequest("`model` debe ser un string.", "model");
  }

  const inputItems = parseInput(body.input);
  const instructions = body.instructions == null ? null : str(body.instructions);
  if (body.instructions != null && instructions === null) throw invalidRequest("`instructions` debe ser un string.", "instructions");

  const previousResponseId = body.previous_response_id == null ? null : str(body.previous_response_id);
  if (inputItems.length === 0 && !previousResponseId && !instructions) {
    throw invalidRequest("Falta `input`.", "input", "missing_required_parameter");
  }

  const { tools, toolsEcho } = parseTools(body.tools);
  const toolChoice = parseToolChoice(body.tool_choice);

  let maxOutputTokens: number | null = null;
  if (body.max_output_tokens != null) {
    if (typeof body.max_output_tokens !== "number" || body.max_output_tokens < 1) {
      throw invalidRequest("`max_output_tokens` debe ser un entero positivo.", "max_output_tokens");
    }
    maxOutputTokens = Math.floor(body.max_output_tokens);
  }

  const truncation = body.truncation === "disabled" ? "disabled" : "auto";

  const metadata: Record<string, string> = {};
  if (isObj(body.metadata)) {
    for (const [k, v] of Object.entries(body.metadata)) if (typeof v === "string") metadata[k] = v;
  }

  return {
    model,
    stream: body.stream === true,
    store: body.store !== false,
    instructions,
    inputItems,
    previousResponseId,
    tools,
    toolsEcho,
    toolChoice,
    maxOutputTokens,
    truncation,
    parallelToolCalls: body.parallel_tool_calls !== false,
    textFormat: parseTextFormat(body.text),
    temperature: typeof body.temperature === "number" ? body.temperature : null,
    topP: typeof body.top_p === "number" ? body.top_p : null,
    metadata,
    promptCacheKey: str(body.prompt_cache_key),
    safetyIdentifier: str(body.safety_identifier),
  };
}

/** `input` puede ser un string o una lista de ítems (mensajes, llamadas a funciones, etc.). */
export function parseInput(input: unknown): CanonicalItem[] {
  if (input == null) return [];
  if (typeof input === "string") {
    return input.length ? [{ type: "message", role: "user", content: [{ type: "input_text", text: input }] }] : [];
  }
  if (!Array.isArray(input)) throw invalidRequest("`input` debe ser un string o un arreglo de ítems.", "input");

  const items: CanonicalItem[] = [];
  input.forEach((raw, i) => {
    const item = parseItem(raw, `input[${i}]`);
    if (item) items.push(item);
  });
  return items;
}

const ROLES: MessageRole[] = ["user", "assistant", "system", "developer"];

function parseItem(raw: unknown, path: string): CanonicalItem | null {
  if (!isObj(raw)) throw invalidRequest(`${path} debe ser un objeto.`, path);
  const type = raw.type ?? (raw.role ? "message" : undefined);

  switch (type) {
    case "message": {
      const role = raw.role as MessageRole;
      if (!ROLES.includes(role)) throw invalidRequest(`${path}.role inválido.`, `${path}.role`);
      const content = parseContent(raw.content, role, `${path}.content`);
      return { type: "message", role, content };
    }
    case "function_call": {
      const callId = str(raw.call_id) ?? str(raw.id);
      const name = str(raw.name);
      if (!callId || !name) throw invalidRequest(`${path} requiere call_id y name.`, path);
      const args = typeof raw.arguments === "string" ? raw.arguments : JSON.stringify(raw.arguments ?? {});
      return { type: "function_call", call_id: callId, name, arguments: args };
    }
    case "function_call_output": {
      const callId = str(raw.call_id);
      if (!callId) throw invalidRequest(`${path}.call_id es requerido.`, `${path}.call_id`);
      const output = typeof raw.output === "string" ? raw.output : JSON.stringify(raw.output ?? "");
      return { type: "function_call_output", call_id: callId, output };
    }
    case "compaction":
    case "compaction_summary": {
      const enc = str(raw.encrypted_content);
      return enc ? { type: "compaction", encrypted_content: enc } : null;
    }
    // Ítems que no aportan contexto útil a este agente (razonamiento cifrado, referencias, etc.).
    default:
      return null;
  }
}

function parseContent(content: unknown, role: MessageRole, path: string): CanonicalPart[] {
  const textType = role === "assistant" ? "output_text" : "input_text";
  if (typeof content === "string") {
    checkLength(content, role, path);
    return [{ type: textType, text: content }];
  }
  if (!Array.isArray(content)) throw invalidRequest(`${path} debe ser un string o un arreglo.`, path);

  const parts: CanonicalPart[] = [];
  content.forEach((p, i) => {
    if (!isObj(p)) throw invalidRequest(`${path}[${i}] debe ser un objeto.`, `${path}[${i}]`);
    switch (p.type) {
      case "input_text":
      case "output_text":
      case "text":
      case "refusal": {
        const text = str(p.text) ?? str(p.refusal) ?? "";
        checkLength(text, role, path);
        parts.push({ type: textType, text });
        break;
      }
      case "input_image": {
        const url = str(p.image_url) ?? (isObj(p.image_url) ? str(p.image_url.url) : null);
        if (url) parts.push({ type: "input_image", image_url: url });
        break;
      }
      default:
        // input_file, audio, etc.: no soportados por este agente; se ignoran.
        break;
    }
  });
  return parts;
}

function checkLength(text: string, role: MessageRole, path: string) {
  if (role === "user" && text.length > MAX_MESSAGE_CHARS) {
    throw invalidRequest(`El mensaje excede ${MAX_MESSAGE_CHARS} caracteres.`, path, "message_too_long");
  }
}

function parseTools(raw: unknown): { tools: FunctionToolDef[]; toolsEcho: FunctionToolEcho[] } {
  if (raw == null) return { tools: [], toolsEcho: [] };
  if (!Array.isArray(raw)) throw invalidRequest("`tools` debe ser un arreglo.", "tools");
  const tools: FunctionToolDef[] = [];
  const toolsEcho: FunctionToolEcho[] = [];
  raw.forEach((t, i) => {
    if (!isObj(t)) throw invalidRequest(`tools[${i}] debe ser un objeto.`, `tools[${i}]`);
    // Solo herramientas de tipo función (las define y ejecuta el cliente).
    if (t.type !== "function") return;
    const fn = isObj(t.function) ? t.function : t; // tolera el formato de Chat Completions
    const name = str(fn.name);
    if (!name) throw invalidRequest(`tools[${i}].name es requerido.`, `tools[${i}].name`);
    const parameters = isObj(fn.parameters) ? fn.parameters : null;
    const description = str(fn.description);
    tools.push({ name, description, parameters });
    toolsEcho.push({ type: "function", name, description, parameters, strict: typeof t.strict === "boolean" ? t.strict : null });
  });
  return { tools, toolsEcho };
}

function parseToolChoice(raw: unknown): ToolChoice {
  if (raw == null) return "auto";
  if (raw === "auto" || raw === "none" || raw === "required") return raw;
  if (isObj(raw) && raw.type === "function" && typeof raw.name === "string") return { type: "function", name: raw.name };
  if (isObj(raw) && raw.type === "allowed_tools" && Array.isArray(raw.tools)) {
    const tools = raw.tools
      .filter((t): t is Record<string, unknown> => isObj(t) && typeof t.name === "string")
      .map((t) => ({ type: "function" as const, name: t.name as string }));
    return { type: "allowed_tools", tools, mode: raw.mode === "required" ? "required" : "auto" };
  }
  throw invalidRequest("`tool_choice` inválido.", "tool_choice");
}

function parseTextFormat(raw: unknown): TextFormat {
  if (!isObj(raw) || !isObj(raw.format)) return { type: "text" };
  const f = raw.format;
  if (f.type === "json_object") return { type: "json_object" };
  if (f.type === "json_schema") {
    return {
      type: "json_schema",
      name: str(f.name) ?? "response",
      description: str(f.description),
      schema: f.schema ?? null,
      strict: f.strict === true,
    };
  }
  return { type: "text" };
}

/** Nombres de función permitidos según tool_choice (restricción dura de la spec). */
export function allowedToolNames(tools: FunctionToolDef[], choice: ToolChoice): Set<string> {
  if (choice === "none") return new Set();
  if (typeof choice === "object" && choice.type === "function") return new Set([choice.name]);
  if (typeof choice === "object" && choice.type === "allowed_tools") return new Set(choice.tools.map((t) => t.name));
  return new Set(tools.map((t) => t.name));
}
