"""Unit tests for the capability permission policy."""

import pytest
from app.approvals.capabilities import Capability
from app.approvals.policy import PermissionDecision, PermissionPolicy


def test_permission_read_automatic():
    policy = PermissionPolicy()
    decision = policy.evaluate([Capability.FILESYSTEM_READ.value], risk_level="LOW")
    assert decision == PermissionDecision.AUTOMATIC


def test_permission_write_requires_approval():
    policy = PermissionPolicy()
    decision = policy.evaluate([Capability.FILESYSTEM_WRITE.value], risk_level="HIGH")
    assert decision == PermissionDecision.REQUIRES_APPROVAL


def test_permission_shell_requires_approval():
    policy = PermissionPolicy()
    decision = policy.evaluate([Capability.SHELL_EXECUTE.value], risk_level="HIGH")
    assert decision == PermissionDecision.REQUIRES_APPROVAL


def test_permission_high_risk_requires_approval():
    policy = PermissionPolicy()
    # Even if capability is read, high risk level forces approval
    decision = policy.evaluate([Capability.FILESYSTEM_READ.value], risk_level="HIGH")
    assert decision == PermissionDecision.REQUIRES_APPROVAL


def test_permission_unknown_capability_requires_approval():
    policy = PermissionPolicy()
    decision = policy.evaluate(["unknown.danger.capability"], risk_level="LOW")
    assert decision == PermissionDecision.REQUIRES_APPROVAL


@pytest.mark.parametrize(
    "capability",
    [
        Capability.NETWORK_ACCESS.value,
        Capability.WORKSPACE_ARTIFACT_WRITE.value,
    ],
)
def test_permission_low_risk_web_and_artifact_automatic(capability):
    policy = PermissionPolicy()
    assert policy.evaluate([capability], risk_level="LOW") == PermissionDecision.AUTOMATIC
    # High/Critical risk still forces approval regardless of capability
    assert policy.evaluate([capability], risk_level="HIGH") == PermissionDecision.REQUIRES_APPROVAL
    assert policy.evaluate([capability], risk_level="CRITICAL") == PermissionDecision.REQUIRES_APPROVAL


@pytest.mark.parametrize(
    "capability",
    [
        Capability.FILESYSTEM_WRITE.value,
        Capability.SHELL_EXECUTE.value,
        Capability.SANDBOX_EXECUTE.value,
        Capability.GIT_WRITE.value,
        Capability.EMAIL_SEND.value,
        Capability.MCP_EXECUTE.value,
    ],
)
def test_permission_high_impact_capabilities_require_approval(capability):
    policy = PermissionPolicy()
    assert policy.evaluate([capability], risk_level="LOW") == PermissionDecision.REQUIRES_APPROVAL
    assert policy.evaluate([capability], risk_level="MEDIUM") == PermissionDecision.REQUIRES_APPROVAL


def test_permission_registered_tools_match_option_a_and_constraint_override(monkeypatch):
    from pydantic import SecretStr
    from app.core.settings import settings
    from app.orchestrator.nodes import _permission
    from app.tools.registry import ToolRegistry

    monkeypatch.setattr(settings, "WEB_SEARCH_PROVIDER", "tavily")
    monkeypatch.setattr(settings, "TAVILY_API_KEY", SecretStr("test-tavily-key"))
    registry = ToolRegistry()

    for auto_tool_name in ("web_search", "web_fetch", "create_artifact", "read_workspace_file"):
        tool = registry.get(auto_tool_name)
        assert tool is not None
        assert _permission({"execution_constraints": {}}, tool) == PermissionDecision.AUTOMATIC
        # Enabling "Ask before using tools" forces approval for all tools.
        assert _permission({"execution_constraints": {"approval_required": True}}, tool) == PermissionDecision.REQUIRES_APPROVAL

    for gated_tool_name in ("write_workspace_file", "sandbox_shell_execute", "sandbox_python_execute"):
        tool = registry.get(gated_tool_name)
        assert tool is not None
        assert _permission({"execution_constraints": {}}, tool) == PermissionDecision.REQUIRES_APPROVAL
