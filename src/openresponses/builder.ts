import type { FinishReason, TokenUsage } from "../providers/gemini";
import { clone, newId } from "../util";
import type { ParsedRequest } from "./request";
import type { FunctionCallItem, MessageOutputItem, OutputItem, OutputTextContent, ResponseResource, Usage } from "./types";

export type StreamEvent = { type: string } & Record<string, unknown>;
export type Emit = (event: StreamEvent) => void;

/** Objeto `response` inicial con los 31 campos que exige el esquema ResponseResource. */
export function initialResponse(req: ParsedRequest, opts: { id: string; model: string; createdAt: number }): ResponseResource {
  return {
    id: opts.id,
    object: "response",
    created_at: opts.createdAt,
    completed_at: null,
    status: "in_progress",
    incomplete_details: null,
    model: opts.model,
    previous_response_id: req.previousResponseId,
    instructions: req.instructions,
    output: [],
    error: null,
    tools: req.toolsEcho,
    tool_choice: req.toolChoice,
    truncation: req.truncation,
    parallel_tool_calls: req.parallelToolCalls,
    text: { format: req.textFormat },
    top_p: req.topP ?? 1,
    presence_penalty: 0,
    frequency_penalty: 0,
    top_logprobs: 0,
    temperature: req.temperature ?? 1,
    reasoning: null,
    usage: null,
    max_output_tokens: req.maxOutputTokens,
    max_tool_calls: null,
    store: req.store,
    background: false,
    service_tier: "default",
    metadata: req.metadata,
    safety_identifier: req.safetyIdentifier,
    prompt_cache_key: req.promptCacheKey,
  };
}

export function toUsage(u: TokenUsage): Usage {
  return {
    input_tokens: u.input,
    input_tokens_details: { cached_tokens: u.cached },
    output_tokens: u.output,
    output_tokens_details: { reasoning_tokens: u.reasoning },
    total_tokens: u.input + u.output,
  };
}

/**
 * Construye los ítems de salida a partir de los eventos del modelo y emite, en el orden
 * que exige la spec, los eventos de streaming correspondientes. El mismo código sirve para
 * respuestas JSON (emit = no-op) y SSE, así ambos modos no pueden divergir.
 */
export class OutputBuilder {
  readonly items: OutputItem[] = [];
  private message: MessageOutputItem | null = null;
  private text = "";

  constructor(
    private readonly emit: Emit,
    private readonly allowedTools: Set<string>,
  ) {}

  get hasOutput(): boolean {
    return this.items.length > 0;
  }

  private get index(): number {
    return this.items.length - 1;
  }

  textDelta(delta: string) {
    if (!this.message) {
      this.message = { type: "message", id: newId("msg"), status: "in_progress", role: "assistant", content: [], phase: "final_answer" };
      this.text = "";
      this.items.push(this.message);
      this.emit({ type: "response.output_item.added", output_index: this.index, item: clone(this.message) });
      this.emit({
        type: "response.content_part.added",
        item_id: this.message.id,
        output_index: this.index,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      });
    }
    this.text += delta;
    this.emit({ type: "response.output_text.delta", item_id: this.message.id, output_index: this.index, content_index: 0, delta });
  }

  private closeMessage(status: "completed" | "incomplete") {
    const msg = this.message;
    if (!msg) return;
    const outputIndex = this.items.indexOf(msg);
    const part: OutputTextContent = { type: "output_text", text: this.text, annotations: [] };
    this.emit({ type: "response.output_text.done", item_id: msg.id, output_index: outputIndex, content_index: 0, text: this.text });
    this.emit({ type: "response.content_part.done", item_id: msg.id, output_index: outputIndex, content_index: 0, part: clone(part) });
    msg.content = [part];
    msg.status = status;
    this.emit({ type: "response.output_item.done", output_index: outputIndex, item: clone(msg) });
    this.message = null;
    this.text = "";
  }

  functionCall(name: string, args: unknown, callId?: string) {
    if (!this.allowedTools.has(name)) return; // restricción dura de tool_choice
    this.closeMessage("completed");
    const item: FunctionCallItem = {
      type: "function_call",
      id: newId("fc"),
      call_id: callId || newId("call"),
      name,
      arguments: "",
      status: "in_progress",
    };
    this.items.push(item);
    const outputIndex = this.index;
    const argsJson = JSON.stringify(args ?? {});
    this.emit({ type: "response.output_item.added", output_index: outputIndex, item: clone(item) });
    this.emit({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: outputIndex, delta: argsJson });
    this.emit({ type: "response.function_call_arguments.done", item_id: item.id, output_index: outputIndex, arguments: argsJson });
    item.arguments = argsJson;
    item.status = "completed";
    this.emit({ type: "response.output_item.done", output_index: outputIndex, item: clone(item) });
  }

  /** Cierra el ítem abierto. Si el modelo no produjo nada, agrega un mensaje de respaldo. */
  finish(reason: FinishReason) {
    if (!this.hasOutput) {
      this.textDelta(
        reason === "content_filter"
          ? "No puedo responder a eso. ¿Te gustaría preguntar algo sobre la trayectoria profesional de Carlos?"
          : "No pude generar una respuesta. ¿Puedes reformular tu pregunta?",
      );
    }
    this.closeMessage(reason === "stop" ? "completed" : "incomplete");
  }

  /** Cierra el mensaje en curso como incompleto (cuando hay un error a mitad del stream). */
  abort() {
    this.closeMessage("incomplete");
  }
}

export function finishStatus(reason: FinishReason): Pick<ResponseResource, "status" | "incomplete_details"> {
  if (reason === "max_tokens") return { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } };
  if (reason === "content_filter") return { status: "incomplete", incomplete_details: { reason: "content_filter" } };
  return { status: "completed", incomplete_details: null };
}
