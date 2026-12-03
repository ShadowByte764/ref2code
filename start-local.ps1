$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
    $runtime = Join-Path $PSScriptRoot '.tools/ollama/ollama.exe'
    $models = Join-Path $PSScriptRoot '.tools/ollama-models'
    if (!(Test-Path -LiteralPath $runtime) -or !(Test-Path -LiteralPath $models)) {
        throw 'Portable Ollama is missing from .tools. Use the standard setup in README.md.'
    }
    try { $null = Invoke-RestMethod 'http://127.0.0.1:11434/api/tags' -TimeoutSec 2 }
    catch {
        $env:OLLAMA_HOST = '127.0.0.1:11434'
        $env:OLLAMA_MODELS = $models
        $env:OLLAMA_NO_CLOUD = '1'
        Start-Process -FilePath $runtime -ArgumentList 'serve' -WindowStyle Hidden
    }
    node --env-file-if-exists=.env server.mjs
} finally {
    Pop-Location
}
