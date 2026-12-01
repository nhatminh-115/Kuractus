# Kuractus Windows Desktop acceptance

Run the native scenarios in a disposable Windows profile or VM. Use synthetic
workspace files and test credentials. Keep a record of the commit SHA, installer
SHA-256, Windows build, test method and screenshots or logs for each completed
scenario. Launching the installer and testing window, tray, notification or
recovery behavior requires the isolated profile.

## Automated evidence

- The Linux `CI` workflow exercises the API, browser and supported server and
  sandbox backend. The `Windows Desktop` workflow packages the native installer.
- The frozen sidecar smoke test upgrades isolated SQLite files, checks the
  shutdown route, ranks real multilingual embeddings, and closes and reopens the
  checkpoint store.
- The pytest Desktop suite exercises versioned archives, checksum failures,
  SQLite recovery, imported Library bytes, restored MCP configuration, stale
  embedding replacement, and the bearer boundary. Rust and Vitest cover native
  path validation and the renderer controls.
- The read-only snapshot records the executable, processes, API listener and
  health, presence of the SQLite files, and optional artifact and archive
  structure. An archive structure check and installer build are partial
  evidence for the acceptance scenarios.

```powershell
./desktop/scripts/Get-KuractusDesktopSnapshot.ps1
```

Pass a CI artifact and backup archive to record their details in the snapshot.

```powershell
./desktop/scripts/Get-KuractusDesktopSnapshot.ps1 `
  -ArtifactZip .\kuractus-desktop-windows.zip `
  -ExpectedArtifactSha256 <sha256> `
  -BackupPath .\kuractus.aurabackup
```

The script writes JSON and text under `%TEMP%\kuractus-desktop-dogfood`.
It only reads the backup's manifest and archive member metadata.

## D1–D7 evidence matrix

As of 2026-11-30, the isolated interactive scenarios below are **NOT VERIFIED**.
Run each against the intended installer commit. Retain the automated checks above
as supporting evidence for the steps they exercise.

| ID | Status | Isolated Windows scenario | Evidence to retain |
| --- | --- | --- | --- |
| D1 | NOT VERIFIED | Verify the installer checksum, install per user on a machine without Docker, launch from Start and reach Ready. Open a real conversation. | Installer hash, Start window and Ready snapshot showing both SQLite files |
| D2 | NOT VERIFIED | Close the window to tray, reopen from tray, quit fully, confirm the sidecar exits, and relaunch with the same project and conversation. | Process IDs and screenshots before quit and after relaunch |
| D3 | NOT VERIFIED | Connect a disposable folder, verify metadata-only indexing, explicitly open one file and send selected text. Import another file and verify its Library copy survives relaunch. | Folder access and run provenance with content omitted |
| D4 | NOT VERIFIED | Enable notifications and trigger an approval, success and failure. Disable notifications and repeat one event. | Generic OS toasts and evidence of the disabled state |
| D5 | NOT VERIFIED | Occupy the API port, clear the conflict, then stop the test sidecar unexpectedly. Verify a restart recovers the SQLite store and handles a pending decision. | Error messages, health response and recovered run ID |
| D6 | NOT VERIFIED | Create an archive with a project, Library file, checkpoint and MCP config. Restore in a clean profile and compare records and file hashes. Try a corrupted archive, then verify the existing workspace. | Archive SHA-256, before/after records and MCP review copy |
| D7 | NOT VERIFIED | Check loopback binding, failed unauthenticated calls, Windows Credential Manager, allowed paths, private Library context and blocked cloud routing. | Readiness snapshot, permission results and sanitized run trace |

A version 2 SQLite archive can be restored. On a fresh machine, an old Library
reference without its IndexedDB copy asks for the original file. Use the legacy
PostgreSQL migration procedure for a version 1 archive.
