"""Unit tests for shared OS and certifi TLS context configuration."""

import ssl

from app.core.tls import default_ssl_context


def test_default_ssl_context_enforces_hostname_and_cert_verification():
    context = default_ssl_context()

    assert isinstance(context, ssl.SSLContext)
    assert context.check_hostname is True
    assert context.verify_mode == ssl.CERT_REQUIRED
    assert default_ssl_context() is context


def test_default_ssl_context_loads_ca_certificates():
    stats = default_ssl_context().cert_store_stats()

    assert stats["x509_ca"] > 0
    assert stats["x509"] > 0


def test_default_ssl_context_still_verifies_when_certifi_lookup_fails(monkeypatch):
    default_ssl_context.cache_clear()
    try:
        monkeypatch.setattr("certifi.where", lambda: (_ for _ in ()).throw(OSError("missing certifi")))
        context = default_ssl_context()
        assert isinstance(context, ssl.SSLContext)
        assert context.check_hostname is True
        assert context.verify_mode == ssl.CERT_REQUIRED
    finally:
        default_ssl_context.cache_clear()
