// Subconjunto de la especificación Open Responses que implementa este servidor.
// Referencia: https://www.openresponses.org/specification

export type ItemStatus = "in_progress" | "completed" | "incomplete";
export type ResponseStatus = "queued" | "in_progress" | "completed" | "failed" | "incomplete";
export type MessageRole = "user" | "assistant" | "system" | "developer";

export interface OutputTextContent {
  type: "output_text";
  text: string;
  annotations: unknown[];
}

export interface MessageOutputItem {
  type: "message";
  id: string;
  status: ItemStatus;
  role: "assistant";
  content: OutputTextContent[];
  phase?: "commentary" | "final_answer";
}

export interface FunctionCallItem {
  type: "function_call";
  id: string;
  call_id: string;
  name: string;
  arguments: string;
  status: ItemStatus;
}

export type OutputItem = MessageOutputItem | FunctionCallItem;

export interface Usage {
  input_tokens: number;
  input_tokens_details: { cached_tokens: number };
  output_tokens: number;
  output_tokens_details: { reasoning_tokens: number };
  total_tokens: number;
}

export interface FunctionToolEcho {
  type: "function";
  name: string;
  description: string | null;
  parameters: Record<string, unknown> | null;
  strict: boolean | null;
}

export type ToolChoice =
  | "auto"
  | "none"
  | "required"
  | { type: "function"; name: string }
  | { type: "allowed_tools"; tools: Array<{ type: "function"; name: string }>; mode?: "auto" | "required" };

export type TextFormat =
  | { type: "text" }
  | { type: "json_object" }
  | { type: "json_schema"; name: string; description: string | null; schema: unknown; strict: boolean };

export interface ResponseResource {
  id: string;
  object: "response";
  created_at: number;
  completed_at: number | null;
  status: ResponseStatus;
  incomplete_details: { reason: string } | null;
  model: string;
  previous_response_id: string | null;
  instructions: string | null;
  output: OutputItem[];
  error: { code: string; message: string } | null;
  tools: FunctionToolEcho[];
  tool_choice: ToolChoice;
  truncation: "auto" | "disabled";
  parallel_tool_calls: boolean;
  text: { format: TextFormat };
  top_p: number;
  presence_penalty: number;
  frequency_penalty: number;
  top_logprobs: number;
  temperature: number;
  reasoning: { effort: string | null; summary: string | null } | null;
  usage: Usage | null;
  max_output_tokens: number | null;
  max_tool_calls: number | null;
  store: boolean;
  background: boolean;
  service_tier: string;
  metadata: Record<string, string>;
  safety_identifier: string | null;
  prompt_cache_key: string | null;
}

/**
 * Ítems canónicos de conversación. Es el formato en que se guarda el contexto en KV
 * y es un subconjunto válido de los ítems de entrada de Open Responses.
 */
export type CanonicalPart =
  | { type: "input_text"; text: string }
  | { type: "output_text"; text: string }
  | { type: "input_image"; image_url: string };

export type CanonicalItem =
  | { type: "message"; role: MessageRole; content: CanonicalPart[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string }
  | { type: "compaction"; encrypted_content: string };

/** Representación neutral (independiente del proveedor) que recibe el adaptador del modelo. */
export type Part = { type: "text"; text: string } | { type: "image"; url: string };

export type Turn =
  | { kind: "message"; role: "user" | "assistant"; parts: Part[] }
  | { kind: "function_call"; callId: string; name: string; arguments: string }
  | { kind: "function_call_output"; callId: string; output: string }
  | { kind: "context"; text: string };

export interface FunctionToolDef {
  name: string;
  description?: string | null;
  parameters?: Record<string, unknown> | null;
}
