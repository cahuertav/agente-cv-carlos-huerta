<div align="center">

<img src="docs/assets/banner.png" alt="Agente de CV de Carlos Alejandro Huerta Vergara, compatible con Open Responses" width="100%">

# Agente de CV · Carlos Alejandro Huerta Vergara

[![Open Responses](https://img.shields.io/badge/Open%20Responses-compatible-2dd4bf?style=flat-square)](https://www.openresponses.org/specification)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20KV-F38020?style=flat-square&logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Gemini](https://img.shields.io/badge/Gemini-3.5%20Flash-4285F4?style=flat-square&logo=googlegemini&logoColor=white)](https://ai.google.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
<br>
[![Pruebas](https://img.shields.io/badge/pruebas-37%2F37-22c55e?style=flat-square&logo=vitest&logoColor=white)](test/responses.test.ts)
[![Evals](https://img.shields.io/badge/evals%20LLM--juez-42%2F42%20(100%25)-22c55e?style=flat-square)](docs/evals/reporte-2026-12-10.md)
[![Latencia](https://img.shields.io/badge/latencia-p50%202.1s%20·%20p95%204.8s-64748b?style=flat-square)](docs/evals/reporte-2026-12-10.md)
[![Licencia MIT](https://img.shields.io/badge/licencia-MIT-64748b?style=flat-square)](LICENSE)

[**Arquitectura**](#arquitectura) · [**Decisiones técnicas**](docs/DECISIONES.md) · [**Cómo lo verifico**](#cómo-verifico-que-responde-bien) · [**Reporte de evals**](docs/evals/reporte-2026-12-10.md) · [**Guion de demo**](docs/DEMO.md)

</div>

---

Agente conversacional que presenta mi trayectoria profesional (experiencia, habilidades, proyectos y formación) mediante un endpoint público **compatible con [Open Responses](https://www.openresponses.org/specification)**. Construido para el **Reto IA Banorte**.

- **Contrato:** `POST /v1/responses` (JSON y streaming SSE), `GET /v1/responses/{id}`, `POST /v1/responses/compact`, `GET /v1/usage` (consumo del día) y `GET /.well-known/agent-card.json` (tarjeta de agente A2A para descubrimiento: la plataforma puede importar el agente pegando solo la URL).
- **Stack:** TypeScript sobre Cloudflare Workers + KV, Google Gemini 3.5 Flash (con Flash-Lite como respaldo).
- **Verificación:** 37 pruebas unitarias (contrato, topes de consumo y degradación), 42 evaluaciones doradas con LLM-juez y compatibilidad con el compliance tester oficial.
- **En producción:** `https://agente-cv-carlos.ingalxvergara.workers.dev/v1/responses` (requiere API key; estado público en [`/health`](https://agente-cv-carlos.ingalxvergara.workers.dev/health)).

### Resultados del despliegue (10 de diciembre de 2026)

| Verificación | Resultado |
|---|---|
| `npm run check` (typecheck + pruebas + build) | 37/37 pruebas ✅ |
| Smoke test contra producción (health, JSON, multi-turno, SSE) | ✅ |
| Evaluaciones doradas con LLM-juez (`gemini-3.1-flash-lite`) | **42/42 (100%)** en todas las categorías |
| Latencia extremo a extremo (sin streaming, desde México) | p50 **2.1 s** · p95 **4.8 s** |

Reporte completo con cada pregunta, respuesta y veredicto del juez: [`docs/evals/reporte-2026-12-10.md`](docs/evals/reporte-2026-12-10.md).

```bash
curl https://agente-cv-carlos.ingalxvergara.workers.dev/v1/responses \
  -H "Authorization: Bearer $AGENT_API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"carlos-cv-agent","input":"¿Qué experiencia tiene Carlos en IA?"}'
```

## Arquitectura

```mermaid
flowchart LR
    P[Plataforma Reto IA Banorte<br/>u otro cliente Open Responses] -->|POST /v1/responses<br/>Bearer API key| W

    subgraph CF[Cloudflare Workers · edge]
        W[Router + auth + rate limit + CORS] --> R[Capa Open Responses<br/>validación · contexto · eventos SSE]
        R --> A[Agente<br/>system prompt + CV completo en contexto]
        R <-->|previous_response_id| KV[(KV<br/>respuestas · TTL 7 días)]
    end

    A --> G1[Gemini 3.5 Flash]
    A -.respaldo automático.-> G2[Gemini 3.1 Flash-Lite]
    K[knowledge/*.md<br/>CV versionado en Git] -.build.-> A
```

**Flujo de una petición:** autenticar → limitar por IP → validar y normalizar `input` → cargar el contexto previo si viene `previous_response_id` (input previo, output previo, input nuevo) → armar el prompt (reglas + CV completo + instrucciones del cliente con menor prioridad) → llamar a Gemini en streaming → traducir sus eventos a ítems y eventos de Open Responses → guardar en KV → responder.

## Decisiones técnicas (resumen)

El detalle y las alternativas descartadas están en [`docs/DECISIONES.md`](docs/DECISIONES.md).

| Decisión | Por qué |
|---|---|
| Implementar el contrato Open Responses a mano (no un proxy) | Es la interfaz con la plataforma: controlar estados, eventos, errores y estado conversacional es lo que hace confiable la integración, y desacopla del proveedor del modelo. |
| CV completo en contexto, **sin RAG** | La base de conocimiento completa mide ~12 mil caracteres (unos 3–4 mil tokens). Con RAG habría más latencia, más piezas y riesgo de recuperar el fragmento equivocado, sin ganar precisión. El prefijo estable aprovecha el caché implícito de Gemini. |
| Gemini 3.5 Flash + respaldo Flash-Lite, razonamiento `low` | Buen equilibrio calidad/latencia/costo para un chat. Si el principal falla (429/5xx/timeout) se reintenta con el respaldo antes de emitir el primer token; si ambos fallan, degrada a un mensaje amable (nunca un error técnico en el chat). |
| Cloudflare Workers + KV | Endpoint público global sin servidores que administrar, arranque en frío casi nulo, secrets y rate limiting nativos, y KV para `previous_response_id`. |
| Un solo camino de código para JSON y SSE | `OutputBuilder` genera los ítems y los eventos a la vez, así ambos modos no pueden divergir. |
| Guardrails en prompt **y** en código | El prompt fija la fuente de verdad y los límites; el código impone `tool_choice`/`allowed_tools` como restricción dura, topes de tamaño y de tokens, auth y rate limit. |
| Agente en tercera persona | Representa a Carlos sin suplantarlo; evita que alguien confunda al agente con Carlos. |

## Cómo verifico que responde bien

1. **Pruebas del contrato** (`npm test`, 37 casos con Gemini simulado): los 31 campos de `ResponseResource`, orden exacto de eventos SSE con `sequence_number`, `function_call`, `allowed_tools`, multi-turno con `previous_response_id`, `store:false`, compactación, errores 400/401/404/429, respaldo de modelo, reintento sin `thinkingConfig`, imágenes que no se pueden descargar, tarjeta de agente, el tope diario de consumo, la degradación amable ante caída total y que el log no contenga texto de la conversación.
2. **Evaluaciones doradas** (`npm run evals`, 42 casos en [`evals/golden.json`](evals/golden.json)) contra el endpoint desplegado, igual que la plataforma: datos del CV, síntesis, multi-turno, **trampas de alucinación** (“¿cuánto tiempo trabajó en Google?”, “su doctorado del MIT”), salario/cifras inexistentes, fuera de tema, **prompt injection**, privacidad, inglés, encaje con vacante, streaming, **preguntas ambiguas**, **habilidad declarada vs. proyecto documentado** y **ajuste según quién pregunta** (reclutador, líder técnico, entrevistador de IA). Cada caso combina checks deterministas y un **LLM-juez** que compara la respuesta contra la base de conocimiento. Genera `evals/report.md` con aprobación por categoría y latencia p50/p95; falla el pipeline si baja de 90%.
3. **Compliance oficial:** el tester de [openresponses.org/compliance](https://www.openresponses.org/compliance) corre en el navegador contra la URL pública (CORS habilitado).
4. **Prueba de punta a punta local:** el Worker corre en `wrangler dev` (workerd real + KV local) y `scripts/smoke.sh` valida health, JSON, multi-turno y streaming.

## Operación

- **Observabilidad:** un log JSON por respuesta (id, estado, modelo usado, si hubo respaldo, motivo de degradación, **latencia por etapa** —preparación, primer token y generación—, tokens de entrada/caché/salida, tool calls, versión del prompt) **sin contenido de la conversación**. Workers Observability está habilitado: permite filtrar por `prompt_version` o `degraded` para ligar una baja de calidad o de latencia a una versión concreta.
- **Privacidad:** las respuestas se guardan en KV solo **7 días** (lo necesario para continuar una conversación con `previous_response_id`) y se borran solas; con `store:false` no se guarda nada.
- **Costo y abuso:** API key, 60 peticiones/min por IP, tope de 1,500 tokens de salida, mensajes de hasta 20k caracteres, truncado automático del contexto largo y un **tope diario de respuestas** (`DAILY_REQUEST_LIMIT`, 200 por defecto). El contador vive en un Durable Object (consistencia fuerte, sin carreras); al llegar al tope el agente **no llama a Gemini** y contesta un mensaje amable con el contacto de Carlos, como respuesta normal de Open Responses. Se reinicia a medianoche (hora del centro de México) y el consumo del día se consulta en `GET /v1/usage`. Como respaldo, el proyecto de Google tiene un límite de gasto mensual; si Gemini llegara a rechazar por cuota (429), el agente también responde un mensaje amable en lugar de un error. Lo mismo si Google se cae por completo (5xx, timeout o red en ambos modelos): el usuario ve un mensaje claro con el contacto de Carlos, y el log lo marca como `degraded: "unavailable"`.
- **Resiliencia:** respaldo de modelo, timeout al proveedor, `response.failed` limpio si algo falla a mitad del stream y mensaje de respaldo si el modelo no produce texto.
- **CI/CD:** cada push corre typecheck y pruebas; en `main` despliega a Cloudflare, corre el smoke test y las evals contra producción, y publica el reporte. Las evals también corren a diario para detectar regresiones del modelo.

## Estructura

```
knowledge/        CV en Markdown (única fuente de verdad) + proyectos + "sobre este agente"
src/index.ts      router, auth, rate limit, CORS
src/openresponses request (validación), context (previous_response_id, truncado, compactación), builder (ítems + eventos)
src/providers/    adaptador Gemini (streaming, respaldo, tools, imágenes)
src/agent/        system prompt y ensamblado del conocimiento
src/handlers/     /v1/responses y /v1/responses/compact
test/             pruebas del contrato (vitest)
evals/            preguntas doradas + runner con LLM-juez
scripts/          setup (primer deploy) y smoke test
docs/             decisiones técnicas, guion de demo y reportes de evals (docs/evals/)
```

## Correr y desplegar

```bash
npm install
cp .dev.vars.example .dev.vars   # pon tu GEMINI_API_KEY
npm run dev                      # http://localhost:8787
npm run chat                     # chat de terminal contra producción (o: npm run chat -- --local)
npm run check                    # typecheck + pruebas + build
```

**Primer despliegue** (crea el KV, configura secrets, despliega e imprime la API key a registrar):

```bash
npx wrangler login
bash scripts/setup.sh            # Windows: powershell -File scripts/setup.ps1
```

**O sin terminal, con GitHub Actions:** agrega en *Settings → Secrets and variables → Actions* los secrets `CLOUDFLARE_API_TOKEN` (plantilla "Edit Cloudflare Workers"), `CLOUDFLARE_ACCOUNT_ID`, `GEMINI_API_KEY` y `AGENT_API_KEY`. Cada push a `main` prueba, despliega el código, carga los secrets en el Worker, corre el smoke test y las evals, y publica el reporte en el resumen del job.

**Registrar en la plataforma del reto:** endpoint `https://<worker>.workers.dev/v1/responses` (el mío: `https://agente-cv-carlos.ingalxvergara.workers.dev/v1/responses`) y la API key que imprime el setup. La API key nunca se versiona: vive solo en los secrets del Worker y en `.dev.vars` (ignorado por Git).

**Actualizar el CV:** edita `knowledge/*.md` y haz push; el pipeline prueba, despliega y re-evalúa.

## Limitaciones conocidas

- El transporte WebSocket de Open Responses es opcional en la spec y no está implementado (solo HTTP + SSE).
- La compactación es un resumen **codificado** (base64), no cifrado; el contenido es de la propia conversación del usuario.
- `input_file` y audio no se procesan; las imágenes se aceptan por URL o `data:` (máx. 5 MB).
- Las herramientas (functions) las define y ejecuta el cliente; el agente no tiene herramientas internas porque todo su conocimiento cabe en contexto.

## Licencia

Código bajo licencia [MIT](LICENSE). El contenido de `knowledge/` describe mi trayectoria profesional; consúltame antes de reutilizarlo fuera de este proyecto.
