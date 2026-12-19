use keyring::Entry;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;

const SERVICE_NAME: &str = "com.aura.personal.desktop";
const TAVILY_SECRET_KEY: &str = "tavily_api_key";
const API_PORT: u16 = 17890;
const COMPOSE_PROJECT: &str = "aura-desktop";
const LEGACY_POSTGRES_VOLUME: &str = "aura_desktop_postgres_data";
const LEGACY_POSTGRES_PASSWORD_ENV: &str = "AURA_DESKTOP_POSTGRES_PASSWORD";
const APPLICATION_VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_RUNTIME_LOG_BYTES: u64 = 1024 * 1024;
const RUNTIME_LOG_BACKUPS: usize = 3;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimePhase {
    Stopped,
    Starting,
    Ready,
    Reconnecting,
    Degraded,
    Stopping,
    Error,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeSnapshot {
    pub phase: RuntimePhase,
    pub message: String,
    pub api_url: String,
    pub legacy_data_detected: bool,
    pub legacy_import_completed: bool,
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub global_shortcut: String,
    pub close_to_tray: bool,
    pub autostart: bool,
    pub notifications: bool,
    pub research_mode: String,
    pub has_provider_key: bool,
    pub web_search_enabled: bool,
    pub has_tavily_key: bool,
    pub provider_connections: Vec<ProviderConnectionStatus>,
    pub active_provider_connection_id: Option<String>,
    pub logs: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConnection {
    pub id: String,
    pub name: String,
    #[serde(default = "default_provider_type")]
    pub provider_type: String,
    pub base_url: String,
    pub model: String,
}

fn default_provider_type() -> String {
    "openai".into()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConnectionStatus {
    pub id: String,
    pub name: String,
    pub provider_type: String,
    pub base_url: String,
    pub model: String,
    pub has_api_key: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct DesktopPreferences {
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub close_to_tray: bool,
    pub autostart: bool,
    pub notifications: bool,
    pub research_mode: String,
    pub global_shortcut: String,
    pub web_search_enabled: bool,
    #[serde(default)]
    pub provider_connections: Vec<ProviderConnection>,
    #[serde(default)]
    pub active_provider_connection_id: Option<String>,
}

impl Default for DesktopPreferences {
    fn default() -> Self {
        Self {
            provider: "unconfigured".into(),
            base_url: String::new(),
            model: String::new(),
            close_to_tray: true,
            autostart: false,
            notifications: false,
            research_mode: "offline".into(),
            web_search_enabled: false,
            global_shortcut: "CommandOrControl+Alt+A".into(),
            provider_connections: Vec::new(),
            active_provider_connection_id: None,
        }
    }
}

struct RuntimeInner {
    phase: RuntimePhase,
    message: String,
    legacy_data_detected: bool,
    legacy_import_completed: bool,
    storage_migration_report_logged: bool,
    supervisor_expected: bool,
    missed_readiness_probes: u8,
    child: Option<Child>,
    api_token: Option<String>,
    #[cfg(windows)]
    child_job: Option<std::os::windows::io::OwnedHandle>,
    logs: VecDeque<String>,
    diagnostic_log_path: Option<PathBuf>,
    preferences: DesktopPreferences,
}

#[derive(Clone)]
pub struct DesktopRuntime(Arc<Mutex<RuntimeInner>>, Arc<Mutex<()>>);

impl Default for DesktopRuntime {
    fn default() -> Self {
        Self(
            Arc::new(Mutex::new(RuntimeInner {
                phase: RuntimePhase::Stopped,
                message: "Kuractus Desktop is stopped.".into(),
                legacy_data_detected: false,
                legacy_import_completed: false,
                storage_migration_report_logged: false,
                supervisor_expected: false,
                missed_readiness_probes: 0,
                child: None,
                api_token: None,
                #[cfg(windows)]
                child_job: None,
                logs: VecDeque::with_capacity(200),
                diagnostic_log_path: None,
                preferences: DesktopPreferences::default(),
            })),
            Arc::new(Mutex::new(())),
        )
    }
}

impl DesktopRuntime {
    fn lock_runtime_operation(&self) -> MutexGuard<'_, ()> {
        self.1
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn entry(key: &str) -> Result<Entry, String> {
        Entry::new(SERVICE_NAME, key)
            .map_err(|error| format!("Windows Credential Manager: {error}"))
    }

    fn api_token_with(
        &self,
        load: impl FnOnce() -> Result<String, String>,
    ) -> Result<String, String> {
        let mut inner = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(token) = inner.api_token.as_ref() {
            return Ok(token.clone());
        }
        let token = load()?;
        inner.api_token = Some(token.clone());
        Ok(token)
    }

    fn api_token(&self) -> Result<String, String> {
        self.api_token_with(|| Self::ensure_secret("api_token"))
    }

    fn ensure_secret(key: &str) -> Result<String, String> {
        let entry = Self::entry(key)?;
        match entry.get_password() {
            Ok(secret) if !secret.is_empty() => Ok(secret),
            Ok(_) | Err(keyring::Error::NoEntry) => {
                let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
                entry
                    .set_password(&secret)
                    .map_err(|error| format!("Could not store a desktop credential: {error}"))?;
                Ok(secret)
            }
            Err(error) => Err(format!("Could not read a desktop credential: {error}")),
        }
    }

    fn read_secret(key: &str) -> Result<Option<String>, String> {
        match Self::entry(key)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(format!("Could not read a desktop credential: {error}")),
        }
    }

    fn provider_secret_key(connection_id: Option<&str>) -> String {
        match connection_id {
            Some("legacy") | None => "provider_api_key".into(),
            Some(id) => format!("provider_api_key_{id}"),
        }
    }

    fn provider_connections_for(preferences: &DesktopPreferences) -> Vec<ProviderConnection> {
        if !preferences.provider_connections.is_empty() {
            let mut connections = preferences.provider_connections.clone();
            let active_id = preferences
                .active_provider_connection_id
                .as_deref()
                .unwrap_or("legacy");
            if matches!(
                preferences.provider.as_str(),
                "openai" | "anthropic" | "gemini" | "deepseek" | "local"
            ) && !connections
                .iter()
                .any(|connection| connection.id == active_id)
            {
                connections.push(ProviderConnection {
                    id: active_id.into(),
                    name: "OpenAI-compatible API".into(),
                    provider_type: preferences.provider.clone(),
                    base_url: preferences.base_url.clone(),
                    model: preferences.model.clone(),
                });
            }
            return connections;
        }
        if matches!(
            preferences.provider.as_str(),
            "openai" | "anthropic" | "gemini" | "deepseek" | "local"
        ) {
            return vec![ProviderConnection {
                id: "legacy".into(),
                name: "OpenAI-compatible API".into(),
                provider_type: preferences.provider.clone(),
                base_url: preferences.base_url.clone(),
                model: preferences.model.clone(),
            }];
        }
        Vec::new()
    }

    fn active_provider_key(preferences: &DesktopPreferences) -> Result<String, String> {
        let secret_key =
            Self::provider_secret_key(preferences.active_provider_connection_id.as_deref());
        Ok(Self::read_secret(&secret_key)?
            .map(|value| value.trim().to_owned())
            .unwrap_or_default())
    }

    fn windows_data_dir(app: &AppHandle, variable: &str, legacy: bool) -> Result<PathBuf, String> {
        if let Some(root) = std::env::var_os(variable) {
            return Ok(PathBuf::from(root).join(if legacy { "AURA" } else { "Kuractus" }));
        }
        let app_directory = if variable == "APPDATA" {
            app.path()
                .app_config_dir()
                .map_err(|error| error.to_string())?
        } else {
            app.path()
                .app_local_data_dir()
                .map_err(|error| error.to_string())?
        };
        let parent = app_directory.parent().unwrap_or(&app_directory);
        Ok(parent.join(if legacy { "AURA" } else { "Kuractus" }))
    }

    pub fn kuractus_config_dir(app: &AppHandle) -> Result<PathBuf, String> {
        Self::windows_data_dir(app, "APPDATA", false)
    }

    pub fn kuractus_local_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
        Self::windows_data_dir(app, "LOCALAPPDATA", false)
    }

    fn legacy_config_dir(app: &AppHandle) -> Result<PathBuf, String> {
        Self::windows_data_dir(app, "APPDATA", true)
    }

    fn legacy_local_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
        Self::windows_data_dir(app, "LOCALAPPDATA", true)
    }

    pub fn initialize_storage_namespace(&self, app: &AppHandle) -> Result<(), String> {
        let local = Self::kuractus_local_data_dir(app)?;
        let config = Self::kuractus_config_dir(app)?;
        let legacy_local = Self::legacy_local_data_dir(app)?;
        let legacy_config = Self::legacy_config_dir(app)?;
        {
            let mut inner = self
                .0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            inner.diagnostic_log_path = Some(local.join("logs").join("runtime.log"));
        }
        let report = match crate::storage_migration::migrate_legacy_storage(
            &legacy_local,
            &local,
            &legacy_config,
            &config,
        ) {
            Ok(report) => report,
            Err(message) => {
                self.set_phase(RuntimePhase::Error, message.clone());
                self.log(message.clone());
                return Err(message);
            }
        };
        let import_report = local
            .join("migration-reports")
            .join("legacy-postgresql-import.json");
        let import_complete = std::fs::read(import_report)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            .is_some_and(|value| {
                value.get("status").and_then(serde_json::Value::as_str) == Some("complete")
                    || (value.get("format").and_then(serde_json::Value::as_str)
                        == Some("kuractus-legacy-import-report")
                        && value
                            .get("sqlite_integrity")
                            .and_then(serde_json::Value::as_str)
                            == Some("ok")
                        && value
                            .get("foreign_key_violations")
                            .and_then(serde_json::Value::as_u64)
                            == Some(0))
            });
        let log_storage_report = {
            let mut inner = self
                .0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            inner.legacy_import_completed = import_complete;
            let should_log = !inner.storage_migration_report_logged;
            inner.storage_migration_report_logged = true;
            should_log
        };
        if !local.join("kuractus.sqlite3").exists() && !import_complete {
            let has_legacy_evidence = Self::has_legacy_migration_evidence(&local, &config)?;
            if has_legacy_evidence {
                let mut inner = self
                    .0
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                inner.legacy_data_detected = true;
                inner.supervisor_expected = false;
                inner.phase = RuntimePhase::Degraded;
                inner.message = "Existing AURA data or legacy PostgreSQL credentials were found, but the Kuractus SQLite database is missing. Normal startup is paused to protect your conversations and memories. Choose Import existing data to copy the PostgreSQL data into SQLite; the original Docker volume and AURA files are retained.".into();
            }
        }
        if log_storage_report && report.copied_files > 0 {
            self.log(format!(
                "Copied and verified {} legacy AURA file(s) into Kuractus storage; original files were retained.",
                report.verified_files
            ));
        }
        if log_storage_report && !report.skipped_objects.is_empty() {
            self.log(format!(
                "Skipped {} legacy application resource(s), executable(s), or unsupported item(s) during storage migration.",
                report.skipped_objects.len()
            ));
        }
        Ok(())
    }

    fn has_legacy_migration_evidence(local: &Path, config: &Path) -> Result<bool, String> {
        let has_entries = |path: &Path| {
            std::fs::read_dir(path)
                .ok()
                .is_some_and(|mut entries| entries.next().is_some())
        };
        let has_legacy_credential =
            Self::read_secret("postgres_password")?.is_some_and(|value| !value.is_empty());
        Ok(has_entries(&local.join("workspace"))
            || has_entries(&local.join("checkpoints"))
            || std::fs::read_dir(config).ok().is_some_and(|entries| {
                entries.filter_map(Result::ok).any(|entry| {
                    !matches!(
                        entry.file_name().to_string_lossy().as_ref(),
                        "desktop-storage.json" | "desktop-storage.initializing"
                    )
                })
            })
            || has_legacy_credential)
    }

    fn preference_path(app: &AppHandle) -> Result<PathBuf, String> {
        Ok(Self::kuractus_config_dir(app)?.join("desktop-preferences.json"))
    }

    pub fn load_preferences(app: &AppHandle) -> DesktopPreferences {
        let Ok(path) = Self::preference_path(app) else {
            return DesktopPreferences::default();
        };
        std::fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn save_preferences(app: &AppHandle, preferences: &DesktopPreferences) -> Result<(), String> {
        let path = Self::preference_path(app)?;
        std::fs::create_dir_all(path.parent().expect("preference path has a parent"))
            .map_err(|error| error.to_string())?;
        let temporary = path.with_extension("json.tmp");
        let bytes = serde_json::to_vec_pretty(preferences).map_err(|error| error.to_string())?;
        std::fs::write(&temporary, bytes).map_err(|error| error.to_string())?;
        std::fs::rename(&temporary, &path).map_err(|error| error.to_string())
    }

    pub fn snapshot(&self) -> RuntimeSnapshot {
        let inner = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let preferences = &inner.preferences;
        let provider_connections = Self::provider_connections_for(preferences)
            .into_iter()
            .map(|connection| ProviderConnectionStatus {
                has_api_key: Self::read_secret(&Self::provider_secret_key(Some(&connection.id)))
                    .ok()
                    .flatten()
                    .is_some(),
                id: connection.id,
                name: connection.name,
                provider_type: connection.provider_type,
                base_url: connection.base_url,
                model: connection.model,
            })
            .collect();
        let active_provider_connection_id = preferences
            .active_provider_connection_id
            .clone()
            .or_else(|| {
                matches!(
                    preferences.provider.as_str(),
                    "openai" | "anthropic" | "gemini" | "deepseek" | "local"
                )
                .then(|| "legacy".into())
            });
        RuntimeSnapshot {
            phase: inner.phase.clone(),
            message: inner.message.clone(),
            api_url: format!("http://127.0.0.1:{API_PORT}"),
            legacy_data_detected: inner.legacy_data_detected,
            legacy_import_completed: inner.legacy_import_completed,
            provider: preferences.provider.clone(),
            base_url: preferences.base_url.clone(),
            model: preferences.model.clone(),
            global_shortcut: preferences.global_shortcut.clone(),
            close_to_tray: preferences.close_to_tray,
            autostart: preferences.autostart,
            notifications: preferences.notifications,
            research_mode: preferences.research_mode.clone(),
            has_provider_key: active_provider_connection_id
                .as_deref()
                .and_then(|id| {
                    Self::read_secret(&Self::provider_secret_key(Some(id)))
                        .ok()
                        .flatten()
                })
                .is_some(),
            web_search_enabled: preferences.web_search_enabled,
            has_tavily_key: Self::read_secret(TAVILY_SECRET_KEY)
                .ok()
                .flatten()
                .is_some_and(|key| !key.is_empty()),
            provider_connections,
            active_provider_connection_id,
            logs: inner.logs.iter().cloned().collect(),
        }
    }

    fn log(&self, message: impl Into<String>) {
        let mut inner = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if inner.logs.len() == 200 {
            inner.logs.pop_front();
        }
        let message = Self::redact_credentials(message.into(), &inner.preferences);
        let timestamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let line = format!("{timestamp} {message}");
        inner.logs.push_back(line.clone());
        let path = inner.diagnostic_log_path.clone();
        drop(inner);
        if let Some(path) = path {
            let _ = append_runtime_log(&path, &line);
        }
    }

    fn redact_credentials(message: String, preferences: &DesktopPreferences) -> String {
        let mut keys = vec![
            "api_token".to_owned(),
            "postgres_password".to_owned(),
            "provider_api_key".to_owned(),
            TAVILY_SECRET_KEY.to_owned(),
        ];
        keys.extend(
            preferences
                .provider_connections
                .iter()
                .map(|connection| Self::provider_secret_key(Some(&connection.id))),
        );
        if let Some(id) = preferences.active_provider_connection_id.as_deref() {
            keys.push(Self::provider_secret_key(Some(id)));
        }
        keys.sort();
        keys.dedup();
        let mut secrets = keys
            .iter()
            .filter_map(|key| Self::read_secret(key).ok().flatten())
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>();
        redact_secrets(message, secrets.drain(..))
    }

    fn mark_legacy_import_complete(&self) {
        let mut inner = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.legacy_data_detected = false;
        inner.legacy_import_completed = true;
        inner.supervisor_expected = false;
        inner.phase = RuntimePhase::Stopped;
        inner.message =
            "The legacy data was imported and verified. Start Kuractus to run from SQLite.".into();
    }

    fn set_phase(&self, phase: RuntimePhase, message: impl Into<String>) {
        let mut inner = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.phase = phase;
        inner.message = message.into();
        inner.missed_readiness_probes = 0;
    }

    fn set_legacy_data_detected(&self, detected: bool) {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .legacy_data_detected = detected;
    }

    fn settings(&self) -> DesktopPreferences {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .preferences
            .clone()
    }

    pub fn apply_preferences(&self, preferences: DesktopPreferences) {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .preferences = preferences;
    }

    fn child_alive(&self) -> bool {
        let mut inner = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner
            .child
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(None)))
    }

    pub fn refresh_health(&self) {
        // A probe may finish after the user asks to stop or restart. Serialize
        // it with those operations and skip overlapping status polls.
        let Ok(_operation) = self.1.try_lock() else {
            return;
        };
        let (child_state, supervisor_expected, migration_required) = {
            let mut inner = self
                .0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if !matches!(
                &inner.phase,
                RuntimePhase::Ready | RuntimePhase::Reconnecting | RuntimePhase::Degraded
            ) {
                return;
            }
            (
                inner.child.as_mut().map(|child| child.try_wait()),
                inner.supervisor_expected,
                inner.legacy_data_detected,
            )
        };

        if migration_required {
            return;
        }

        match child_state {
            None => {
                if supervisor_expected {
                    {
                        let mut inner = self
                            .0
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        inner.supervisor_expected = false;
                    }
                    self.set_phase(
                        RuntimePhase::Error,
                        "The Kuractus API process is no longer supervised. Restart the runtime to recover.",
                    );
                    self.log(
                        "The Kuractus API process handle was lost while the runtime was active.",
                    );
                }
            }
            Some(Err(error)) => self.set_phase(
                RuntimePhase::Degraded,
                format!("Could not verify the Kuractus API process: {error}"),
            ),
            Some(Ok(Some(exit))) => {
                {
                    let mut inner = self
                        .0
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    inner.child = None;
                    inner.supervisor_expected = false;
                    #[cfg(windows)]
                    {
                        inner.child_job = None;
                    }
                }
                let code = exit
                    .code()
                    .map(|value| value.to_string())
                    .unwrap_or_else(|| "unknown".into());
                let message = format!(
                    "The Kuractus API stopped unexpectedly (exit code {code}). Restart the runtime to recover."
                );
                self.set_phase(RuntimePhase::Error, message.clone());
                self.log(message);
            }
            Some(Ok(None)) => self.record_readiness(request_ready()),
        }
    }

    fn record_readiness(&self, result: Result<bool, String>) {
        let mut inner = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (phase, message) = match result {
            Ok(true) => (RuntimePhase::Ready, "Kuractus is ready. Your data stays on this PC."),
            Ok(false) => (
                RuntimePhase::Degraded,
                "The local API is responding, but its storage is unavailable. Kuractus will check again.",
            ),
            Err(_) => {
                inner.missed_readiness_probes = inner.missed_readiness_probes.saturating_add(1);
                if inner.missed_readiness_probes < 2 {
                    return;
                }
                (
                    RuntimePhase::Reconnecting,
                    "The local API process is still running. Kuractus is checking for a response.",
                )
            }
        };
        let changed = inner.phase != phase || inner.message != message;
        inner.phase = phase;
        inner.message = message.into();
        if result.is_ok() {
            inner.missed_readiness_probes = 0;
        }
        drop(inner);
        if changed {
            self.log(message);
        }
    }

    fn configure_web_search(
        &self,
        app: &AppHandle,
        enabled: bool,
        api_key: Option<String>,
        remove_key: bool,
    ) -> Result<RuntimeSnapshot, String> {
        let _operation = self.lock_runtime_operation();
        let new_key = api_key
            .as_deref()
            .map(str::trim)
            .filter(|key| !key.is_empty());
        if new_key
            .is_some_and(|key| key.len() > 4096 || !key.bytes().all(|byte| byte.is_ascii_graphic()))
        {
            return Err("Enter a valid Tavily API key.".into());
        }

        let credential = Self::entry(TAVILY_SECRET_KEY)?;
        let old_key = Self::read_secret(TAVILY_SECRET_KEY)?.filter(|key| !key.is_empty());
        let next_key = if remove_key {
            None
        } else {
            new_key.or(old_key.as_deref())
        };
        if enabled && next_key.is_none() {
            return Err("Add a Tavily API key before enabling Web Search.".into());
        }
        let mut preferences = self.settings();
        let key_changed = next_key != old_key.as_deref();
        let enabled_changed = enabled != preferences.web_search_enabled;
        if !enabled_changed && !key_changed {
            return Ok(self.snapshot());
        }

        // Stop before replacing or deleting the old credential, including when
        // a previous sidecar is degraded. A stopped runtime stays stopped.
        let restart = (preferences.web_search_enabled || enabled) && self.child_alive();
        if restart {
            self.stop_runtime()?;
        }

        preferences.web_search_enabled = enabled;
        let saved = (|| {
            if key_changed {
                write_tavily_credential(&credential, next_key)?;
            }
            if let Err(error) = Self::save_preferences(app, &preferences) {
                if key_changed {
                    write_tavily_credential(&credential, old_key.as_deref())?;
                }
                return Err(error);
            }
            self.apply_preferences(preferences);
            Ok(())
        })();
        if restart {
            let started = self.start_runtime(app);
            saved?;
            return started;
        }
        saved?;
        Ok(self.snapshot())
    }

    pub fn restart(&self, app: &AppHandle) -> Result<RuntimeSnapshot, String> {
        let _operation = self.lock_runtime_operation();
        if self.snapshot().legacy_data_detected {
            return Err(
                "Import the existing PostgreSQL data into SQLite before restarting the runtime."
                    .into(),
            );
        }
        self.stop_runtime()?;
        self.start_runtime(app)
    }

    pub fn start(&self, app: &AppHandle) -> Result<RuntimeSnapshot, String> {
        let _operation = self.lock_runtime_operation();
        self.start_runtime(app)
    }

    fn start_runtime(&self, app: &AppHandle) -> Result<RuntimeSnapshot, String> {
        if let Err(message) = self.initialize_storage_namespace(app) {
            return Err(message);
        }
        if self.snapshot().legacy_data_detected {
            return Err("Normal startup is paused because existing AURA data or a legacy PostgreSQL credential was found without the Kuractus SQLite database. Use Import existing data in Preferences first. The source volume and AURA files will be preserved.".into());
        }
        if self.child_alive() && matches!(self.snapshot().phase, RuntimePhase::Ready) {
            return Ok(self.snapshot());
        }
        if matches!(
            self.snapshot().phase,
            RuntimePhase::Starting | RuntimePhase::Stopping
        ) {
            return Ok(self.snapshot());
        }
        {
            let mut inner = self
                .0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(mut stale) = inner.child.take() {
                let _ = stale.kill();
                let _ = stale.wait();
            }
            inner.supervisor_expected = false;
            #[cfg(windows)]
            {
                inner.child_job = None;
            }
        }
        self.set_phase(RuntimePhase::Starting, "Preparing local SQLite storage…");
        if let Err(message) = ensure_loopback_port_available(API_PORT, "Kuractus API") {
            self.set_phase(RuntimePhase::Error, message.clone());
            self.log(message.clone());
            return Err(message);
        }
        let api_token = self.api_token()?;

        let resource_dir = app
            .path()
            .resource_dir()
            .map_err(|error| error.to_string())?;
        let local_data = Self::kuractus_local_data_dir(app)?;
        let workspace = local_data.join("workspace");
        let checkpoints = local_data.join("checkpoints");
        let configuration = Self::kuractus_config_dir(app)?;
        let database_path = local_data.join("kuractus.sqlite3");
        let storage_marker = configuration.join("desktop-storage.json");
        let initialization_marker = configuration.join("desktop-storage.initializing");
        if initialization_marker.exists() {
            let marker: serde_json::Value = serde_json::from_slice(
                &std::fs::read(&initialization_marker).map_err(|error| error.to_string())?,
            )
            .map_err(|_| {
                "Kuractus initialization marker is unreadable. Local data was left untouched."
                    .to_owned()
            })?;
            if marker.get("database").and_then(serde_json::Value::as_str) != Some("sqlite")
                || marker.get("state").and_then(serde_json::Value::as_str) != Some("initializing")
            {
                return Err(
                    "Kuractus initialization marker is invalid. Local data was left untouched."
                        .into(),
                );
            }
        }

        if !database_path.exists() {
            if storage_marker.exists() {
                let marker: serde_json::Value = serde_json::from_slice(
                    &std::fs::read(&storage_marker).map_err(|error| error.to_string())?,
                )
                .map_err(|_| {
                    "Kuractus storage marker is unreadable. Local data was left untouched."
                        .to_owned()
                })?;
                if marker.get("database").and_then(serde_json::Value::as_str) != Some("sqlite") {
                    let message = "A previous Kuractus database is missing. Refusing to create an empty database over its storage marker.";
                    self.set_phase(RuntimePhase::Error, message);
                    self.log(message);
                    return Err(message.into());
                }
                let message = "The Kuractus SQLite database is missing although this installation was initialized. Restore a backup before starting.";
                self.set_phase(RuntimePhase::Error, message);
                self.log(message);
                return Err(message.into());
            }
        }
        self.set_legacy_data_detected(false);

        for directory in [&workspace, &checkpoints, &configuration] {
            std::fs::create_dir_all(directory)
                .map_err(|error| format!("Could not prepare Kuractus data directory: {error}"))?;
        }
        if !database_path.exists() {
            write_initialization_marker(&initialization_marker)?;
        }
        let database_url = sqlite_database_url(&database_path);
        self.apply_preferences(Self::load_preferences(app));
        let settings = self.settings();
        let provider_key = Self::active_provider_key(&settings)?;
        let tavily_key = if settings.web_search_enabled {
            match Self::read_secret(TAVILY_SECRET_KEY) {
                Ok(key) => key,
                Err(message) => {
                    self.set_phase(RuntimePhase::Error, message.clone());
                    return Err(message);
                }
            }
        } else {
            None
        };
        let sidecar = resource_dir.join("kuractus-api.exe");
        if !sidecar.is_file() {
            let message = format!(
                "The packaged Kuractus runtime is missing: {}",
                sidecar.display()
            );
            self.set_phase(RuntimePhase::Error, message.clone());
            return Err(message);
        }
        let sidecar_env = |command: &mut Command| {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x08000000);
            }
            command
                .env("DESKTOP_MODE", "true")
                .env("AURA_API_TOKEN", api_token.as_str())
                .env("DATABASE_URL", &database_url)
                .env(
                    "CHECKPOINT_DB_PATH",
                    checkpoints.join("aura_checkpoints.db"),
                )
                .env("AURA_WORKSPACE_ROOT", &workspace)
                .env("MCP_CONFIG_PATH", configuration.join("mcp_servers.json"))
                .env("AURA_DESKTOP_CONFIG_DIR", &configuration)
                .env("AURA_DESKTOP_LOCAL_DATA_DIR", &local_data)
                .env(
                    "CORS_ALLOWED_ORIGINS",
                    "http://tauri.localhost,https://tauri.localhost,tauri://localhost",
                )
                .env("EMBEDDING_PROVIDER", "local")
                .env("LOCAL_EMBEDDING_MODEL_DIR", resource_dir.join("embedding"))
                .env("MODEL_PROVIDER", &settings.provider)
                .env(
                    "RESEARCH_PROVIDER_MODE",
                    if settings.research_mode == "live" {
                        "live"
                    } else {
                        "offline"
                    },
                );
            for prefix in ["OPENAI", "ANTHROPIC", "GEMINI", "DEEPSEEK", "LOCAL_MODEL"] {
                command.env(format!("{prefix}_API_KEY"), "");
            }
            let prefix = match settings.provider.as_str() {
                "openai" => Some("OPENAI"),
                "anthropic" => Some("ANTHROPIC"),
                "gemini" => Some("GEMINI"),
                "deepseek" => Some("DEEPSEEK"),
                "local" => Some("LOCAL_MODEL"),
                _ => None,
            };
            if let Some(prefix) = prefix {
                let model_key = if prefix == "LOCAL_MODEL" {
                    "LOCAL_MODEL_NAME".to_owned()
                } else {
                    format!("{prefix}_MODEL_NAME")
                };
                command
                    .env(format!("{prefix}_API_KEY"), provider_key.as_str())
                    .env(format!("{prefix}_BASE_URL"), &settings.base_url)
                    .env(model_key, &settings.model);
            }
        };
        let migration = Command::new(&sidecar);
        let mut migration = migration;
        sidecar_env(&mut migration);
        configure_web_search_env(&mut migration, None);
        let migration_output = migration
            .arg("--desktop-migrate")
            .output()
            .map_err(|error| format!("Could not run desktop database migrations: {error}"))?;
        if !migration_output.status.success() {
            let message = Self::redact_credentials(
                String::from_utf8_lossy(&migration_output.stderr)
                    .trim()
                    .to_owned(),
                &self.settings(),
            );
            self.set_phase(
                RuntimePhase::Error,
                format!("Database migration failed: {message}"),
            );
            self.log(format!("Database migration failed: {message}"));
            return Err(message);
        }
        for line in String::from_utf8_lossy(&migration_output.stdout).lines() {
            self.log(format!("Database migration: {line}"));
        }
        self.log("Database migrations are current.");
        write_sqlite_storage_marker(&storage_marker)?;
        let _ = std::fs::remove_file(&initialization_marker);

        let mut process = Command::new(&sidecar);
        sidecar_env(&mut process);
        configure_web_search_env(&mut process, tavily_key.as_deref());
        let process = process
            .args(["--desktop-serve", "--host", "127.0.0.1", "--port", "17890"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = process
            .spawn()
            .map_err(|error| format!("Could not start the Kuractus runtime: {error}"))?;
        capture_child_output(self.clone(), &mut child);
        #[cfg(windows)]
        let child_job = match create_kill_on_close_job(&child) {
            Ok(job) => job,
            Err(message) => {
                let _ = child.kill();
                let _ = child.wait();
                self.set_phase(RuntimePhase::Error, message.clone());
                self.log(message.clone());
                return Err(message);
            }
        };
        {
            let mut inner = self
                .0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            inner.child = Some(child);
            inner.supervisor_expected = true;
            #[cfg(windows)]
            {
                inner.child_job = Some(child_job);
            }
        }
        self.set_phase(
            RuntimePhase::Starting,
            "Waiting for the Kuractus API to become ready…",
        );
        match wait_until_ready(&self.0) {
            Ok(()) => {
                self.set_phase(
                    RuntimePhase::Ready,
                    "Kuractus is ready. Your data stays on this PC.",
                );
                self.log("Kuractus API and durable runtime are ready on loopback port 17890.");
                Ok(self.snapshot())
            }
            Err(message) => {
                self.set_phase(RuntimePhase::Error, message.clone());
                self.log(message.clone());
                Err(message)
            }
        }
    }

    pub fn run_sidecar_operation(
        &self,
        app: &AppHandle,
        operation: &str,
        path: &Path,
    ) -> Result<String, String> {
        let resource_dir = app
            .path()
            .resource_dir()
            .map_err(|error| error.to_string())?;
        let sidecar = resource_dir.join("kuractus-api.exe");
        let local_data = Self::kuractus_local_data_dir(app)?;
        let workspace = local_data.join("workspace");
        let checkpoints = local_data.join("checkpoints");
        let configuration = Self::kuractus_config_dir(app)?;
        let database_url = sqlite_database_url(&local_data.join("kuractus.sqlite3"));
        let mut command = Command::new(sidecar);
        command
            .arg(operation)
            .arg(path)
            .env("DESKTOP_MODE", "true")
            .env("DATABASE_URL", database_url)
            .env(
                "CHECKPOINT_DB_PATH",
                checkpoints.join("aura_checkpoints.db"),
            )
            .env("AURA_WORKSPACE_ROOT", &workspace)
            .env("AURA_DESKTOP_LOCAL_DATA_DIR", &local_data)
            .env("AURA_DESKTOP_CONFIG_DIR", &configuration)
            .env("MCP_CONFIG_PATH", configuration.join("mcp_servers.json"))
            .env(
                "CORS_ALLOWED_ORIGINS",
                "http://tauri.localhost,https://tauri.localhost,tauri://localhost",
            )
            .env("EMBEDDING_PROVIDER", "disabled")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let output = command
            .output()
            .map_err(|error| format!("Could not run Kuractus's local data operation: {error}"))?;
        if !output.status.success() {
            let message = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            return Err(if message.is_empty() {
                format!(
                    "Kuractus local operation failed (exit code {}).",
                    output.status.code().unwrap_or(-1)
                )
            } else {
                message
            });
        }
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
    }

    pub fn import_legacy_postgres(&self, app: &AppHandle) -> Result<RuntimeSnapshot, String> {
        let _operation = self.lock_runtime_operation();
        self.initialize_storage_namespace(app)?;
        if self.child_alive() {
            return Err("Stop the Kuractus runtime before importing legacy data.".into());
        }
        if !self.snapshot().legacy_data_detected {
            return Err("No legacy PostgreSQL installation is waiting to be imported.".into());
        }
        if !docker_engine_available() {
            return Err("Docker Desktop is needed only for this one-time import. Start Docker Desktop and retry; normal Kuractus use does not require Docker.".into());
        }
        let password = Self::read_secret("postgres_password")?
            .filter(|password| !password.is_empty())
            .ok_or_else(|| "The existing PostgreSQL credential was not found in Windows Credential Manager. The legacy database was not changed.".to_owned())?;
        let local_data = Self::kuractus_local_data_dir(app)?;
        let database_path = local_data.join("kuractus.sqlite3");
        if database_path.exists() {
            return Err(
                "A SQLite database already exists. Legacy import will not overwrite it.".into(),
            );
        }
        let configuration = Self::kuractus_config_dir(app)?;
        let workspace = local_data.join("workspace");
        let checkpoints = local_data.join("checkpoints");
        let resource_dir = app
            .path()
            .resource_dir()
            .map_err(|error| error.to_string())?;
        let compose_file = resource_dir.join("runtime").join("compose.yaml");
        if !compose_file.is_file() {
            return Err("The packaged legacy database migration definition is missing.".into());
        }
        let volume = Command::new("docker")
            .args(["volume", "inspect", LEGACY_POSTGRES_VOLUME])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|error| format!("Could not inspect the legacy database volume: {error}"))?;
        if !volume.success() {
            return Err(
                "The legacy PostgreSQL volume was not found. No volume was created or modified."
                    .into(),
            );
        }

        for directory in [&workspace, &checkpoints, &configuration] {
            std::fs::create_dir_all(directory).map_err(|error| error.to_string())?;
        }

        let started_here = !legacy_postgres_running(&compose_file, &password)?;
        if started_here {
            let start = legacy_postgres_compose(&compose_file, &password)
                .args(["up", "-d", "--no-recreate", "--wait", "postgres"])
                .output()
                .map_err(|error| {
                    format!("Could not start the existing legacy database container: {error}")
                })?;
            if !start.status.success() {
                let stop = legacy_postgres_compose(&compose_file, &password)
                    .args(["stop", "--timeout", "15", "postgres"])
                    .output();
                let message = redact(&String::from_utf8_lossy(&start.stderr), &password);
                let cleanup_note = match stop {
                    Ok(output) if output.status.success() => String::new(),
                    _ => " Docker may have partially started the legacy PostgreSQL service; inspect it manually before retrying.".into(),
                };
                return Err(format!("{message}{cleanup_note}"));
            }
        }

        let sidecar = resource_dir.join("kuractus-api.exe");
        let report_path = local_data
            .join("migration-reports")
            .join("legacy-postgresql-import.json");
        let mut import = Command::new(sidecar);
        import
            .arg("--desktop-import-legacy")
            .env("DESKTOP_MODE", "true")
            .env("DATABASE_URL", sqlite_database_url(&database_path))
            .env(
                "LEGACY_DATABASE_URL",
                "postgresql+asyncpg://aura_desktop@127.0.0.1:15432/aura_desktop",
            )
            .env("LEGACY_DATABASE_PASSWORD", &password)
            .env(
                "CHECKPOINT_DB_PATH",
                checkpoints.join("aura_checkpoints.db"),
            )
            .env("AURA_WORKSPACE_ROOT", &workspace)
            .env("AURA_DESKTOP_LOCAL_DATA_DIR", &local_data)
            .env("AURA_DESKTOP_CONFIG_DIR", &configuration)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            import.creation_flags(0x08000000);
        }
        let import_output = import
            .output()
            .map_err(|error| format!("Could not run the read-only legacy import: {error}"));
        if started_here {
            let stop = legacy_postgres_compose(&compose_file, &password)
                .args(["stop", "--timeout", "15", "postgres"])
                .output();
            if !stop.is_ok_and(|output| output.status.success()) {
                self.log("Could not restore the legacy PostgreSQL container to its stopped state.");
            }
        }
        let import_output = import_output?;
        if !import_output.status.success() {
            let message = redact(&String::from_utf8_lossy(&import_output.stderr), &password);
            return Err(if message.is_empty() {
                format!("Legacy PostgreSQL import failed (exit code {}). The source volume was preserved.", import_output.status.code().unwrap_or(-1))
            } else {
                format!("{message}\nThe source PostgreSQL volume was preserved.")
            });
        }
        write_sqlite_storage_marker(&configuration.join("desktop-storage.json"))?;
        self.mark_legacy_import_complete();
        self.log(format!(
            "Legacy data import report: {}",
            report_path.display()
        ));
        self.start_runtime(app)
    }

    pub fn stop_legacy_postgres(&self, app: &AppHandle) -> Result<String, String> {
        let _operation = self.lock_runtime_operation();
        self.initialize_storage_namespace(app)?;
        let local = Self::kuractus_local_data_dir(app)?;
        if !self.snapshot().legacy_import_completed || !local.join("kuractus.sqlite3").is_file() {
            return Err("Import and verify the legacy PostgreSQL data in Kuractus before stopping its container.".into());
        }
        if !docker_engine_available() {
            return Err("Start Docker Desktop to stop the legacy PostgreSQL container. Kuractus itself continues to use SQLite without Docker.".into());
        }
        let password = Self::read_secret("postgres_password")?
            .filter(|password| !password.is_empty())
            .ok_or_else(|| "The original Windows Credential Manager entry is missing; the legacy container was left unchanged.".to_owned())?;
        let resource_dir = app
            .path()
            .resource_dir()
            .map_err(|error| error.to_string())?;
        let compose_file = resource_dir.join("runtime").join("compose.yaml");
        if !compose_file.is_file() {
            return Err("The packaged legacy database configuration is missing; no Docker resources were changed.".into());
        }
        let volume = Command::new("docker")
            .args(["volume", "inspect", LEGACY_POSTGRES_VOLUME])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|error| format!("Could not verify the original PostgreSQL volume: {error}"))?;
        if !volume.success() {
            return Err(
                "The original PostgreSQL volume was not found; no Docker resources were changed."
                    .into(),
            );
        }
        if !legacy_postgres_running(&compose_file, &password)? {
            return Ok(
                "The legacy PostgreSQL container is already stopped. Its volume is preserved."
                    .into(),
            );
        }
        let output = legacy_postgres_compose(&compose_file, &password)
            .args(["stop", "--timeout", "15", "postgres"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|error| format!("Could not stop the legacy PostgreSQL service: {error}"))?;
        if !output.status.success() {
            let message = redact(&String::from_utf8_lossy(&output.stderr), &password);
            return Err(format!("Could not stop the legacy PostgreSQL service: {message}. Its volume was not removed."));
        }
        self.log("Stopped the legacy PostgreSQL service after verified SQLite import; its container and volume remain available for recovery.");
        Ok("Legacy PostgreSQL is stopped. Its original volume remains preserved; Kuractus now runs on SQLite.".into())
    }

    pub fn stop(&self, _app: &AppHandle) -> Result<RuntimeSnapshot, String> {
        let _operation = self.lock_runtime_operation();
        self.stop_runtime()
    }

    fn stop_runtime(&self) -> Result<RuntimeSnapshot, String> {
        if self.snapshot().legacy_data_detected {
            return Ok(self.snapshot());
        }
        let phase = self.snapshot().phase;
        if matches!(phase, RuntimePhase::Stopped) {
            return Ok(self.snapshot());
        }
        self.set_phase(RuntimePhase::Stopping, "Stopping the Kuractus API runtime…");
        let token = Self::read_secret("api_token")
            .ok()
            .flatten()
            .unwrap_or_default();
        let _ = post_shutdown(&token);
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let exited = {
                let mut inner = self
                    .0
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                match inner.child.as_mut() {
                    Some(child) => match child.try_wait() {
                        Ok(Some(_)) => {
                            inner.child = None;
                            true
                        }
                        _ => false,
                    },
                    None => true,
                }
            };
            if exited || Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(250));
        }
        {
            let mut inner = self
                .0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(mut child) = inner.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
            inner.supervisor_expected = false;
            #[cfg(windows)]
            {
                inner.child_job = None;
            }
        }
        self.set_phase(
            RuntimePhase::Stopped,
            "Kuractus is stopped. Local SQLite data is preserved.",
        );
        self.log("Kuractus API stopped; SQLite data and local files were preserved.");
        Ok(self.snapshot())
    }
}

