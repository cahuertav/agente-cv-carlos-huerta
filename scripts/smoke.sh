#!/usr/bin/env bash
# Prueba rápida del endpoint desplegado: health, respuesta JSON, streaming y multi-turno.
# Uso: AGENT_URL=https://... AGENT_API_KEY=... bash scripts/smoke.sh
set -euo pipefail

URL="${AGENT_URL:-http://localhost:8787}"
AUTH=()
[[ -n "${AGENT_API_KEY:-}" ]] && AUTH=(-H "Authorization: Bearer ${AGENT_API_KEY}")

echo "== GET /health"
curl -fsS "$URL/health"; echo

echo -e "\n== POST /v1/responses (JSON)"
FIRST=$(curl -fsS "$URL/v1/responses" "${AUTH[@]}" -H "Content-Type: application/json" \
  -d '{"model":"carlos-cv-agent","input":"¿Quién es Carlos y a qué se dedica?"}')
echo "$FIRST" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);console.log(r.status, "|", r.output.map(o=>o.content?.map(c=>c.text).join("")).join(""))})'
ID=$(echo "$FIRST" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).id))')

echo -e "\n== Multi-turno con previous_response_id=$ID"
curl -fsS "$URL/v1/responses" "${AUTH[@]}" -H "Content-Type: application/json" \
  -d "{\"model\":\"carlos-cv-agent\",\"previous_response_id\":\"$ID\",\"input\":\"¿Y qué estudió?\"}" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);console.log(r.status, "|", r.output.map(o=>o.content?.map(c=>c.text).join("")).join(""))})'

echo -e "\n== Streaming (eventos SSE)"
curl -fsSN "$URL/v1/responses" "${AUTH[@]}" -H "Content-Type: application/json" \
  -d '{"model":"carlos-cv-agent","input":"En una frase: ¿qué reconocimiento obtuvo?","stream":true}' \
  | grep '^event:' | sort | uniq -c

echo -e "\nOK"
