"""Application settings and environment configuration."""

from pathlib import Path
from typing import Literal, Optional
from pydantic import Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


BEARER_TOKEN_CHARACTERS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~+/")


class Settings(BaseSettings):
    """Kuractus Application configuration settings."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # Application
    APP_NAME: str = "Kuractus — Personal Intelligence"
    APP_VERSION: str = "0.4.0"
    DEBUG: bool = False
    DESKTOP_MODE: bool = False
    AURA_DESKTOP_LOCAL_DATA_DIR: Path | None = None
    LOG_LEVEL: str = "INFO"
    CORS_ALLOWED_ORIGINS: str = "http://localhost:5173,http://127.0.0.1:5173"
    AURA_API_TOKEN: SecretStr | None = Field(
        default=None,
        description="Optional shared bearer token required for API and documentation routes.",
    )

    @field_validator("AURA_API_TOKEN", mode="before")
    @classmethod
    def validate_api_token(cls, value):
        if value is None or value == "":
            return None
        token = value.get_secret_value() if isinstance(value, SecretStr) else value
        if not isinstance(token, str):
            raise ValueError("AURA_API_TOKEN must be an ASCII HTTP Bearer token when configured.")
        token_body = token.rstrip("=")
        if len(token_body) < 32 or any(char not in BEARER_TOKEN_CHARACTERS for char in token_body):
            raise ValueError(
                "AURA_API_TOKEN must contain at least 32 ASCII Bearer token characters; "
                "only optional trailing '=' padding is allowed."
            )
        return value

    # Database
    # Default to SQLite for easy local testability; override via .env with PostgreSQL + pgvector
    DATABASE_URL: str = Field(
        default="sqlite+aiosqlite:///aura.db",
        description="Async SQLAlchemy database URL (e.g. postgresql+asyncpg://aura:aura@localhost:5432/aura)",
    )
    DATABASE_ECHO: bool = False

    # Workspace & Sandbox
    AURA_WORKSPACE_ROOT: Path = Field(
        default=Path("./workspace").resolve(),
        description="Root directory for isolated agent workspace operations",
    )
    AURA_SKILLS_DIR: Path | None = Field(
        default=None,
        description="Optional override directory for user-managed global Agent Skills (SKILL.md).",
    )
    AURA_HOOKS_CONFIG_PATH: Path | None = Field(
        default=None,
        description="Optional override file path for user-managed Governance Hooks configuration (hooks.json).",
    )
    AURA_USER_MEMORY_DIR: Path | None = Field(
        default=None,
        description="Optional override directory for file-backed Global User Memory (MEMORY.md and topic files).",
    )
    AURA_PROJECT_MEMORY_DIR: Path | None = Field(
        default=None,
        description="Optional override root directory for file-backed per-project memory (PROJECT_MEMORY.md and topic files).",
    )

    @field_validator("AURA_SKILLS_DIR", "AURA_HOOKS_CONFIG_PATH", "AURA_USER_MEMORY_DIR", "AURA_PROJECT_MEMORY_DIR", mode="before")
    @classmethod
    def validate_skills_dir(cls, value):
        if value is None or (isinstance(value, str) and not value.strip()):
            return None
        return value

    # LangGraph Checkpointing Database
    CHECKPOINT_DB_PATH: Path = Field(
        default=Path("./aura_checkpoints.db").resolve(),
        description="File path for durable LangGraph execution checkpoints",
    )

    # Checkpoint Security
    LANGGRAPH_STRICT_MSGPACK: bool = True

    # Model Provider Settings
    MODEL_PROVIDER: Literal["mock", "openai", "anthropic", "gemini", "deepseek", "local", "unconfigured"] = "mock"
    OPENAI_API_KEY: str | None = None
    OPENAI_BASE_URL: str = "https://api.openai.com/v1"
    OPENAI_MODEL_NAME: str = "gpt-4o-mini"
    ANTHROPIC_API_KEY: str | None = None
    ANTHROPIC_BASE_URL: str = "https://api.anthropic.com/v1"
    ANTHROPIC_MODEL_NAME: str = "claude-sonnet-4-6"
    GEMINI_BASE_URL: str = "https://generativelanguage.googleapis.com/v1beta/openai"
    GEMINI_MODEL_NAME: str = "gemini-2.5-flash"
    GEMINI_API_KEY: str | None = None
    DEEPSEEK_API_KEY: SecretStr | None = None
    DEEPSEEK_BASE_URL: str = "https://api.deepseek.com"
    DEEPSEEK_MODEL_NAME: str = "deepseek-flash"
    LOCAL_MODEL_BASE_URL: str = "http://127.0.0.1:11434/v1"
    LOCAL_MODEL_NAME: str = "llama3.2"
    LOCAL_MODEL_API_KEY: str | None = None
    OLLAMA_BASE_URL: str = "http://127.0.0.1:11434/v1"
    LMSTUDIO_BASE_URL: str = "http://127.0.0.1:1234/v1"
    MODEL_TEMPERATURE: float = 0.0
    MODEL_MAX_TOKENS: int = 65_536
    MODEL_REQUEST_TIMEOUT_SECONDS: float = Field(
        default=60.0,
        gt=0,
        le=600,
        description="HTTP timeout for OpenAI-compatible chat completions, in seconds",
    )

    # Embedding Provider Settings
    EMBEDDING_PROVIDER: Literal["disabled", "local", "mock", "openai"] = "disabled"
    LOCAL_EMBEDDING_MODEL_DIR: Path | None = None
    EMBEDDING_MODEL_NAME: str = "text-embedding-3-small"
    EMBEDDING_DIMENSION: int = 1536

    # Model Context Protocol (MCP) Settings
    MCP_CONFIG_PATH: Optional[Path] = Field(
        default=Path("./mcp_servers.json"),
        description="Path to MCP servers configuration file (JSON or YAML)",
    )

    # Research Provider Settings
    RESEARCH_PROVIDER_MODE: Literal["offline", "deterministic", "live"] = "deterministic"
    SEMANTIC_SCHOLAR_API_KEY: Optional[str] = None
    RESEARCH_HTTP_TIMEOUT_SECONDS: float = 30.0
    RESEARCH_MAX_PDF_BYTES: int = 15 * 1024 * 1024  # 15 MB
    RESEARCH_MAX_PDF_PAGES: int = 50
    RESEARCH_MAX_EXTRACTED_CHARS: int = 500_000
    ARXIV_MIN_REQUEST_INTERVAL_SECONDS: float = 3.0

    # General Internet search is separate from academic Research.
    WEB_SEARCH_PROVIDER: Literal["disabled", "tavily"] = "disabled"
    TAVILY_API_KEY: SecretStr | None = None

    # 2-Tier Hybrid Context Compaction
    COMPACTION_MICRO_TOKEN_THRESHOLD: int = Field(
        default=60_000,
        ge=1000,
        description="Estimated working prompt token threshold for proactive Tier-1 tool micro-compaction.",
    )
    COMPACTION_MICRO_MIN_SAVINGS_TOKENS: int = Field(
        default=6_000,
        ge=0,
        description="Minimum reclaimable tokens required for proactive Tier-1 micro-compaction to preserve KV cache.",
    )
    COMPACTION_OUTPUT_RESERVE_TOKENS: int = Field(
        default=16_384,
        ge=512,
        description="Dedicated output token reserve used only for context allocation and compaction trigger math.",
    )
    COMPACTION_SOFT_TOKEN_THRESHOLD: int = Field(
        default=160_000,
        ge=2000,
        description="Soft token cap triggering Tier-2 compaction on large-context models.",
    )
    COMPACTION_TARGET_TOKEN_BUDGET: int = Field(
        default=50_000,
        ge=1000,
        description="Target post-compaction working prompt token budget for large-context models.",
    )
    TOOL_OUTPUT_OFFLOAD_CHAR_THRESHOLD: int = Field(
        default=16_000,
        ge=2_000,
        description="Character threshold above which oversized raw tool outputs are offloaded to workspace disk.",
    )


# Singleton global settings instance
settings = Settings()


def resolve_user_skills_dir() -> Path:
    """Resolve the persistent directory for user-managed global Agent Skills."""
    if settings.AURA_SKILLS_DIR is not None:
        return Path(settings.AURA_SKILLS_DIR).expanduser().resolve()
    if settings.AURA_DESKTOP_LOCAL_DATA_DIR is not None:
        return Path(settings.AURA_DESKTOP_LOCAL_DATA_DIR).expanduser().resolve() / "skills"
    return Path(settings.AURA_WORKSPACE_ROOT).expanduser().resolve().parent / ".kuractus" / "skills"


def resolve_hooks_config_path() -> Path:
    """Resolve the persistent JSON config path for Governance Hooks."""
    if settings.AURA_HOOKS_CONFIG_PATH is not None:
        return Path(settings.AURA_HOOKS_CONFIG_PATH).expanduser().resolve()
    if settings.AURA_DESKTOP_LOCAL_DATA_DIR is not None:
        return Path(settings.AURA_DESKTOP_LOCAL_DATA_DIR).expanduser().resolve() / "hooks.json"
    return Path(settings.AURA_WORKSPACE_ROOT).expanduser().resolve().parent / ".kuractus" / "hooks.json"


def resolve_user_memory_dir() -> Path:
    """Resolve the persistent directory for transparent file-backed Global User Memory."""
    if settings.AURA_USER_MEMORY_DIR is not None:
        return Path(settings.AURA_USER_MEMORY_DIR).expanduser().resolve()
    if settings.AURA_DESKTOP_LOCAL_DATA_DIR is not None:
        return Path(settings.AURA_DESKTOP_LOCAL_DATA_DIR).expanduser().resolve() / "memory" / "user"
    return Path(settings.AURA_WORKSPACE_ROOT).expanduser().resolve().parent / ".kuractus" / "memory" / "user"


def resolve_project_memory_root() -> Path:
    """Resolve the persistent root directory for isolated per-project file-backed memory."""
    if settings.AURA_PROJECT_MEMORY_DIR is not None:
        return Path(settings.AURA_PROJECT_MEMORY_DIR).expanduser().resolve()
    if settings.AURA_DESKTOP_LOCAL_DATA_DIR is not None:
        return Path(settings.AURA_DESKTOP_LOCAL_DATA_DIR).expanduser().resolve() / "memory" / "projects"
    return Path(settings.AURA_WORKSPACE_ROOT).expanduser().resolve().parent / ".kuractus" / "memory" / "projects"

# Enforce LangGraph checkpoint security: restrict msgpack deserialization to SAFE_MSGPACK_TYPES
import os
if settings.LANGGRAPH_STRICT_MSGPACK:
    os.environ["LANGGRAPH_STRICT_MSGPACK"] = "true"
