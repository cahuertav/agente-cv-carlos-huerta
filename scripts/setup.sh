#!/usr/bin/env bash
# Primer despliegue en un solo comando:
#   1) crea el KV de respuestas (si wrangler.toml aún tiene el placeholder),
#   2) configura los secrets GEMINI_API_KEY y AGENT_API_KEY,
#   3) despliega el Worker y muestra la URL.
# Requiere: Node 20+, `npm install` y `npx wrangler login` (una vez).
set -euo pipefail
cd "$(dirname "$0")/.."

if grep -q 'REEMPLAZA_CON_EL_ID_DE_TU_KV' wrangler.toml; then
  echo "== Creando KV namespace RESPONSES…"
  OUT=$(npx wrangler kv namespace create RESPONSES 2>&1)
  echo "$OUT"
  KV_ID=$(echo "$OUT" | grep -oE '[0-9a-f]{32}' | head -1)
  if [[ -z "$KV_ID" ]]; then echo "No pude leer el id del KV; pégalo a mano en wrangler.toml"; exit 1; fi
  node -e "const f='wrangler.toml',fs=require('fs');fs.writeFileSync(f,fs.readFileSync(f,'utf8').replace('REEMPLAZA_CON_EL_ID_DE_TU_KV','$KV_ID'))"
  echo "KV configurado: $KV_ID"
fi

echo "== Secret GEMINI_API_KEY (pégala cuando te la pida)"
npx wrangler secret put GEMINI_API_KEY

AGENT_KEY=$(node -e "console.log('cv_'+require('crypto').randomBytes(24).toString('hex'))")
echo "== Secret AGENT_API_KEY (generada automáticamente)"
TMP=$(mktemp)
printf '{"AGENT_API_KEY":"%s"}' "$AGENT_KEY" > "$TMP"
npx wrangler secret bulk "$TMP"
rm -f "$TMP"

echo "== Desplegando…"
npx wrangler deploy

echo
echo "Listo. Registra en la plataforma del reto:"
echo "  Endpoint: https://<tu-worker>.workers.dev/v1/responses   (la URL de arriba + /v1/responses)"
echo "  API key:  $AGENT_KEY"
echo "Guárdala en tu gestor de contraseñas; no se vuelve a mostrar."
