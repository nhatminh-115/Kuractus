"""Shared TLS configuration combining OS system trust stores with certifi roots."""

from functools import lru_cache
import ssl


@lru_cache(maxsize=1)
def default_ssl_context() -> ssl.SSLContext:
    """Return an SSLContext honoring both the OS certificate store and certifi roots."""
    context = ssl.create_default_context()
    context.check_hostname = True
    context.verify_mode = ssl.CERT_REQUIRED
    try:
        import certifi

        cafile = certifi.where()
        if cafile:
            context.load_verify_locations(cafile=cafile)
    except (ImportError, OSError, ssl.SSLError):
        # Minimal environments without certifi still retain system trust roots.
        pass
    return context
