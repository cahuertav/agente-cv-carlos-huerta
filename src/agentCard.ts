import { PROMPT_VERSION } from "./agent/prompt";
import type { Env } from "./env";

/**
 * Tarjeta de agente (A2A Agent Card) en /.well-known/agent-card.json.
 *
 * Sirve para descubrimiento: un cliente (por ejemplo, la plataforma del reto) puede leer quién es el agente, qué
 * sabe hacer y dónde está su endpoint, y prellenar su configuración. El agente NO implementa el transporte A2A
 * (JSON-RPC message/send): la única interfaz que anuncia es Open Responses, para no prometer algo que no existe.
 * Se incluyen los campos del formato actual (supportedInterfaces) y del anterior (url, preferredTransport,
 * additionalInterfaces) porque los clientes todavía leen uno u otro.
 */
/** Ninguna spec fija el nombre del binding de Open Responses; se anuncian las grafías comunes, todas al mismo URL. */
const OPEN_RESPONSES_BINDINGS = [
  "openresponses",
  "open-responses",
  "OpenResponses",
  "OPEN_RESPONSES",
  "open_responses",
  "https://openresponses.org",
  "https://www.openresponses.org",
];
const OPEN_RESPONSES_SPEC = "https://www.openresponses.org/specification";

export function agentCard(origin: string, env: Env) {
  const base = `${origin}/v1`;
  return {
    protocolVersion: "0.3.0",
    name: "Agente CV · Carlos Huerta",
    description:
      "Conversa sobre la trayectoria, experiencia, habilidades y proyectos de Carlos Alejandro Huerta Vergara. Responde solo con datos de su CV y dice cuándo no tiene un dato.",
    version: PROMPT_VERSION,
    url: base,
    preferredTransport: OPEN_RESPONSES_BINDINGS[0],
    supportedInterfaces: OPEN_RESPONSES_BINDINGS.map((b) => ({ url: base, protocolBinding: b, protocolVersion: "1.0", spec: OPEN_RESPONSES_SPEC })),
    additionalInterfaces: OPEN_RESPONSES_BINDINGS.map((b) => ({ url: base, transport: b })),
    openResponses: { baseUrl: base, url: base, endpoint: `${base}/responses`, model: env.AGENT_MODEL_NAME ?? "carlos-cv-agent", spec: OPEN_RESPONSES_SPEC },
    provider: { organization: "Carlos Alejandro Huerta Vergara", url: env.REPO_URL || origin },
    documentationUrl: env.REPO_URL || undefined,
    iconUrl: undefined,
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: ["https://openresponses.org", "https://www.openresponses.org", OPEN_RESPONSES_SPEC].map((uri) => ({
        uri,
        description: "Interfaz Open Responses",
        required: false,
        params: { baseUrl: base, endpoint: `${base}/responses` },
      })),
    },
    securitySchemes: {
      bearer: { type: "http", scheme: "bearer", description: "API key del agente en Authorization: Bearer <API_KEY>." },
    },
    security: [{ bearer: [] }],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [
      {
        id: "trayectoria",
        name: "Trayectoria y experiencia",
        description: "Empresas, puestos, periodos, responsabilidades y logros de Carlos, con datos de su CV.",
        tags: ["cv", "experiencia", "trayectoria"],
        examples: ["¿Cuál es la experiencia profesional de Carlos?", "¿Qué proyectos de IA y automatización ha liderado?"],
      },
      {
        id: "habilidades",
        name: "Habilidades y formación",
        description: "Competencias técnicas y de liderazgo, formación académica y certificaciones.",
        tags: ["habilidades", "formacion", "certificaciones"],
        examples: ["¿Qué habilidades técnicas y de liderazgo tiene?"],
      },
      {
        id: "encaje-vacante",
        name: "Encaje con una vacante",
        description: "Compara una vacante contra el perfil: coincidencias, brechas y qué validar en entrevista.",
        tags: ["vacante", "reclutamiento"],
        examples: ["¿Cómo encaja en un puesto de subdirección de IA?"],
      },
      {
        id: "sobre-el-agente",
        name: "Cómo está construido",
        description: "Arquitectura, modelo, evaluación, seguridad y operación de este agente.",
        tags: ["arquitectura", "open-responses"],
        examples: ["¿Cómo está construido este agente?"],
      },
    ],
  };
}