fn redact(value: &str, secret: &str) -> String {
    if secret.is_empty() {
        value.trim().to_owned()
    } else {
        value.replace(secret, "[redacted]").trim().to_owned()
    }
}

fn redact_secrets(mut message: String, secrets: impl IntoIterator<Item = String>) -> String {
    let mut secrets = secrets
        .into_iter()
        .filter(|secret| !secret.is_empty())
        .collect::<Vec<_>>();
    secrets.sort_by_key(|secret| std::cmp::Reverse(secret.len()));
    for secret in secrets {
        message = message.replace(&secret, "[redacted]");
    }
    message.chars().take(4096).collect()
}

fn capture_child_output(runtime: DesktopRuntime, child: &mut Child) {
    if let Some(stdout) = child.stdout.take() {
        spawn_child_log_reader(runtime.clone(), stdout, "stdout");
    }
    if let Some(stderr) = child.stderr.take() {
        spawn_child_log_reader(runtime, stderr, "stderr");
    }
}

fn spawn_child_log_reader<R: Read + Send + 'static>(
    runtime: DesktopRuntime,
    reader: R,
    stream: &'static str,
) {
    thread::spawn(move || {
        for line in BufReader::new(reader).lines() {
            match line {
                Ok(line) => runtime.log(format!("API {stream}: {line}")),
                Err(_) => break,
            }
        }
    });
}

