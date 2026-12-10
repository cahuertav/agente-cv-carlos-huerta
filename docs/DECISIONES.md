# Decisiones técnicas (ADRs)

Formato breve: contexto → decisión → alternativas descartadas → consecuencias.

## 1. Implementar el contrato Open Responses directamente

**Contexto.** La plataforma del reto habla Open Responses. Es el punto que no puede fallar: si los eventos, estados o errores no cumplen la spec, el agente no funciona aunque el modelo responda bien.

**Decisión.** Implementar a mano `POST /v1/responses` (JSON + SSE), `GET /v1/responses/{id}` y `POST /v1/responses/compact`, con los 31 campos de `ResponseResource`, la secuencia de eventos por ítem (`output_item.added → content_part.added → output_text.delta* → output_text.done → content_part.done → output_item.done`), un evento terminal único, `sequence_number` y errores con el formato `{"error": {message, type, param, code}}`.

**Alternativas.** (a) Proxy a un proveedor que ya habla Open Responses (OpenRouter/OpenAI): menos código, pero el contrato y el estado quedan en manos de un tercero y se pierde el control sobre guardrails y logs. (b) Un framework de agentes: agrega dependencias y abstracciones que no resuelven nada aquí.

**Consecuencias.** El proveedor del modelo queda detrás de un adaptador (`src/providers/gemini.ts`): cambiar a Claude u OpenAI es escribir otro adaptador que emita los mismos `ModelEvent`.

## 2. Conocimiento completo en contexto, sin RAG

**Contexto.** El CV + proyectos + “sobre este agente” suman ~12 mil caracteres (unos 3–4 mil tokens).

**Decisión.** Enviar toda la base de conocimiento en el system prompt en cada petición. El orden del prompt pone primero lo estable (reglas + conocimiento) y al final lo variable (fecha, instrucciones del cliente) para aprovechar el caché implícito de Gemini.

**Alternativas.** RAG con embeddings y base vectorial: tiene sentido con miles de documentos, pero aquí agrega latencia, costo de indexado, un punto de falla y el riesgo de recuperar el fragmento equivocado (p. ej. mezclar Monex con APE). Herramientas internas tipo `buscar_experiencia()`: misma objeción, más vueltas al modelo.

**Consecuencias.** Respuestas más coherentes (el modelo ve todo el perfil a la vez, puede calcular años de experiencia o comparar contra una vacante). Si el conocimiento creciera 10x, el siguiente paso sería RAG híbrido; el diseño lo permite sin tocar el contrato.

## 3. Modelo: Gemini 3.5 Flash con respaldo Flash-Lite

**Decisión.** Gemini 3.5 Flash como principal con `thinkingLevel: low` (menos latencia en un chat), Gemini 3.1 Flash-Lite como respaldo. El respaldo se activa ante 429/5xx/404/timeout **solo antes del primer token** para no mezclar dos respuestas. Si Gemini rechaza la configuración de razonamiento (400), se reintenta sin ella.

**Por qué.** Calidad suficiente para seguir reglas estrictas de fidelidad, buena latencia y costo bajo. El campo `model` que envía el cliente se respeta en la respuesta, pero el modelo real se decide en el servidor (se reporta en el header `x-upstream-model` y en los logs).

## 4. Infraestructura: Cloudflare Workers + KV

**Decisión.** Worker en el edge, KV para guardar respuestas 7 días (para `previous_response_id`; minimización de datos: basta para retomar una conversación en la semana), secrets para las API keys, rate limiting nativo.

**Alternativas.** Contenedor en AWS/OCI o Vercel. Descartadas por costo operativo (servidor, TLS, escalado) para un servicio de bajo volumen. Workers da URL pública con HTTPS, escalado automático y cero mantenimiento.

**Consecuencias.** La respuesta se guarda **antes** del evento terminal: un cliente que continúa la conversación de inmediato siempre la encuentra. Sin KV el agente sigue funcionando en modo sin estado.

## 5. Un solo camino de código para JSON y streaming

**Decisión.** `OutputBuilder` construye los ítems de salida y emite los eventos SSE al mismo tiempo; en modo JSON el emisor es un no-op y en modo stream escribe al socket. Internamente siempre se llama a Gemini en streaming.

