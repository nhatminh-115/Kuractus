"""Factory for resolving the active research source provider based on runtime configuration."""

from typing import Optional

from app.core.logging import logger
from app.core.settings import settings
from app.research.corpus import corpus_engine
from app.research.provider import OfflineResearchProvider, ResearchSourceProvider
from app.research.providers.composite import CompositeResearchProvider
from app.research.providers.crossref import CrossrefResearchProvider


def create_research_provider(mode: Optional[str] = None) -> ResearchSourceProvider:
    """Create and return the active ResearchSourceProvider.
    
    Modes:
    - 'offline': Workspace context only; no search provider.
    - 'deterministic': Offline indexed fixture corpus for deterministic testing & CI.
    - 'live': Real scholarly network provider combining Semantic Scholar, arXiv, and Crossref metadata.
    """
    effective_mode = mode or getattr(settings, "RESEARCH_PROVIDER_MODE", "deterministic")
    if effective_mode == "offline":
        return OfflineResearchProvider()
    if effective_mode == "live":
        logger.info("Initializing Live CompositeResearchProvider (Semantic Scholar + arXiv + Crossref metadata)")
        return CompositeResearchProvider(crossref_provider=CrossrefResearchProvider())

    logger.debug("Using DeterministicResearchProvider (Offline Fixtures)")
    return corpus_engine


def get_default_research_provider() -> ResearchSourceProvider:
    """Convenience getter for the default configured research provider."""
    return create_research_provider()
