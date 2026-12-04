# Deploys the noor Neon Function.
# Shared AI provider keys come from %USERPROFILE%\.secrets\ai-keys.env (one file for every project, outside any repo);
# project secrets (JWT_SECRET, Google OAuth) come from .env.local here. Keys are uploaded to Neon with the function.
#   npm run deploy        -> deploy
#   npm run deploy:plan   -> dry run (shows what would change)
param([switch]$Plan)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$shared = Join-Path $env:USERPROFILE '.secrets\ai-keys.env'
$loaded = @()
if (Test-Path $shared) {
  foreach ($line in Get-Content $shared -Encoding UTF8) {
    if ($line -match '^\s*([A-Z_][A-Z0-9_]*)\s*=(.*)$') {
      $name = $Matches[1]; $value = $Matches[2].Trim().Trim('"').Trim("'")
      if ($value) { Set-Item -Path "env:$name" -Value $value; $loaded += $name }
    }
  }
  Write-Host ("Shared keys loaded: " + $(if ($loaded.Count) { $loaded -join ', ' } else { 'none yet' }))
} else {
  Write-Host "No shared keys file at $shared (only .env.local is used)"
}

if ($Plan) { neon config plan --env .env.local } else { neon deploy --env .env.local }
exit $LASTEXITCODE
