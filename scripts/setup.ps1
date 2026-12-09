# Primer despliegue desde Windows (PowerShell). Equivalente a scripts/setup.sh.
# Requiere: Node 20+, `npm install` y `npx wrangler login` (una vez).
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")

$toml = Get-Content wrangler.toml -Raw
if ($toml -match "REEMPLAZA_CON_EL_ID_DE_TU_KV") {
  Write-Host "== Creando KV namespace RESPONSES..."
  $out = (npx wrangler kv namespace create RESPONSES 2>&1 | Out-String)
  Write-Host $out
  $m = [regex]::Match($out, "[0-9a-f]{32}")
  if (-not $m.Success) { throw "No pude leer el id del KV; pegalo a mano en wrangler.toml" }
  [System.IO.File]::WriteAllText((Resolve-Path wrangler.toml), $toml.Replace("REEMPLAZA_CON_EL_ID_DE_TU_KV", $m.Value))
  Write-Host "KV configurado: $($m.Value)"
}

Write-Host "== Secret GEMINI_API_KEY (pegala cuando te la pida)"
npx wrangler secret put GEMINI_API_KEY

$bytes = New-Object byte[] 24
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$agentKey = "cv_" + (($bytes | ForEach-Object { $_.ToString("x2") }) -join "")
$tmp = [System.IO.Path]::GetTempFileName()
[System.IO.File]::WriteAllText($tmp, "{`"AGENT_API_KEY`":`"$agentKey`"}")
Write-Host "== Secret AGENT_API_KEY (generada automaticamente)"
npx wrangler secret bulk $tmp
Remove-Item $tmp

Write-Host "== Desplegando..."
npx wrangler deploy

Write-Host ""
Write-Host "Listo. Registra en la plataforma del reto:"
Write-Host "  Endpoint: https://<tu-worker>.workers.dev/v1/responses   (la URL de arriba + /v1/responses)"
Write-Host "  API key:  $agentKey"
Write-Host "Guardala en tu gestor de contrasenas; no se vuelve a mostrar."
