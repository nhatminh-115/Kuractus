[CmdletBinding()]
param(
    [string]$ApiBaseUrl = "http://127.0.0.1:17890",
    [string]$AppExePath = (Join-Path $env:LOCALAPPDATA "Kuractus\kuractus-desktop.exe"),
    [string]$DataDirectory = (Join-Path $env:LOCALAPPDATA "Kuractus"),
    [string]$ArtifactZip,
    [string]$ExpectedArtifactSha256,
    [string]$BackupPath,
    [string]$OutputDirectory = (Join-Path $env:TEMP "kuractus-desktop-dogfood")
)

$ErrorActionPreference = "Stop"
$startedAt = Get-Date
$stamp = $startedAt.ToString("yyyyMMdd-HHmmss")
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$logPath = Join-Path $OutputDirectory "snapshot-$stamp.log"
$jsonPath = Join-Path $OutputDirectory "snapshot-$stamp.json"
$lines = [System.Collections.Generic.List[string]]::new()
$snapshotChecks = [System.Collections.Generic.List[object]]::new()
$checks = [System.Collections.Generic.List[object]]::new()
$apiUri = [uri]$ApiBaseUrl
if (-not $apiUri.IsLoopback -or $apiUri.Scheme -ne "http") {
    throw "The Desktop snapshot requires a loopback HTTP API URL."
}

function Add-Check {
    param(
        [string]$Name,
        [string]$Status,
        [string]$Evidence,
        [string]$Blocker = ""
    )
    $checks.Add([pscustomobject]@{
        name = $Name
        status = $Status
        evidence = $Evidence
        blocker = $Blocker
    })
    $suffix = if ($Blocker) { " blocker=$Blocker" } else { "" }
    $lines.Add("[$Status] $Name :: $Evidence$suffix")
}

function Add-ReadOnlySnapshot {
    param([string]$Name, [string]$Status, [string]$Evidence)
    $snapshotChecks.Add([pscustomobject]@{
        name = $Name
        status = $Status
        evidence = $Evidence
    })
    $lines.Add("[$Status] $Name :: $Evidence")
}

$appFile = $null
$appVersion = $null
if (Test-Path -LiteralPath $AppExePath -PathType Leaf) {
    $appFile = Get-Item -LiteralPath $AppExePath
    $appVersion = $appFile.VersionInfo.ProductVersion
    Add-ReadOnlySnapshot "installed_app" "PASS" "Kuractus executable exists; productVersion=$appVersion"
} else {
    Add-ReadOnlySnapshot "installed_app" "FAIL" "Kuractus executable not found at the configured per-user install path"
}

$appProcesses = @()
try {
    $appProcesses = @(Get-Process -Name "aura-desktop", "kuractus-desktop" -ErrorAction SilentlyContinue | ForEach-Object {
        [pscustomobject]@{ processId = $_.Id; processName = $_.ProcessName }
    })
    $processEvidence = if ($appProcesses.Count) {
        "running process IDs=$(@($appProcesses | ForEach-Object processId) -join ',')"
    } else {
        "no Kuractus desktop process is running"
    }
    Add-ReadOnlySnapshot "app_process" $(if ($appProcesses.Count) { "PASS" } else { "NOT TESTED" }) $processEvidence
} catch {
    Add-ReadOnlySnapshot "app_process" "UNAVAILABLE" "process metadata could not be read: $($_.Exception.GetType().Name)"
}

$apiReady = $false
$apiEvidence = ""
try {
    $health = Invoke-RestMethod -Uri "$($ApiBaseUrl.TrimEnd('/'))/ready" -TimeoutSec 5
    $database = [string]$health.checks.database
    $checkpointer = [string]$health.checks.checkpointer
    $apiReady = ($health.status -eq "ready" -and $database -eq "healthy" -and $checkpointer -eq "healthy")
    $apiEvidence = "status=$($health.status); database=$database; checkpointer=$checkpointer"
    Add-ReadOnlySnapshot "api_ready" $(if ($apiReady) { "PASS" } else { "FAIL" }) $apiEvidence
} catch {
    $apiEvidence = "request failed: $($_.Exception.GetType().Name)"
    Add-ReadOnlySnapshot "api_ready" "FAIL" $apiEvidence
}

$dbFile = Test-Path -LiteralPath (Join-Path $DataDirectory "kuractus.sqlite3") -PathType Leaf
$checkpointFile = Test-Path -LiteralPath (Join-Path $DataDirectory "checkpoints\aura_checkpoints.db") -PathType Leaf
Add-ReadOnlySnapshot "sqlite_storage" $(if ($dbFile -and $checkpointFile) { "PASS" } else { "UNAVAILABLE" }) "applicationDatabase=$dbFile; checkpointDatabase=$checkpointFile"

$listeners = @()
$listenerQueryAvailable = $false
try {
    $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.LocalPort -eq $apiUri.Port } | ForEach-Object {
        [pscustomobject]@{ localAddress = $_.LocalAddress; localPort = $_.LocalPort; processId = $_.OwningProcess }
    })
    $listenerQueryAvailable = $true
    $listenerEvidence = if ($listeners.Count) {
        ($listeners | ForEach-Object { "$($_.localAddress):$($_.localPort)/pid=$($_.processId)" }) -join "; "
    } else {
        "no Kuractus API listener on port $($apiUri.Port)"
    }
    Add-ReadOnlySnapshot "kuractus_port_listeners" "PASS" $listenerEvidence
} catch {
    Add-ReadOnlySnapshot "kuractus_port_listeners" "UNAVAILABLE" "listener metadata could not be read: $($_.Exception.GetType().Name)"
}

