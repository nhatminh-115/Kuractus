"""ModelRouter abstraction for routing requests to providers."""

from typing import Dict, Optional, Tuple
from app.core.errors import PrivacyBoundaryViolation, ProviderError
from app.core.settings import settings
from app.models.base import ModelRequest, ModelResponse, RoutingContext
from app.models.mock_provider import MockModelProvider
from app.models.openai_provider import OpenAICompatibleProvider
from app.models.anthropic_provider import AnthropicModelProvider
from app.models.provider import ModelProvider
from app.models.wire_capabilities import (
    DEEPSEEK_CONTEXT_WINDOW, DEEPSEEK_MODELS, local_endpoint, openai_compatible_settings, reasoning_support, tool_support,
)
from app.models.routing_policy import (
    DeterministicRoutingPolicy,
    ModelSelection,
    ProviderMetadata,
    RoutingPolicy,
)


class ModelRouter:
    """Routes model requests to appropriate provider adapters using a configurable policy."""

    def __init__(
        self,
        default_provider_name: str | None = None,
        default_provider: str | None = None,
        providers: Dict[str, ModelProvider] | None = None,
        policy: Optional[RoutingPolicy] = None,
    ) -> None:
        self._providers: Dict[str, ModelProvider] = {}
        self._metadata: Dict[str, ProviderMetadata] = {}
        self._policy = policy or DeterministicRoutingPolicy()
        self._default_provider_name = default_provider_name or default_provider or settings.MODEL_PROVIDER

        if providers:
            for p in providers.values():
                self.register_provider(p)
        else:
            # Register standard providers with metadata
            if not settings.DESKTOP_MODE or self._default_provider_name == "mock":
                self.register_provider(
                    MockModelProvider(),
                    ProviderMetadata(
                        name="mock",
                        capabilities=["general", "code", "reasoning", "research", "long_context", "fast", "local"],
                        cost_class="low",
                        latency_class="low",
                        privacy_status="local",
                        default_model="mock-default",
                        # The deterministic mock is a test/runtime fixture, not a
                        # discovered user model. Its bounded window is known.
                        context_window=32_768,
                        models=["mock-default", "mock-fast", "mock-pro"],
                        allow_arbitrary_models=True,
                        reasoning_support={"mock-pro": "high", "mock-default": "fixed_by_model"},
                        tool_support={"mock-pro": "supported", "mock-default": "supported", "mock-fast": "supported"},
                        vision_support={"mock-pro": True, "mock-default": False},
                        structured_output_support={"mock-pro": True, "mock-default": True},
                    ),
                )
            if settings.MODEL_PROVIDER == "anthropic":
                self.register_provider(
                    AnthropicModelProvider(
                        api_key=settings.ANTHROPIC_API_KEY,
                        base_url=settings.ANTHROPIC_BASE_URL,
                        model_name=settings.ANTHROPIC_MODEL_NAME,
                    ),
                    ProviderMetadata(
                        name="anthropic", capabilities=["general", "code", "reasoning", "research", "long_context"],
                        cost_class="medium", latency_class="medium", privacy_status="cloud",
                        default_model=settings.ANTHROPIC_MODEL_NAME,
                        models=[settings.ANTHROPIC_MODEL_NAME], allow_arbitrary_models=True,
                        tool_support={settings.ANTHROPIC_MODEL_NAME: tool_support("anthropic", settings.ANTHROPIC_MODEL_NAME)},
                        reasoning_support={settings.ANTHROPIC_MODEL_NAME: reasoning_support("anthropic", settings.ANTHROPIC_MODEL_NAME)},
                    ),
                )
            elif settings.MODEL_PROVIDER in {"gemini", "deepseek", "local"}:
                configured_provider = settings.MODEL_PROVIDER
                base_url, model_name, api_key = openai_compatible_settings(configured_provider)
                local = configured_provider == "local" and local_endpoint(base_url)
                self.register_provider(
                    OpenAICompatibleProvider(
                        api_key=api_key,
                        base_url=base_url,
                        model_name=model_name,
                        provider_name=configured_provider,
                    ),
                    ProviderMetadata(
                        name=configured_provider, capabilities=["general", "code", "reasoning", "research", "long_context"] if not local else ["general", "code", "reasoning", "research", "local"],
                        cost_class="low" if local else "medium", latency_class="low" if local else "medium",
                        privacy_status="local" if local else "cloud", default_model=model_name,
                        models=[model_name], allow_arbitrary_models=True,
                        context_window=DEEPSEEK_CONTEXT_WINDOW if configured_provider == "deepseek" and model_name in DEEPSEEK_MODELS else None,
                        tool_support={model_name: tool_support(configured_provider, model_name)},
                        reasoning_support={model_name: reasoning_support(configured_provider, model_name)},
                    ),
                )
            else:
                models = list(dict.fromkeys([settings.OPENAI_MODEL_NAME, "gpt-4o", "gpt-4o-mini", "o1", "o3-mini"]))
                self.register_provider(
                    OpenAICompatibleProvider(),
                    ProviderMetadata(
                        name="openai",
                        capabilities=["general", "code", "reasoning", "research", "long_context"],
                        cost_class="medium",
                        latency_class="medium",
                        privacy_status="cloud",
                        default_model=settings.OPENAI_MODEL_NAME or "gpt-4o",
                        models=models,
                        allow_arbitrary_models=True,
                        reasoning_support={model: reasoning_support("openai", model) for model in models},
                        tool_support={model: tool_support("openai", model) for model in models},
                    ),
                )

    def register_provider(
        self,
        provider: ModelProvider,
        metadata: Optional[ProviderMetadata] = None,
    ) -> None:
        """Register a provider instance with optional metadata."""
        self._providers[provider.name] = provider
        if metadata:
            self._metadata[provider.name] = metadata
        elif provider.name not in self._metadata:
            self._metadata[provider.name] = ProviderMetadata(
                name=provider.name,
                capabilities=["general"],
                default_model="default",
            )

    def get_provider(self, name: str | None = None) -> ModelProvider:
        """Retrieve provider by name, falling back to default."""
        target_name = name or self._default_provider_name
        if target_name not in self._providers:
            raise ProviderError(f"Model provider '{target_name}' is not registered.")
        return self._providers[target_name]

    def get_provider_metadata(self, name: str) -> ProviderMetadata | None:
        """Return the sanitized routing metadata for a registered provider."""
        return self._metadata.get(name)

    def select_model_for_task(
        self,
        context: Optional[RoutingContext],
    ) -> Tuple[ModelProvider, ModelSelection]:
        """Use deterministic routing policy to select provider and model for given context."""
        if self._default_provider_name == "unconfigured" and not (
            context and context.explicit_model_override
        ):
            raise ProviderError(
                "No model provider is configured. Open Kuractus Desktop settings and choose a provider before starting an AI run."
            )
        selection = self._policy.select(
            context=context,
            available_metadata=self._metadata,
            default_provider=self._default_provider_name,
        )
        provider = self.get_provider(selection.provider_name)
        return provider, selection

    async def route(
        self,
        request: ModelRequest,
        provider_name: str | None = None,
        routing_context: RoutingContext | None = None,
    ) -> ModelResponse:
        """Route request to the target provider with optional routing context and policy selection."""
        ctx = routing_context or request.routing_context
        if ctx and not request.routing_context:
            request.routing_context = ctx

        if provider_name:
            provider = self.get_provider(provider_name)
            if not request.selected_model and provider_name in self._metadata:
                request.selected_model = self._metadata[provider_name].default_model
        else:
            provider, selection = self.select_model_for_task(ctx)
            request.selected_model = selection.model_name
            request.selected_reasoning = selection.reasoning_effort_selected
            from app.core.logging import logger
            logger.info(
                f"Model routed to '{selection.provider_name}' ({selection.model_name}): {selection.reason}",
                extra={
                    "provider": selection.provider_name,
                    "model": selection.model_name,
                    "reason": selection.reason,
                    "reasoning_effort": selection.reasoning_effort_selected,
                    "run_id": ctx.run_id if ctx else None,
                },
            )

        if ctx:
            privacy = getattr(ctx.privacy_requirement, "value", ctx.privacy_requirement)
            provider_metadata = self._metadata.get(provider.name)
            provider_privacy = provider_metadata.privacy_status if provider_metadata else "unknown"
            if privacy in {"confidential", "local_only"} and provider_privacy not in {"local", "airgap"}:
                raise PrivacyBoundaryViolation(
                    f"Model provider '{provider.name}' does not satisfy the required {privacy} privacy boundary."
                )

        return await provider.generate(request)


# Singleton default router
model_router = ModelRouter()