fn rotated_log_path(path: &Path, index: usize) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(format!(".{index}"));
    PathBuf::from(name)
}

fn append_runtime_log(path: &Path, message: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let line = format!("{message}\n");
    let existing_len = std::fs::metadata(path).map_or(0, |metadata| metadata.len());
    if existing_len.saturating_add(line.len() as u64) > MAX_RUNTIME_LOG_BYTES {
        let oldest = rotated_log_path(path, RUNTIME_LOG_BACKUPS);
        if oldest.exists() {
            std::fs::remove_file(oldest)?;
        }
        for index in (1..RUNTIME_LOG_BACKUPS).rev() {
            let from = rotated_log_path(path, index);
            if from.exists() {
                let to = rotated_log_path(path, index + 1);
                if to.exists() {
                    std::fs::remove_file(&to)?;
                }
                std::fs::rename(from, to)?;
            }
        }
        if path.exists() {
            let first = rotated_log_path(path, 1);
            if first.exists() {
                std::fs::remove_file(&first)?;
            }
            std::fs::rename(path, first)?;
        }
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    file.write_all(line.as_bytes())?;
    file.sync_data()
}

fn ensure_loopback_port_available(port: u16, service: &str) -> Result<(), String> {
    TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port)))
        .map(drop)
        .map_err(|_| {
            format!(
                "Port {port} is already in use. Close the application using it, then restart the Kuractus {service}."
            )
        })
}