if ($ArtifactZip) {
    try {
        $artifactHash = (Get-FileHash -LiteralPath $ArtifactZip -Algorithm SHA256).Hash
        $hashMatches = -not $ExpectedArtifactSha256 -or $artifactHash.Equals($ExpectedArtifactSha256.Replace(" ", ""), [StringComparison]::OrdinalIgnoreCase)
        Add-ReadOnlySnapshot "artifact_sha256" $(if ($hashMatches) { "PASS" } else { "FAIL" }) "sha256=$artifactHash; expected supplied=$([bool]$ExpectedArtifactSha256)"
    } catch {
        Add-ReadOnlySnapshot "artifact_sha256" "FAIL" "artifact hash could not be read: $($_.Exception.GetType().Name)"
    }
}

$backupStructure = "NOT TESTED"
if ($BackupPath) {
    try {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive = [System.IO.Compression.ZipFile]::OpenRead($BackupPath)
        try {
            $entryNames = @($archive.Entries | ForEach-Object FullName)
            $manifestEntry = $archive.GetEntry("manifest.json")
            $databaseEntry = $archive.GetEntry("database/kuractus.sqlite3")
            $checkpointEntry = $archive.GetEntry("database/aura_checkpoints.db")
            $unsafeNames = @($entryNames | Where-Object { $_ -match '(?i)(^|/)(credentials?|\.env|api[_-]?token|provider[_-]?key)(/|$|\.)' })
            $manifestValid = $false
            if ($manifestEntry -and $manifestEntry.Length -le 2MB) {
                $reader = [System.IO.StreamReader]::new($manifestEntry.Open())
                try { $manifest = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
                $manifestValid = ($manifest.format -eq "kuractus-desktop-backup" -and $manifest.backup_format_version -in @(2, 3))
            }
            $backupStructure = if ($manifestValid -and $databaseEntry -and $checkpointEntry -and $unsafeNames.Count -eq 0) { "PASS" } else { "FAIL" }
            Add-ReadOnlySnapshot "backup_archive_structure" $backupStructure "manifestValid=$manifestValid; appDb=$([bool]$databaseEntry); checkpointDb=$([bool]$checkpointEntry); forbiddenEntryNames=$($unsafeNames.Count); memberCount=$($entryNames.Count)"
        } finally {
            $archive.Dispose()
        }
    } catch {
        $backupStructure = "FAIL"
        Add-ReadOnlySnapshot "backup_archive" "FAIL" "archive verification failed: $($_.Exception.GetType().Name)"
    }
}

$loopbackOnly = $false
if ($listenerQueryAvailable -and $listeners.Count) {
    $loopbackOnly = @($listeners | Where-Object { $_.localAddress -notin @("127.0.0.1", "::1") }).Count -eq 0
}

Add-Check "D1 fresh install and runtime" "NOT VERIFIED" "installedApp=$([bool]$appFile); processCount=$($appProcesses.Count); $apiEvidence" "fresh install and first launch require an isolated Windows profile"
Add-Check "D2 tray, quit, relaunch, persistence" "NOT VERIFIED" "read-only process snapshot collected" "requires an isolated Windows UI session"
Add-Check "D3 connected folder and selected file flow" "NOT VERIFIED" "file interaction requires an installed UI session" "use a disposable folder and select text in the installed UI"
Add-Check "D4 Windows notifications" "NOT VERIFIED" "notification delivery requires an interactive Windows session" "enable notifications in an isolated Windows profile"
Add-Check "D5 failure recovery" "NOT VERIFIED" "read-only API and SQLite snapshot collected" "inject a port conflict or sidecar failure in an isolated profile"
Add-Check "D6 backup and restore" "NOT VERIFIED" "backup structure=$backupStructure" "restore into a second isolated profile and compare the data"
$d7Status = if ($listenerQueryAvailable -and $listeners.Count -and -not $loopbackOnly) { "FAIL" } else { "NOT VERIFIED" }
Add-Check "D7 security and loopback" $d7Status "listenerQueryAvailable=$listenerQueryAvailable; listenerCount=$($listeners.Count); loopbackOnly=$loopbackOnly" "loopback snapshot is limited to running listeners; full filesystem, renderer, and credential verification is separate"

$finishedAt = Get-Date
$report = [pscustomobject]@{
    schemaVersion = 2
    startedAt = $startedAt.ToString("o")
    finishedAt = $finishedAt.ToString("o")
    appVersion = $appVersion
    apiReady = $apiReady
    sqliteDatabasePresent = $dbFile
    checkpointDatabasePresent = $checkpointFile
    listeners = $listeners
    snapshotChecks = $snapshotChecks
    checks = $checks
    logPath = $logPath
}
$report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $jsonPath -Encoding utf8
$lines | Set-Content -LiteralPath $logPath -Encoding utf8
Write-Output "Report: $jsonPath"
Write-Output "Log: $logPath"
Write-Output ($checks | ForEach-Object { "[$($_.status)] $($_.name)" })
