import { invalidRequest } from "../errors";
import { fromBase64, toBase64 } from "../util";
import type { CanonicalItem, OutputItem, Part, Turn } from "./types";

/** Límite de contexto conversacional (en caracteres) antes de truncar los turnos más antiguos. */
export const MAX_CONTEXT_CHARS = 120_000;

/** Convierte ítems de salida (respuesta previa) a ítems canónicos para reutilizarlos como contexto. */
export function outputToItems(output: OutputItem[]): CanonicalItem[] {
  return output.map((o): CanonicalItem => {
    if (o.type === "function_call") {
      return { type: "function_call", call_id: o.call_id, name: o.name, arguments: o.arguments };
    }
    return { type: "message", role: "assistant", content: o.content.map((c) => ({ type: "output_text" as const, text: c.text })) };
  });
}

/** Separa las instrucciones de sistema del cliente y produce turnos neutrales para el modelo. */
export function itemsToTurns(items: CanonicalItem[]): { turns: Turn[]; systemTexts: string[] } {
  const turns: Turn[] = [];
  const systemTexts: string[] = [];

  for (const item of items) {
    switch (item.type) {
      case "message": {
        const parts: Part[] = item.content.map((c) =>
          c.type === "input_image" ? { type: "image", url: c.image_url } : { type: "text", text: c.text },
        );
        if (item.role === "system" || item.role === "developer") {
          const text = parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
          if (text.trim()) systemTexts.push(text);
        } else if (parts.length) {
          turns.push({ kind: "message", role: item.role, parts });
        }
        break;
      }
      case "function_call":
        turns.push({ kind: "function_call", callId: item.call_id, name: item.name, arguments: item.arguments });
        break;
      case "function_call_output":
        turns.push({ kind: "function_call_output", callId: item.call_id, output: item.output });
        break;
      case "compaction": {
        const summary = decodeCompaction(item.encrypted_content);
        if (summary) turns.push({ kind: "context", text: summary });
        break;
      }
    }
  }
  return { turns, systemTexts };
}

function turnChars(t: Turn): number {
  switch (t.kind) {
    case "message":
      return t.parts.reduce((n, p) => n + (p.type === "text" ? p.text.length : 1_000), 0);
    case "function_call":
      return t.arguments.length + t.name.length;
    case "function_call_output":
      return t.output.length;
    case "context":
      return t.text.length;
  }
}

/**
 * truncation=auto: descarta los turnos más antiguos hasta caber en el límite (sin dejar
 * resultados de funciones huérfanos al inicio). truncation=disabled: falla con error.
 */
export function applyTruncation(turns: Turn[], mode: "auto" | "disabled"): Turn[] {
  let total = turns.reduce((n, t) => n + turnChars(t), 0);
  if (total <= MAX_CONTEXT_CHARS) return turns;
  if (mode === "disabled") {
    throw invalidRequest("La conversación excede el contexto máximo y truncation=disabled.", "input", "context_length_exceeded");
  }
  const out = [...turns];
  while (out.length > 1 && total > MAX_CONTEXT_CHARS) total -= turnChars(out.shift()!);
  while (out.length > 1 && (out[0].kind === "function_call_output" || (out[0].kind === "message" && out[0].role === "assistant"))) {
    out.shift();
  }
  return out;
}

// La compactación es un resumen codificado (base64), no cifrado: el contenido es del propio usuario.
export function encodeCompaction(summary: string): string {
  return toBase64(JSON.stringify({ v: 1, summary }));
}

export function decodeCompaction(encoded: string): string | null {
  try {
    const parsed = JSON.parse(fromBase64(encoded)) as { summary?: unknown };
    return typeof parsed.summary === "string" ? parsed.summary : null;
  } catch {
    return null;
  }
}

/** Transcripción plana (para compactar). */
export function transcript(turns: Turn[]): string {
  return turns
    .map((t) => {
      switch (t.kind) {
        case "message":
          return `${t.role === "user" ? "Usuario" : "Asistente"}: ${t.parts.map((p) => (p.type === "text" ? p.text : "[imagen]")).join(" ")}`;
        case "function_call":
          return `Asistente llamó ${t.name}(${t.arguments})`;
        case "function_call_output":
          return `Resultado de función: ${t.output}`;
        case "context":
          return `Resumen previo: ${t.text}`;
      }
    })
    .join("\n");
}