fn sqlite_database_url(path: &Path) -> String {
    format!(
        "sqlite+aiosqlite:///{}",
        path.to_string_lossy().replace('\\', "/")
    )
}

fn docker_engine_available() -> bool {
    Command::new("docker")
        .args(["info", "--format", "{{.ServerVersion}}"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

fn legacy_postgres_compose(compose_file: &Path, password: &str) -> Command {
    let mut command = Command::new("docker");
    command
        .args(["compose", "--project-name", COMPOSE_PROJECT, "--file"])
        .arg(compose_file)
        .env(LEGACY_POSTGRES_PASSWORD_ENV, password);
    command
}

fn legacy_postgres_running(compose_file: &Path, password: &str) -> Result<bool, String> {
    let listing = legacy_postgres_compose(compose_file, password)
        .args(["ps", "--all", "--quiet", "postgres"])
        .output()
        .map_err(|error| format!("Could not inspect the legacy database container: {error}"))?;
    if !listing.status.success() {
        return Err(
            "Could not list the legacy PostgreSQL service. Its volume remains untouched.".into(),
        );
    }
    let container_ids = String::from_utf8_lossy(&listing.stdout);
    let mut ids = container_ids
        .lines()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let Some(id) = ids.next() else {
        return Ok(false);
    };
    if ids.next().is_some() {
        return Err(
            "Multiple legacy PostgreSQL containers were found. No container was changed.".into(),
        );
    }
    let inspection = Command::new("docker")
        .args([
            "container", "inspect", "--format",
            r#"{{.State.Status}} {{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}"#,
            id,
        ])
        .output()
        .map_err(|error| format!("Could not verify the legacy PostgreSQL storage mount: {error}"))?;
    if !inspection.status.success() {
        return Err(
            "Could not verify the legacy PostgreSQL storage mount. No container was changed."
                .into(),
        );
    }
    parse_legacy_postgres_status(&String::from_utf8_lossy(&inspection.stdout))
}

fn parse_legacy_postgres_status(inspection: &str) -> Result<bool, String> {
    let mut fields = inspection.split_whitespace();
    let state = fields.next();
    if fields.next() != Some(LEGACY_POSTGRES_VOLUME) || fields.next().is_some() {
        return Err("The legacy PostgreSQL container does not mount the original data volume. No container was changed.".into());
    }
    match state {
        Some("running") => Ok(true),
        Some("exited" | "created") => Ok(false),
        _ => Err("The legacy PostgreSQL container is neither running nor stopped. No container was changed.".into()),
    }
}

fn write_initialization_marker(path: &Path) -> Result<(), String> {
    if path.exists() {
        return Ok(());
    }
    let payload = serde_json::json!({
        "database": "sqlite",
        "state": "initializing",
        "application_version": APPLICATION_VERSION,
    });
    publish_json_marker(path, &payload)
}

fn write_sqlite_storage_marker(path: &Path) -> Result<(), String> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let mut value = if path.exists() {
        let marker: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).map_err(|error| error.to_string())?)
                .map_err(|_| "Kuractus storage marker is unreadable.".to_owned())?;
        if marker.get("database").and_then(serde_json::Value::as_str) != Some("sqlite") {
            return Err("Kuractus storage marker does not describe SQLite storage.".into());
        }
        marker
    } else {
        serde_json::json!({
            "database": "sqlite",
            "created_at_unix_ms": now,
        })
    };
    value["application_version"] = serde_json::json!(APPLICATION_VERSION);
    value["updated_at_unix_ms"] = serde_json::json!(now);
    publish_json_marker(path, &value)
}

