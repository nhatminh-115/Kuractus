$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location -LiteralPath $RepoRoot

$OutputDirectory = Join-Path $RepoRoot 'desktop\src-tauri\binaries'
$AlembicConfig = (Join-Path $RepoRoot 'alembic.ini') + ';.'
$Migrations = (Join-Path $RepoRoot 'migrations') + ';migrations'
$TempRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:TEMP }
$WorkDirectory = Join-Path $TempRoot 'kuractus-sidecar-pyinstaller'
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
New-Item -ItemType Directory -Force -Path $WorkDirectory | Out-Null
python -m desktop.prepare_embedding_model
if ($LASTEXITCODE -ne 0) { throw "Could not prepare the verified local embedding model." }

$Arguments = @(
    '-m', 'PyInstaller',
    '--noconfirm', '--clean', '--onefile', '--console',
    '--name', 'kuractus-api',
    '--distpath', $OutputDirectory,
    '--workpath', $WorkDirectory,
    '--specpath', $WorkDirectory,
    '--collect-all', 'app',
    '--collect-all', 'langgraph',
    '--collect-all', 'langchain_core',
    '--collect-all', 'sqlalchemy',
    '--collect-all', 'alembic',
    '--collect-all', 'asyncpg',
    '--collect-all', 'uvicorn',
    '--collect-submodules', 'mcp.client',
    '--collect-submodules', 'mcp.shared',
    '--collect-submodules', 'mcp.os',
    '--collect-all', 'pydantic',
    '--collect-all', 'onnxruntime',
    '--hidden-import', 'app.api.routes.desktop',
    '--hidden-import', 'desktop.data_backup',
    '--hidden-import', 'desktop.legacy_migration',
    '--hidden-import', 'desktop.sqlite_migrations',
    '--add-data', $AlembicConfig,
    '--add-data', $Migrations,
    'desktop\sidecar_entry.py'
)

python @Arguments
if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed with exit code $LASTEXITCODE" }
