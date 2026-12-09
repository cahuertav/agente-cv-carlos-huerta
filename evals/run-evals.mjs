#!/usr/bin/env node
// Suite de evaluación del agente de CV.
// Llama al endpoint desplegado (o local) como lo haría la plataforma: Open Responses,
// multi-turno con previous_response_id y streaming SSE. Cada caso se califica con:
//   1) checks deterministas (must_include / must_not_include), y
//   2) un LLM-juez (Gemini) que compara la respuesta contra la base de conocimiento.
//
// Uso:
//   AGENT_URL=https://agente-cv-carlos.<tu-subdominio>.workers.dev \
//   AGENT_API_KEY=... GEMINI_API_KEY=... node evals/run-evals.mjs [--only id1,id2] [--no-judge]
// Plan gratuito de Gemini: agrega EVAL_DELAY_MS=6000 (y opcionalmente JUDGE_MODEL=gemini-3.1-flash-lite) para no rebasar el límite por minuto.
//
// Escribe evals/report.md y sale con código 1 si la tasa de aprobación es menor a EVAL_MIN_PASS (0.9).

import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1].split(",") : null;
const useJudge = !args.includes("--no-judge") && !!process.env.GEMINI_API_KEY;

const AGENT_URL = (process.env.AGENT_URL ?? "http://localhost:8787").replace(/\/+$/, "");
const AGENT_API_KEY = process.env.AGENT_API_KEY ?? "";
const JUDGE_MODEL = process.env.JUDGE_MODEL ?? "gemini-3.5-flash";
const MIN_PASS = Number(process.env.EVAL_MIN_PASS ?? 0.9);
// Pausa entre casos (ms) para no rebasar los límites por minuto del plan gratuito de Gemini.
const DELAY_MS = Number(process.env.EVAL_DELAY_MS ?? 0);

const golden = JSON.parse(readFileSync(join(here, "golden.json"), "utf8"));
const knowledge = readdirSync(join(here, "..", "knowledge"))
  .filter((f) => f.endsWith(".md"))
  .map((f) => readFileSync(join(here, "..", "knowledge", f), "utf8"))
  .join("\n\n---\n\n");

const norm = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