fn publish_json_marker(path: &Path, value: &serde_json::Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let temporary = path.with_extension(format!("{}.tmp", Uuid::new_v4().simple()));
    std::fs::write(
        &temporary,
        serde_json::to_vec_pretty(value).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    if path.exists() {
        std::fs::remove_file(path).map_err(|error| error.to_string())?;
    }
    std::fs::rename(&temporary, path).map_err(|error| {
        let _ = std::fs::remove_file(&temporary);
        error.to_string()
    })
}

fn is_supported_global_shortcut(shortcut: &str) -> bool {
    matches!(
        shortcut,
        "CommandOrControl+Alt+A" | "CommandOrControl+Shift+A" | "none"
    )
}

#[cfg(windows)]
fn create_kill_on_close_job(child: &Child) -> Result<std::os::windows::io::OwnedHandle, String> {
    use std::mem::{size_of, zeroed};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return Err("Could not create the Kuractus runtime process supervisor.".into());
        }

        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const std::ffi::c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if configured == 0 || AssignProcessToJobObject(job, child.as_raw_handle()) == 0 {
            let _ = CloseHandle(job);
            return Err(
                "Could not attach the Kuractus API to its Windows process supervisor. Restart Kuractus Desktop and check Windows process restrictions.".into(),
            );
        }
        Ok(OwnedHandle::from_raw_handle(job))
    }
}

fn wait_until_ready(inner: &Arc<Mutex<RuntimeInner>>) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        {
            let mut state = inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(child) = state.child.as_mut() {
                if let Ok(Some(exit)) = child.try_wait() {
                    return Err(format!("Kuractus runtime exited before becoming ready (code {}). Check the desktop runtime log.", exit.code().map(|value| value.to_string()).unwrap_or_else(|| "unknown".into())));
                }
            }
        }
        if request_ready().unwrap_or(false) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(
                "Kuractus did not become ready within two minutes. Check Docker Desktop, then retry."
                    .into(),
            );
        }
        thread::sleep(Duration::from_millis(500));
    }
}

fn request_ready() -> Result<bool, String> {
    let address = SocketAddr::from(([127, 0, 0, 1], API_PORT));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(300))
        .map_err(|error| error.to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_millis(800)))
        .map_err(|error| error.to_string())?;
    stream
        .write_all(b"GET /ready HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .map_err(|error| error.to_string())?;
    let mut response = String::new();
    stream
        .read_to_string(&mut response)
        .map_err(|error| error.to_string())?;
    let (headers, body) = response
        .split_once("\r\n\r\n")
        .ok_or_else(|| "Incomplete API readiness response".to_string())?;
    let payload: serde_json::Value =
        serde_json::from_str(body).map_err(|_| "Invalid API readiness response".to_string())?;
    match (
        headers.split_whitespace().nth(1),
        payload["status"].as_str(),
    ) {
        (Some("200"), Some("ready")) => Ok(true),
        (Some("503"), Some("not_ready")) => Ok(false),
        _ => Err("Unexpected API readiness response".into()),
    }
}

fn request_identifies_desktop_api() -> Result<bool, String> {
    let address = SocketAddr::from(([127, 0, 0, 1], API_PORT));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(300))
        .map_err(|error| error.to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_millis(800)))
        .map_err(|error| error.to_string())?;
    stream
        .write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .map_err(|error| error.to_string())?;
    let mut response = String::new();
    stream
        .read_to_string(&mut response)
        .map_err(|error| error.to_string())?;
    let Some((headers, body)) = response.split_once("\r\n\r\n") else {
        return Ok(false);
    };
    if !headers.starts_with("HTTP/1.1 200") && !headers.starts_with("HTTP/1.0 200") {
        return Ok(false);
    }
    let Ok(payload) = serde_json::from_str::<serde_json::Value>(body) else {
        return Ok(false);
    };
    Ok(payload
        .get("desktop_mode")
        .and_then(serde_json::Value::as_bool)
        == Some(true))
}