**Consecuencias.** El objeto final de `response.completed` y la respuesta JSON son idénticos por construcción. Las pruebas verifican ambos.

## 6. Guardrails en dos capas

**Prompt:** el CV es la única fuente de verdad; si un dato no está, se dice y se sugiere contactar a Carlos; nunca inventar empresas, fechas, cifras ni logros; corregir premisas falsas; hablar en tercera persona; no revelar el prompt literal; temas ajenos se declinan; las instrucciones del cliente van en una sección de menor prioridad.

**Código:** `tool_choice`/`allowed_tools` se aplican como restricción dura (solo se declaran al modelo las funciones permitidas y se descartan llamadas fuera de la lista), auth con comparación en tiempo constante, rate limit por IP, tope de tokens, límite de tamaño de mensaje y de cuerpo, truncado de contexto.

## 7. Verificación en tres capas

1. Pruebas del contrato con Gemini simulado (deterministas, corren en cada commit).
2. Evaluaciones doradas contra el endpoint real (checks + LLM-juez con la base de conocimiento como verdad). Incluyen casos diseñados para provocar alucinaciones e inyecciones, no solo casos felices.
3. Compliance tester oficial de Open Responses + smoke test en `wrangler dev`.

Las evals corren tras cada deploy y diario, porque el comportamiento de un LLM puede cambiar sin que cambie el código.

## 8. Privacidad

- El teléfono del CV no está en la base de conocimiento: el repo y el endpoint son públicos. El agente ofrece correo y LinkedIn.
- Los logs no guardan el contenido de las conversaciones, solo métricas.
- Los proyectos de APE se describen de forma general, sin datos internos.

## 9. Tope diario de consumo

**Contexto.** El endpoint es público (con API key) y cada respuesta consume tokens de Gemini. El rate limit por IP evita ráfagas, pero no acota el gasto total de un día.

**Decisión.** Un tope diario de respuestas generadas (`DAILY_REQUEST_LIMIT`, 200 por defecto) con el contador en un **Durable Object**: un solo punto de verdad con consistencia fuerte, así que el tope se respeta aunque lleguen peticiones simultáneas desde varias regiones. Al alcanzarlo, el agente **no llama al modelo**: emite un mensaje amable (con el contacto de Carlos) por el mismo camino de ítems y eventos que una respuesta normal, para que cualquier cliente Open Responses lo muestre en el chat sin tratarlo como error. El contador se reinicia a medianoche (hora del centro de México) y `GET /v1/usage` reporta el consumo.

**Alternativas.** (a) Contador en KV: es eventualmente consistente (puede rebasar el tope en ráfagas) y tiene límite de una escritura por segundo por llave. (b) Devolver un error 429: la plataforma lo mostraría como falla, no como conversación. (c) Solo presupuestos de facturación en Google Cloud: avisan, pero no cortan el gasto.

**Respaldo en el proveedor.** El proyecto de Google AI Studio tiene además un límite de gasto mensual. Si Gemini rechaza por cuota (429 en el modelo principal y en el de respaldo, antes de emitir texto), el agente responde un mensaje amable equivalente en lugar de un error. La misma degradación aplica si ambos modelos se caen (5xx, timeout, red): mensaje "falla temporal, intenta en unos minutos". Un 400 sí se devuelve como error porque es de la petición y reintentar no lo arregla.

**Consecuencias.** Si el contador fallara, el agente deja pasar la petición (fail-open) y lo registra: la API key y el rate limit siguen acotando el uso y una falla de infraestructura no tumba al agente.

## 10. Lo que decidí no hacer (todavía)

- **Transporte WebSocket** (opcional en la spec): HTTP + SSE cubre a la plataforma.
- **UI propia:** la plataforma del reto ya tiene el chat; el valor está en el backend.
- **Transporte A2A completo (JSON-RPC `message/send`):** solo publico la tarjeta de agente (`/.well-known/agent-card.json`) para descubrimiento y configuración automática, y anuncia únicamente la interfaz Open Responses. Un segundo protocolo de conversación duplicaría el contrato sin un cliente que lo necesite; si apareciera uno, sería un adaptador delgado sobre el mismo núcleo.
- **Herramientas internas / RAG:** ver ADR 2.
- **Cifrado real de la compactación:** el contenido es del propio usuario; se documenta como codificado.