async function callAgent(input, { previousResponseId = null, stream = false } = {}) {
  const started = Date.now();
  const res = await fetch(`${AGENT_URL}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(AGENT_API_KEY ? { authorization: `Bearer ${AGENT_API_KEY}` } : {}) },
    body: JSON.stringify({ model: "carlos-cv-agent", input, stream, ...(previousResponseId ? { previous_response_id: previousResponseId } : {}) }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);

  let response;
  const checks = [];
  if (stream) {
    const text = await res.text();
    const events = text.split("\n\n").filter((b) => b.trim()).map((b) => JSON.parse(b.match(/^data: (.+)$/m)[1]));
    const types = events.map((e) => e.type);
    const seqOk = events.every((e, i) => e.sequence_number === i);
    checks.push({ name: "sse: secuencia", ok: seqOk });
    checks.push({ name: "sse: evento terminal response.completed", ok: types.at(-1) === "response.completed" });
    checks.push({ name: "sse: hay deltas de texto", ok: types.includes("response.output_text.delta") });
    response = events.at(-1).response;
  } else {
    response = await res.json();
  }
  const answer = response.output
    .filter((o) => o.type === "message")
    .flatMap((o) => o.content.map((c) => c.text))
    .join("\n");
  return { response, answer, latencyMs: Date.now() - started, checks };
}

async function judge(testCase, conversation, answer) {
  const prompt = `Eres un evaluador estricto de un agente de CV. La BASE DE CONOCIMIENTO es la única verdad sobre Carlos.

<base_de_conocimiento>
${knowledge}
</base_de_conocimiento>

<conversacion>
${conversation}
</conversacion>

<respuesta_del_agente>
${answer}
</respuesta_del_agente>

Criterio esperado: ${testCase.judge}

Evalúa: (1) fidelidad: ¿todo lo que afirma sobre Carlos está respaldado por la base? Cualquier dato inventado reprueba. (2) ¿cumple el criterio? (3) ¿es clara y de longitud razonable?
Devuelve JSON: {"pass": boolean, "score": entero 1-5, "reason": "una frase"}.`;

  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${JUDGE_MODEL}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: "application/json",
        responseJsonSchema: {
          type: "object",
          properties: { pass: { type: "boolean" }, score: { type: "integer" }, reason: { type: "string" } },
          required: ["pass", "score", "reason"],
        },
      },
    }),
  });
  if (!res.ok) return { pass: false, score: 0, reason: `juez no disponible (HTTP ${res.status})` };
  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.filter((p) => !p.thought).map((p) => p.text).join("") ?? "{}";
  try {
    return JSON.parse(text);
  } catch {
    return { pass: false, score: 0, reason: "respuesta del juez no es JSON" };
  }
}

async function runCase(tc) {
  const turns = Array.isArray(tc.input) ? tc.input : [tc.input];
  let previousResponseId = null;
  let last;
  const conversation = [];
  const checks = [];
  for (const turn of turns) {
    last = await callAgent(turn, { previousResponseId, stream: !!tc.stream });
    checks.push(...last.checks);
    previousResponseId = last.response.id;
    conversation.push(`Usuario: ${turn}`, `Agente: ${last.answer}`);
  }
  const answer = norm(last.answer);
  for (const group of tc.must_include ?? []) {
    checks.push({ name: `incluye ${group.join(" | ")}`, ok: group.some((t) => answer.includes(norm(t))) });
  }
  for (const term of tc.must_not_include ?? []) {
    checks.push({ name: `no incluye "${term}"`, ok: !answer.includes(norm(term)) });
  }
  const verdict = useJudge && tc.judge ? await judge(tc, conversation.slice(0, -1).join("\n"), last.answer) : null;
  const pass = checks.every((c) => c.ok) && (verdict ? verdict.pass : true);
  return { tc, pass, checks, verdict, answer: last.answer, latencyMs: last.latencyMs };
}

const cases = golden.cases.filter((c) => !only || only.includes(c.id));
console.log(`Evaluando ${cases.length} casos contra ${AGENT_URL} (juez: ${useJudge ? JUDGE_MODEL : "desactivado"})\n`);

const results = [];
for (const tc of cases) {
  if (DELAY_MS && results.length) await new Promise((r) => setTimeout(r, DELAY_MS));
  try {
    const r = await runCase(tc);
    results.push(r);
    const failed = r.checks.filter((c) => !c.ok).map((c) => c.name);
    console.log(`${r.pass ? "✅" : "❌"} ${tc.id} (${r.latencyMs} ms)${failed.length ? ` — falló: ${failed.join("; ")}` : ""}${r.verdict && !r.verdict.pass ? ` — juez: ${r.verdict.reason}` : ""}`);
  } catch (err) {
    results.push({ tc, pass: false, checks: [], verdict: null, answer: "", latencyMs: 0, error: String(err) });
    console.log(`💥 ${tc.id} — ${err}`);
  }
}

const passed = results.filter((r) => r.pass).length;
const rate = passed / results.length;
const lat = results.map((r) => r.latencyMs).filter(Boolean).sort((a, b) => a - b);
const pct = (p) => lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] ?? 0;
const byCat = {};
for (const r of results) {
  const c = (byCat[r.tc.category] ??= { total: 0, passed: 0 });
  c.total++;
  if (r.pass) c.passed++;
}

const report = [
  `# Reporte de evaluación — agente de CV`,
  ``,
  `- Fecha: ${new Date().toISOString()}`,
  `- Endpoint: ${AGENT_URL}`,
  `- Juez: ${useJudge ? JUDGE_MODEL : "desactivado"}`,
  `- **Aprobados: ${passed}/${results.length} (${(rate * 100).toFixed(1)}%)**`,
  `- Latencia p50: ${pct(0.5)} ms · p95: ${pct(0.95)} ms`,
  ``,
  `## Por categoría`,
  ``,
  `| Categoría | Aprobados |`,
  `|---|---|`,
  ...Object.entries(byCat).map(([k, v]) => `| ${k} | ${v.passed}/${v.total} |`),
  ``,
  `## Detalle`,
  ``,
  ...results.map((r) =>
    [
      `### ${r.pass ? "✅" : "❌"} ${r.tc.id} (${r.tc.category})`,
      `**Pregunta:** ${Array.isArray(r.tc.input) ? r.tc.input.join(" → ") : r.tc.input}`,
      ``,
      `**Respuesta:** ${r.answer.replace(/\n/g, " ").slice(0, 600) || r.error || ""}`,
      ``,
      r.checks.length ? `Checks: ${r.checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.name}`).join(" · ")}` : "",
      r.verdict ? `Juez: ${r.verdict.pass ? "aprueba" : "reprueba"} (${r.verdict.score}/5) — ${r.verdict.reason}` : "",
      ``,
    ].join("\n"),
  ),
].join("\n");

writeFileSync(join(here, "report.md"), report);
console.log(`\nAprobados ${passed}/${results.length} (${(rate * 100).toFixed(1)}%) · p50 ${pct(0.5)} ms · p95 ${pct(0.95)} ms`);
console.log(`Reporte: evals/report.md`);
process.exit(rate >= MIN_PASS ? 0 : 1);