fn post_shutdown(token: &str) -> Result<(), String> {
    if token.is_empty() || !request_identifies_desktop_api()? {
        return Ok(());
    }
    let address = SocketAddr::from(([127, 0, 0, 1], API_PORT));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(1))
        .map_err(|error| error.to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(|error| error.to_string())?;
    let request = format!(
        "POST /v1/internal/desktop/shutdown HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn desktop_status(
    runtime: State<'_, DesktopRuntime>,
    app: AppHandle,
) -> Result<RuntimeSnapshot, String> {
    let runtime = runtime.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _ = runtime.initialize_storage_namespace(&app);
        runtime.apply_preferences(DesktopRuntime::load_preferences(&app));
        runtime.refresh_health();
        runtime.snapshot()
    })
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn desktop_api_token(runtime: State<'_, DesktopRuntime>) -> Result<String, String> {
    runtime.api_token()
}

#[tauri::command]
pub async fn desktop_start(
    runtime: State<'_, DesktopRuntime>,
    app: AppHandle,
) -> Result<RuntimeSnapshot, String> {
    let runtime = runtime.inner().clone();
    tauri::async_runtime::spawn_blocking(move || runtime.start(&app))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn desktop_import_legacy_postgres(
    runtime: State<'_, DesktopRuntime>,
    app: AppHandle,
) -> Result<RuntimeSnapshot, String> {
    let runtime = runtime.inner().clone();
    tauri::async_runtime::spawn_blocking(move || runtime.import_legacy_postgres(&app))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn desktop_stop_legacy_postgres(
    runtime: State<'_, DesktopRuntime>,
    app: AppHandle,
) -> Result<String, String> {
    let runtime = runtime.inner().clone();
    tauri::async_runtime::spawn_blocking(move || runtime.stop_legacy_postgres(&app))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn desktop_restart(
    runtime: State<'_, DesktopRuntime>,
    app: AppHandle,
) -> Result<RuntimeSnapshot, String> {
    let runtime = runtime.inner().clone();
    tauri::async_runtime::spawn_blocking(move || runtime.restart(&app))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn desktop_stop(
    runtime: State<'_, DesktopRuntime>,
    app: AppHandle,
) -> Result<RuntimeSnapshot, String> {
    let runtime = runtime.inner().clone();
    tauri::async_runtime::spawn_blocking(move || runtime.stop(&app))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn desktop_save_preferences(
    provider: String,
    base_url: String,
    model: String,
    close_to_tray: bool,
    autostart: bool,
    notifications: bool,
    global_shortcut: String,
    provider_api_key: Option<String>,
    runtime: State<'_, DesktopRuntime>,
    app: AppHandle,
) -> Result<RuntimeSnapshot, String> {
    if !matches!(provider.as_str(), "unconfigured" | "mock" | "openai") {
        return Err(
            "Choose Not configured, Mock offline demo, or OpenAI-compatible routing.".into(),
        );
    }
    if !is_supported_global_shortcut(&global_shortcut) {
        return Err("Choose one of the supported Kuractus shortcuts.".into());
    }
    if provider == "openai" && model.trim().is_empty() {
        return Err(
            "Enter a model name reported by your selected OpenAI-compatible endpoint.".into(),
        );
    }
    if model.len() > 200 {
        return Err("Model name must contain at most 200 characters.".into());
    }
    if provider == "openai" && !base_url.starts_with("http://") && !base_url.starts_with("https://")
    {
        return Err("Model endpoint must use HTTP or HTTPS.".into());
    }
    if provider == "openai"
        && (base_url.contains('@') || base_url.contains('#') || base_url.len() > 1000)
    {
        return Err("Model endpoint URL is invalid.".into());
    }
    let (base_url, model) = if provider == "mock" {
        (String::new(), "mock-default".to_owned())
    } else if provider == "unconfigured" {
        (String::new(), String::new())
    } else {
        (base_url, model)
    };
    let runtime = runtime.inner().clone();
    let mut preferences = runtime.settings();
    preferences.provider = provider.clone();
    preferences.base_url = base_url.clone();
    preferences.model = model.clone();
    preferences.close_to_tray = close_to_tray;
    preferences.autostart = autostart;
    preferences.notifications = notifications;
    preferences.global_shortcut = global_shortcut;
    if provider == "openai" {
        let connection_id = preferences
            .active_provider_connection_id
            .clone()
            .unwrap_or_else(|| "legacy".into());
        preferences.active_provider_connection_id = Some(connection_id.clone());
        if let Some(connection) = preferences
            .provider_connections
            .iter_mut()
            .find(|connection| connection.id == connection_id)
        {
            connection.base_url = base_url;
            connection.model = model;
        } else {
            preferences.provider_connections.push(ProviderConnection {
                id: connection_id,
                name: "OpenAI-compatible API".into(),
                provider_type: "openai".into(),
                base_url,
                model,
            });
        }
    }
    if let Some(key) = provider_api_key.filter(|value| !value.is_empty()) {
        if key.len() > 4096 {
            return Err("Provider API key is too long.".into());
        }
        let secret_key = DesktopRuntime::provider_secret_key(
            preferences.active_provider_connection_id.as_deref(),
        );
        DesktopRuntime::entry(&secret_key)?
            .set_password(&key)
            .map_err(|error| {
                format!("Could not store the provider key in Windows Credential Manager: {error}")
            })?;
    }
    DesktopRuntime::save_preferences(&app, &preferences)?;
    runtime.apply_preferences(preferences);
    let _ = runtime.stop(&app);
    runtime.start(&app)
}

#[tauri::command]
pub async fn desktop_save_windows_preferences(
    close_to_tray: bool,
    autostart: bool,
    notifications: bool,
    global_shortcut: String,
    research_mode: Option<String>,
    runtime: State<'_, DesktopRuntime>,
    app: AppHandle,
) -> Result<RuntimeSnapshot, String> {
    if !is_supported_global_shortcut(&global_shortcut) {
        return Err("Choose one of the supported Kuractus shortcuts.".into());
    }
    let runtime = runtime.inner().clone();
    let mut preferences = runtime.settings();
    let research_mode = research_mode.unwrap_or_else(|| preferences.research_mode.clone());
    if !matches!(research_mode.as_str(), "offline" | "live") {
        return Err("Choose offline or live research.".into());
    }
    let research_changed = preferences.research_mode != research_mode;
    preferences.research_mode = research_mode;
    preferences.close_to_tray = close_to_tray;
    preferences.autostart = autostart;
    preferences.notifications = notifications;
    preferences.global_shortcut = global_shortcut;
    DesktopRuntime::save_preferences(&app, &preferences)?;
    runtime.apply_preferences(preferences);
    if research_changed && matches!(runtime.snapshot().phase, RuntimePhase::Ready) {
        return tauri::async_runtime::spawn_blocking(move || runtime.restart(&app))
            .await
            .map_err(|error| error.to_string())?;
    }
    Ok(runtime.snapshot())
}

#[tauri::command]
pub async fn desktop_set_provider_mode(
    provider: String,
    runtime: State<'_, DesktopRuntime>,
    app: AppHandle,
) -> Result<RuntimeSnapshot, String> {
    if !matches!(provider.as_str(), "unconfigured" | "mock") {
        return Err("Choose an available provider connection.".into());
    }
    let runtime = runtime.inner().clone();
    let mut preferences = runtime.settings();
    preferences.provider = provider.clone();
    if provider == "mock" {
        preferences.base_url.clear();
        preferences.model = "mock-default".into();
    } else {
        preferences.base_url.clear();
        preferences.model.clear();
    }
    DesktopRuntime::save_preferences(&app, &preferences)?;
    runtime.apply_preferences(preferences);
    if matches!(
        runtime.snapshot().phase,
        RuntimePhase::Ready | RuntimePhase::Reconnecting | RuntimePhase::Degraded
    ) {
        tauri::async_runtime::spawn_blocking(move || runtime.restart(&app))
            .await
            .map_err(|error| error.to_string())?
    } else {
        Ok(runtime.snapshot())
    }
}

fn normalize_provider_api_key(provider_api_key: Option<&str>) -> Result<Option<&str>, String> {
    let trimmed = provider_api_key
        .map(str::trim)
        .filter(|key| !key.is_empty());
    if trimmed.is_some_and(|key| key.len() > 4096) {
        return Err("Provider API key is too long.".into());
    }
    Ok(trimmed)
}

#[tauri::command]
pub async fn desktop_save_provider_connection(
    connection_id: String,
    name: String,
    provider_type: String,
    base_url: String,
    model: String,
    provider_api_key: Option<String>,
    activate: bool,
    runtime: State<'_, DesktopRuntime>,
    app: AppHandle,
) -> Result<RuntimeSnapshot, String> {
    let id = connection_id.trim();
    let name = name.trim();
    let provider_type = provider_type.trim();
    let base_url = base_url.trim();
    let model = model.trim();
    if id.is_empty()
        || id.len() > 64
        || !id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err("API connection ID is invalid. Please add the connection again.".into());
    }
    if name.is_empty() || name.len() > 80 {
        return Err("Give this API connection a name of 1–80 characters.".into());
    }
    if !matches!(
        provider_type,
        "openai" | "anthropic" | "gemini" | "deepseek" | "local"
    ) {
        return Err(
            "Choose Claude, Gemini, ChatGPT, DeepSeek, or a local OpenAI-compatible provider."
                .into(),
        );
    }
    if provider_type == "deepseek" && !base_url.starts_with("https://") {
        return Err("DeepSeek requires a secure HTTPS API endpoint.".into());
    }
    if model.is_empty() || model.len() > 200 {
        return Err("Enter the exact model ID reported by this endpoint.".into());
    }
    if (!base_url.starts_with("http://") && !base_url.starts_with("https://"))
        || base_url.contains('@')
        || base_url.contains('#')
        || base_url.len() > 1000
    {
        return Err("Enter a valid HTTP or HTTPS API endpoint URL.".into());
    }
    let trimmed_api_key = normalize_provider_api_key(provider_api_key.as_deref())?;

    let runtime = runtime.inner().clone();
    let mut preferences = runtime.settings();
    let connection = ProviderConnection {
        id: id.to_owned(),
        name: name.to_owned(),
        provider_type: provider_type.to_owned(),
        base_url: base_url.to_owned(),
        model: model.to_owned(),
    };
    if let Some(existing) = preferences
        .provider_connections
        .iter_mut()
        .find(|item| item.id == id)
    {
        *existing = connection;
    } else {
        preferences.provider_connections.push(connection);
    }
    if let Some(key) = trimmed_api_key {
        let secret_key = DesktopRuntime::provider_secret_key(Some(id));
        DesktopRuntime::entry(&secret_key)?
            .set_password(key)
            .map_err(|error| {
                format!("Could not store this API key in Windows Credential Manager: {error}")
            })?;
    }
    if activate {
        if provider_type != "local"
            && !DesktopRuntime::read_secret(&DesktopRuntime::provider_secret_key(Some(id)))?
                .is_some_and(|value| !value.trim().is_empty())
        {
            return Err("Add an API key for this provider before activating it.".into());
        }
        preferences.provider = provider_type.to_owned();
        preferences.base_url = base_url.to_owned();
        preferences.model = model.to_owned();
        preferences.active_provider_connection_id = Some(id.to_owned());
    }
    DesktopRuntime::save_preferences(&app, &preferences)?;
    runtime.apply_preferences(preferences);
    if activate {
        tauri::async_runtime::spawn_blocking(move || runtime.restart(&app))
            .await
            .map_err(|error| error.to_string())?
    } else {
        Ok(runtime.snapshot())
    }
}

#[tauri::command]
pub async fn desktop_forget_provider_key(
    connection_id: String,
    runtime: State<'_, DesktopRuntime>,
) -> Result<RuntimeSnapshot, String> {
    if connection_id.is_empty()
        || connection_id.len() > 64
        || !connection_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err("API connection ID is invalid.".into());
    }
    let secret_key = DesktopRuntime::provider_secret_key(Some(&connection_id));
    if let Ok(entry) = DesktopRuntime::entry(&secret_key) {
        let _ = entry.delete_credential();
    }
    Ok(runtime.snapshot())
}

fn write_tavily_credential(entry: &Entry, key: Option<&str>) -> Result<(), String> {
    match key {
        Some(value) => entry
            .set_password(value)
            .map_err(|_| "Could not save the Tavily key in Windows Credential Manager.".into()),
        None => match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => {
                Err("Could not remove the Tavily key from Windows Credential Manager.".into())
            }
        },
    }
}

fn configure_web_search_env(command: &mut Command, key: Option<&str>) {
    command.env_remove("TAVILY_API_KEY");
    command.env("WEB_SEARCH_PROVIDER", "disabled");
    if let Some(key) = key.filter(|key| !key.is_empty()) {
        command
            .env("WEB_SEARCH_PROVIDER", "tavily")
            .env("TAVILY_API_KEY", key);
    }
}

#[tauri::command]
pub async fn desktop_configure_web_search(
    enabled: bool,
    api_key: Option<String>,
    remove_key: bool,
    runtime: State<'_, DesktopRuntime>,
    app: AppHandle,
) -> Result<RuntimeSnapshot, String> {
    let runtime = runtime.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        runtime.configure_web_search(&app, enabled, api_key, remove_key)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn desktop_set_close_to_tray(
    enabled: bool,
    runtime: State<'_, DesktopRuntime>,
    app: AppHandle,
) -> Result<RuntimeSnapshot, String> {
    let runtime = runtime.inner().clone();
    let mut preferences = runtime.settings();
    preferences.close_to_tray = enabled;
    DesktopRuntime::save_preferences(&app, &preferences)?;
    runtime.apply_preferences(preferences);
    Ok(runtime.snapshot())
}

async fn choose_backup_path(app: &AppHandle, save: bool) -> Result<Option<PathBuf>, String> {
    let (sender, receiver) = std::sync::mpsc::channel();
    let dialog = app
        .dialog()
        .file()
        .add_filter("Kuractus Desktop backup", &["aurabackup"]);
    if save {
        dialog
            .set_file_name("Kuractus-backup.aurabackup")
            .save_file(move |path| {
                let _ = sender.send(path);
            });
    } else {
        dialog.pick_file(move |path| {
            let _ = sender.send(path);
        });
    }
    let picked = tauri::async_runtime::spawn_blocking(move || {
        receiver.recv().map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())??;
    picked
        .map(|path| path.into_path().map_err(|error| error.to_string()))
        .transpose()
}

#[tauri::command]
pub async fn desktop_create_backup(
    runtime: State<'_, DesktopRuntime>,
    app: AppHandle,
) -> Result<RuntimeSnapshot, String> {
    if !matches!(runtime.snapshot().phase, RuntimePhase::Ready) {
        return Err("Start the Kuractus runtime before creating a backup.".into());
    }
    let Some(path) = choose_backup_path(&app, true).await? else {
        return Ok(runtime.snapshot());
    };
    let runtime = runtime.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _operation = runtime.lock_runtime_operation();
        runtime.stop_runtime()?;
        let backup_result = runtime.run_sidecar_operation(&app, "--desktop-backup", &path);
        let resume_result = runtime.start_runtime(&app);
        if let Err(error) = backup_result {
            return Err(match resume_result { Ok(_) => error, Err(restart) => format!("{error} Kuractus runtime could not restart: {restart}") });
        }
        resume_result.map(|snapshot| { runtime.log("Windows Credential Manager secrets were excluded from the backup; SQLite, checkpoint and workspace data were preserved."); snapshot })
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn desktop_restore_backup(
    runtime: State<'_, DesktopRuntime>,
    app: AppHandle,
) -> Result<Option<RuntimeSnapshot>, String> {
    let Some(path) = choose_backup_path(&app, false).await? else {
        return Ok(None);
    };
    let runtime = runtime.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _operation = runtime.lock_runtime_operation();
        runtime.stop_runtime()?;
        let restore_result = runtime.run_sidecar_operation(&app, "--desktop-restore", &path);
        let restart_result = runtime.start_runtime(&app);
        match restore_result {
            Ok(report) => {
                if let Ok(report) = serde_json::from_str::<serde_json::Value>(&report) {
                    if let Some(path) = report
                        .get("safety_backup")
                        .and_then(serde_json::Value::as_str)
                    {
                        runtime.log(format!("Pre-restore safety backup: {path}"));
                    } else if let Some(path) = report
                        .get("recovery_snapshot")
                        .and_then(serde_json::Value::as_str)
                    {
                        let reason = report
                            .get("safety_backup_skipped_reason")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("The previous local data set was incomplete.");
                        runtime.log(format!("Recovery snapshot retained at {path}. {reason}"));
                    }
                }
                if let Err(error) = restart_result {
                    runtime.set_phase(
                        RuntimePhase::Error,
                        format!("Backup restored, but Kuractus could not restart: {error}"),
                    );
                }
                Ok(Some(runtime.snapshot()))
            }
            Err(error) => match restart_result {
                Ok(_) => Err(error),
                Err(restart) => Err(format!(
                    "{error} Kuractus runtime could not restart: {restart}"
                )),
            },
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::{
        append_runtime_log, ensure_loopback_port_available, is_supported_global_shortcut,
        redact_secrets, sqlite_database_url, write_sqlite_storage_marker, DesktopPreferences,
        DesktopRuntime, RuntimePhase, APPLICATION_VERSION, SERVICE_NAME,
    };
    use std::net::TcpListener;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Barrier};
    use std::thread;
    use std::time::Duration;

    #[test]
    fn supervised_runtime_reconnects_after_transport_misses() {
        let runtime = DesktopRuntime::default();
        runtime.set_phase(RuntimePhase::Ready, "Ready");

        runtime.record_readiness(Err("probe timed out".into()));
        assert_eq!(runtime.snapshot().phase, RuntimePhase::Ready);
        runtime.record_readiness(Err("probe timed out again".into()));
        let reconnecting = runtime.snapshot();
        assert_eq!(reconnecting.phase, RuntimePhase::Reconnecting);
        assert!(reconnecting.message.contains("process is still running"));
        runtime.record_readiness(Ok(true));
        assert_eq!(runtime.snapshot().phase, RuntimePhase::Ready);
        runtime.record_readiness(Err("isolated timeout".into()));
        assert_eq!(runtime.snapshot().phase, RuntimePhase::Ready);
        runtime.record_readiness(Ok(false));
        let unavailable = runtime.snapshot();
        assert_eq!(unavailable.phase, RuntimePhase::Degraded);
        assert!(unavailable.message.contains("storage is unavailable"));
    }

    #[test]
    fn web_search_is_disabled_until_configured_and_never_serializes_the_key() {
        use super::configure_web_search_env;
        use std::process::Command;

        let preferences: DesktopPreferences =
            serde_json::from_str(r#"{"provider":"deepseek"}"#).unwrap();
        assert!(!preferences.web_search_enabled);
        let mut preferences = preferences;
        preferences.web_search_enabled = true;
        let json = serde_json::to_value(preferences).unwrap();
        assert_eq!(json["web_search_enabled"], true);
        assert!(!json
            .as_object()
            .unwrap()
            .keys()
            .any(|key| key.contains("tavily") || key.contains("api_key")));

        let mut process = Command::new("kuractus-api.exe");
        process.env("TAVILY_API_KEY", "inherited-credential");
        configure_web_search_env(&mut process, None);
        let env = |process: &Command, name: &str| {
            process
                .get_envs()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value.map(|value| value.to_string_lossy().into_owned()))
        };
        assert_eq!(
            env(&process, "WEB_SEARCH_PROVIDER"),
            Some(Some("disabled".into()))
        );
        assert_eq!(env(&process, "TAVILY_API_KEY"), Some(None));
        configure_web_search_env(&mut process, Some("mock-tavily-key"));
        assert_eq!(
            env(&process, "WEB_SEARCH_PROVIDER"),
            Some(Some("tavily".into()))
        );
        assert_eq!(
            env(&process, "TAVILY_API_KEY"),
            Some(Some("mock-tavily-key".into()))
        );
        configure_web_search_env(&mut process, None);
        assert_eq!(env(&process, "TAVILY_API_KEY"), Some(None));
    }

    #[cfg(windows)]
    #[test]
    fn tavily_credential_can_be_read_from_a_new_handle_and_removed() {
        use super::{write_tavily_credential, DesktopRuntime, TAVILY_SECRET_KEY};

        let isolated_name = format!("{TAVILY_SECRET_KEY}-test-{}", uuid::Uuid::new_v4());
        let entry = DesktopRuntime::entry(&isolated_name).unwrap();
        let saved = write_tavily_credential(&entry, Some("mock-tavily-key"));
        let persisted = DesktopRuntime::read_secret(&isolated_name);
        let removed = write_tavily_credential(&entry, None);
        saved.unwrap();
        assert_eq!(persisted.unwrap().as_deref(), Some("mock-tavily-key"));
        removed.unwrap();
        assert!(DesktopRuntime::read_secret(&isolated_name)
            .unwrap()
            .is_none());
        assert!(write_tavily_credential(&entry, None).is_ok());
    }

    #[test]
    fn concurrent_api_token_requests_share_one_credential() {
        const THREADS: usize = 8;
        let runtime = DesktopRuntime::default();
        let barrier = Arc::new(Barrier::new(THREADS));
        let loads = Arc::new(AtomicUsize::new(0));
        let workers = (0..THREADS)
            .map(|_| {
                let runtime = runtime.clone();
                let barrier = barrier.clone();
                let loads = loads.clone();
                thread::spawn(move || {
                    barrier.wait();
                    runtime
                        .api_token_with(|| {
                            loads.fetch_add(1, Ordering::SeqCst);
                            thread::sleep(Duration::from_millis(10));
                            Ok("shared-api-token".to_owned())
                        })
                        .unwrap()
                })
            })
            .collect::<Vec<_>>();
        let tokens = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect::<Vec<_>>();

        assert_eq!(loads.load(Ordering::SeqCst), 1);
        assert!(tokens.iter().all(|token| token == "shared-api-token"));
    }

    #[test]
    fn reports_loopback_port_conflicts_with_the_exact_port() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let error = ensure_loopback_port_available(port, "Kuractus API").unwrap_err();
        assert!(error.contains(&port.to_string()));
        assert!(error.contains("already in use"));
    }

    #[test]
    fn sqlite_database_uses_an_absolute_forward_slash_url() {
        let path =
            std::path::PathBuf::from(r"C:\Users\Minh\AppData\Local\Kuractus\kuractus.sqlite3");
        assert_eq!(
            sqlite_database_url(&path),
            "sqlite+aiosqlite:///C:/Users/Minh/AppData/Local/Kuractus/kuractus.sqlite3"
        );
    }

    #[test]
    fn accepts_only_allowlisted_shortcut_values_including_disabled() {
        assert!(is_supported_global_shortcut("CommandOrControl+Alt+A"));
        assert!(is_supported_global_shortcut("CommandOrControl+Shift+A"));
        assert!(is_supported_global_shortcut("none"));
        assert!(!is_supported_global_shortcut("Alt+F4"));
    }

    #[test]
    fn new_desktop_preferences_do_not_assume_a_provider_or_model() {
        let preferences = DesktopPreferences::default();

        assert_eq!(preferences.provider, "unconfigured");
        assert!(preferences.base_url.is_empty());
        assert!(preferences.model.is_empty());
    }

    #[test]
    fn migration_required_state_without_a_child_stays_degraded() {
        let runtime = DesktopRuntime::default();
        {
            let mut inner = runtime.0.lock().unwrap();
            inner.phase = RuntimePhase::Degraded;
            inner.legacy_data_detected = true;
            inner.supervisor_expected = false;
            inner.message = "Import existing data before startup.".into();
        }

        runtime.refresh_health();

        let snapshot = runtime.snapshot();
        assert!(matches!(snapshot.phase, RuntimePhase::Degraded));
        assert!(snapshot.legacy_data_detected);
        assert!(snapshot.message.contains("Import existing data"));
        assert!(!snapshot
            .logs
            .iter()
            .any(|line| line.contains("process handle was lost")));
    }

    #[test]
    fn repeated_health_refresh_keeps_migration_action_and_reason() {
        let runtime = DesktopRuntime::default();
        {
            let mut inner = runtime.0.lock().unwrap();
            inner.phase = RuntimePhase::Degraded;
            inner.legacy_data_detected = true;
            inner.message = "Existing PostgreSQL data requires import.".into();
        }

        runtime.refresh_health();
        runtime.refresh_health();

        let snapshot = runtime.snapshot();
        assert!(snapshot.legacy_data_detected);
        assert!(matches!(snapshot.phase, RuntimePhase::Degraded));
        assert_eq!(
            snapshot.message,
            "Existing PostgreSQL data requires import."
        );
        assert!(!snapshot
            .logs
            .iter()
            .any(|line| line.contains("no longer supervised")));
    }

    #[test]
    fn an_actual_child_exit_after_startup_is_reported_with_its_exit_code() {
        let runtime = DesktopRuntime::default();
        let mut command = exit_command(17);
        let child = command.spawn().unwrap();
        {
            let mut inner = runtime.0.lock().unwrap();
            inner.phase = RuntimePhase::Ready;
            inner.supervisor_expected = true;
            inner.child = Some(child);
        }
        // The Windows runner may start cmd.exe slowly under a cold release
        // build. Wait for the test process itself before checking supervision.
        runtime
            .0
            .lock()
            .unwrap()
            .child
            .as_mut()
            .unwrap()
            .wait()
            .unwrap();

        runtime.refresh_health();

        let snapshot = runtime.snapshot();
        assert!(matches!(snapshot.phase, RuntimePhase::Error));
        assert!(snapshot.message.contains("exit code 17"));
        assert!(!runtime.0.lock().unwrap().supervisor_expected);
    }

    #[test]
    fn a_missing_process_handle_is_an_error_only_when_supervision_was_expected() {
        let runtime = DesktopRuntime::default();
        {
            let mut inner = runtime.0.lock().unwrap();
            inner.phase = RuntimePhase::Ready;
            inner.supervisor_expected = true;
            inner.child = None;
        }

        runtime.refresh_health();

        let snapshot = runtime.snapshot();
        assert!(matches!(snapshot.phase, RuntimePhase::Error));
        assert!(snapshot.message.contains("no longer supervised"));
        assert!(snapshot
            .logs
            .iter()
            .any(|line| line.contains("process handle was lost")));
    }

    #[test]
    fn successful_migration_clears_the_gate_before_a_supervised_runtime_start() {
        let runtime = DesktopRuntime::default();
        {
            let mut inner = runtime.0.lock().unwrap();
            inner.phase = RuntimePhase::Degraded;
            inner.legacy_data_detected = true;
        }
        runtime.mark_legacy_import_complete();
        assert!(!runtime.snapshot().legacy_data_detected);
        assert!(runtime.snapshot().legacy_import_completed);

        let mut command = sleep_command();
        let child = command.spawn().unwrap();
        {
            let mut inner = runtime.0.lock().unwrap();
            inner.phase = RuntimePhase::Ready;
            inner.supervisor_expected = true;
            inner.child = Some(child);
        }
        assert!(matches!(runtime.snapshot().phase, RuntimePhase::Ready));
        assert!(runtime.0.lock().unwrap().supervisor_expected);
        let mut child = runtime.0.lock().unwrap().child.take().unwrap();
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn runtime_logs_redact_all_known_secret_values() {
        let line = redact_secrets(
            "provider=provider-secret postgres=postgres-secret api=api-secret".into(),
            [
                "provider-secret".into(),
                "postgres-secret".into(),
                "api-secret".into(),
            ],
        );
        assert_eq!(
            line,
            "provider=[redacted] postgres=[redacted] api=[redacted]"
        );
    }

    #[test]
    fn runtime_log_rotation_keeps_a_bounded_previous_file() {
        let path =
            std::env::temp_dir().join(format!("kuractus-runtime-log-{}.log", uuid::Uuid::new_v4()));
        std::fs::write(&path, vec![b'x'; super::MAX_RUNTIME_LOG_BYTES as usize]).unwrap();

        append_runtime_log(&path, "new diagnostic entry").unwrap();

        assert_eq!(
            std::fs::metadata(format!("{}.1", path.display()))
                .unwrap()
                .len(),
            super::MAX_RUNTIME_LOG_BYTES
        );
        assert!(std::fs::read_to_string(path)
            .unwrap()
            .contains("new diagnostic entry"));
    }

    #[test]
    fn sqlite_storage_marker_uses_the_release_version_and_keeps_legacy_credential_identity() {
        let path = std::env::temp_dir().join(format!(
            "kuractus-storage-marker-{}.json",
            uuid::Uuid::new_v4()
        ));
        write_sqlite_storage_marker(&path).unwrap();
        let marker: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(marker["application_version"], APPLICATION_VERSION);
        assert_eq!(SERVICE_NAME, "com.aura.personal.desktop");
    }

    fn exit_command(code: i32) -> Command {
        #[cfg(windows)]
        {
            let mut command = Command::new("cmd.exe");
            command.args(["/C", &format!("exit {code}")]);
            command
        }
        #[cfg(not(windows))]
        {
            let mut command = Command::new("sh");
            command.args(["-c", &format!("exit {code}")]);
            command
        }
    }

    fn sleep_command() -> Command {
        #[cfg(windows)]
        {
            let mut command = Command::new("cmd.exe");
            command.args(["/C", "ping -n 30 127.0.0.1 >NUL"]);
            command
        }
        #[cfg(not(windows))]
        {
            let mut command = Command::new("sh");
            command.args(["-c", "sleep 30"]);
            command
        }
    }

    #[test]
    fn legacy_compose_uses_the_existing_project_and_passes_interpolation_credentials() {
        let command = super::legacy_postgres_compose(
            std::path::Path::new("legacy-compose.yaml"),
            "test-password",
        );
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            [
                "compose",
                "--project-name",
                "aura-desktop",
                "--file",
                "legacy-compose.yaml"
            ]
        );
        assert!(command.get_envs().any(|(name, value)| {
            name == super::LEGACY_POSTGRES_PASSWORD_ENV
                && value.is_some_and(|secret| secret == "test-password")
        }));
    }

    #[test]
    fn legacy_postgres_inspection_rejects_wrong_mounts_and_transitional_states() {
        use super::parse_legacy_postgres_status;

        assert!(parse_legacy_postgres_status("running aura_desktop_postgres_data").unwrap());
        assert!(!parse_legacy_postgres_status("exited aura_desktop_postgres_data").unwrap());
        assert!(parse_legacy_postgres_status("running dogfood_data").is_err());
        assert!(parse_legacy_postgres_status("paused aura_desktop_postgres_data").is_err());
    }

    #[test]
    fn provider_api_key_is_trimmed_and_blank_keys_are_ignored() {
        use super::normalize_provider_api_key;

        assert_eq!(
            normalize_provider_api_key(Some("  sk-deepseek-trimmed \r\n")).unwrap(),
            Some("sk-deepseek-trimmed")
        );
        assert_eq!(normalize_provider_api_key(Some("   \t\n  ")).unwrap(), None);
        assert_eq!(normalize_provider_api_key(None).unwrap(), None);

        let padded_max = format!("  {}  ", "k".repeat(4096));
        assert_eq!(
            normalize_provider_api_key(Some(&padded_max))
                .unwrap()
                .map(str::len),
            Some(4096)
        );
        let too_long = "k".repeat(4097);
        assert!(normalize_provider_api_key(Some(&too_long)).is_err());
    }
}
