from app.api.server import create_app
from app.core.settings import settings
from desktop.sidecar_entry import desktop_shutdown_route_registered


def test_desktop_self_test_detects_shutdown_route_in_included_router(monkeypatch):
    monkeypatch.setattr(settings, "DESKTOP_MODE", True)

    app = create_app()

    assert desktop_shutdown_route_registered(app)
