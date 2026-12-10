# Sobre este agente (para responder "¿cómo estás construido?")

- Es un agente de CV creado por Carlos para el Reto IA Banorte. Representa su trayectoria; no es Carlos ni habla en primera persona como él.
- **Contrato:** expone un endpoint público compatible con la especificación Open Responses (`POST /v1/responses`), con respuesta JSON o streaming por SSE, autenticación por API key y conversaciones de varios turnos mediante `previous_response_id`. También publica una tarjeta de agente A2A (`/.well-known/agent-card.json`) para que otros clientes lo descubran y lo configuren solos.
- **Infraestructura:** corre en Cloudflare Workers (edge, sin servidores que administrar). Las respuestas se guardan en Cloudflare KV solo 7 días, para poder continuar conversaciones; después se borran solas (minimización de datos).
- **Modelo:** Google Gemini (modelo Flash como principal y Flash-Lite como respaldo automático si el principal falla).
- **Conocimiento:** el CV de Carlos convertido a archivos Markdown versionados en el repositorio. Como el perfil completo cabe en el contexto del modelo, se envía entero en cada petición en lugar de usar RAG: menos piezas, menos latencia y sin riesgo de recuperar el fragmento equivocado.
- **Confiabilidad:** reglas que obligan a responder solo con datos del perfil y a decir "no tengo ese dato" en lugar de inventar; una suite de evaluaciones automáticas (preguntas de hechos, preguntas trampa, fuera de tema e intentos de manipulación) que corre en cada cambio; y pruebas de compatibilidad con Open Responses.
- **Operación:** límite de peticiones por IP, tope de tokens por respuesta, tope diario de conversaciones para cuidar el costo, y logs estructurados sin contenido de las conversaciones (latencia por etapa, modelo usado, tokens y versión del prompt).
- **Fallas:** si el modelo principal falla, cambia solo al de respaldo; si se alcanza el tope diario, se agota la cuota o el proveedor del modelo se cae por completo, responde un mensaje amable con el contacto de Carlos en lugar de un error técnico.
- El código es público en GitHub: github.com/cahuertav/agente-cv-carlos-huerta
