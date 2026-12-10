#!/usr/bin/env node
// Chat de terminal contra el agente (producción o `npm run dev`), igual que lo usaría la plataforma:
// streaming SSE + multi-turno con previous_response_id. Muestra latencia y tokens de cada respuesta.
//
// Uso:
//   npm run chat                 -> producción (AGENT_URL o la URL por defecto)
//   npm run chat -- --local      -> http://localhost:8787 (antes: npm run dev en otra terminal)
// La API key se toma de AGENT_API_KEY o, si no existe, de .dev.vars (nunca se imprime).
// Comandos: /nuevo (empieza otra conversación), /salir

import { readFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_URL = "https://agente-cv-carlos.ingalxvergara.workers.dev";

function readDevVar(name) {
  const file = join(root, ".dev.vars");
  if (!existsSync(file)) return "";
  const line = readFileSync(file, "utf8").split(/\r?\n/).find((l) => l.trim().startsWith(`${name}=`));
  return line ? line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "") : "";
}

const local = process.argv.includes("--local");
const URL_BASE = (local ? "http://localhost:8787" : process.env.AGENT_URL || DEFAULT_URL).replace(/\/+$/, "");
const API_KEY = process.env.AGENT_API_KEY || readDevVar("AGENT_API_KEY");

const c = { dim: (s) => `\x1b[2m${s}\x1b[0m`, cyan: (s) => `\x1b[36m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m` };

async function ask(input, previousResponseId) {
  const started = Date.now();
  const res = await fetch(`${URL_BASE}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(API_KEY ? { authorization: `Bearer ${API_KEY}` } : {}) },
    body: JSON.stringify({
      model: "carlos-cv-agent",
      input,
      stream: true,
      ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);

  const decoder = new TextDecoder();
  let buffer = "";
  let firstTokenMs = null;
  let final = null;
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let cut;
    while ((cut = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const data = block.split("\n").find((l) => l.startsWith("data: "));
      if (!data) continue;
      const event = JSON.parse(data.slice(6));
      if (event.type === "response.output_text.delta") {
        firstTokenMs ??= Date.now() - started;
        process.stdout.write(event.delta);
      } else if (event.type === "response.completed" || event.type === "response.failed") {
        final = event.response;
      } else if (event.type === "error") {
        throw new Error(event.error?.message ?? "error en el stream");
      }
    }
  }
  process.stdout.write("\n");
  if (!final) throw new Error("el stream terminó sin evento final");
  if (final.status !== "completed") throw new Error(`respuesta ${final.status}: ${final.error?.message ?? ""}`);
  const u = final.usage ?? {};
  console.log(
    c.dim(
      `   ${Date.now() - started} ms (primer token ${firstTokenMs ?? "-"} ms) · tokens: ${u.input_tokens ?? "?"} entrada` +
        ` (${u.input_tokens_details?.cached_tokens ?? 0} en caché) + ${u.output_tokens ?? "?"} salida`,
    ),
  );
  return final.id;
}

console.log(c.cyan(`Chat con el agente de CV · ${URL_BASE}`));
console.log(c.dim(API_KEY ? "API key: tomada de AGENT_API_KEY/.dev.vars" : "Sin API key (solo funciona si el endpoint no la pide)"));
console.log(c.dim("Comandos: /nuevo para otra conversación, /salir para terminar.\n"));

// Bienvenida fija (no llama al modelo, no gasta tokens).
const WELCOME = `¡Hola! Soy el agente de CV de Carlos Alejandro Huerta Vergara. Puedo contarte sobre su experiencia, habilidades, proyectos y formación, o ayudarte a ver si encaja con una vacante.

Puedes preguntarme, por ejemplo:
  · ¿Cuál es su experiencia en Inteligencia Artificial?
  · ¿Qué proyectos de automatización ha liderado?
  · Te comparto una vacante: ¿qué tan bien encaja Carlos?
`;
console.log(`${c.cyan("Agente: ")}${WELCOME}`);

const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
let previousResponseId = null;
const prompt = () => process.stdin.isTTY && rl.setPrompt(c.cyan("Tú: ")) === undefined && rl.prompt();
prompt();
for await (const raw of rl) {
  const line = raw.trim();
  if (!line) { prompt(); continue; }
  if (line === "/salir") break;
  if (line === "/nuevo") {
    previousResponseId = null;
    console.log(c.dim("— nueva conversación —\n"));
    prompt();
    continue;
  }
  if (!process.stdin.isTTY) console.log(c.cyan(`Tú: ${line}`));
  process.stdout.write(c.cyan("Agente: "));
  try {
    previousResponseId = await ask(line, previousResponseId);
  } catch (err) {
    console.log(c.red(`\n   ${err.message}`));
  }
  console.log();
  prompt();
}
rl.close();
