"""Root skill discovery and bounded execution-plan controls."""

from __future__ import annotations

from typing import Any

from app.core.errors import ToolError
from app.models.base import ToolDefinition
from app.orchestrator.skills_registry import SkillRecord, SkillRegistry, skill_registry
from app.orchestrator.state import AgentState
from app.orchestrator.task_policy import ExecutionConstraints
from app.tools.registry import ToolRegistry
from app.web_search.sources import WEB_TOOLS


def build_prepare_task_tool(active_skills: SkillRegistry | None = None) -> ToolDefinition:
    """Build the prepare_task control tool dynamically from currently enabled global skills."""
    reg = active_skills or skill_registry
    enabled_names = [record.name for record in reg.list_enabled_skills()]
    skills_schema: dict[str, Any] = {
        "type": "array",
        "uniqueItems": True,
        "items": {"type": "string", "enum": enabled_names} if enabled_names else {"type": "string"},
    }
    if not enabled_names:
        skills_schema["maxItems"] = 0
    return ToolDefinition(
        name="prepare_task",
        description=(
            "Record intent and complexity and load only the relevant skills or connected capabilities. "
            "For dependent work, include a short ordered plan; each step depends on the preceding step."
        ),
        parameters={
            "type": "object",
            "additionalProperties": False,
            "required": ["intent", "complexity", "skills"],
            "properties": {
                "intent": {"type": "string", "minLength": 1, "maxLength": 240},
                "complexity": {"enum": ["simple", "medium", "complex"]},
                "skills": skills_schema,
                "capabilities": {
                    "type": "array",
                    "maxItems": 8,
                    "uniqueItems": True,
                    "items": {"type": "string", "minLength": 1, "maxLength": 128},
                },
                "steps": {
                    "type": "array",
                    "maxItems": 8,
                    "items": {
                        "type": "object",
                        "additionalProperties": False,
                        "required": ["action", "check", "tool_backed"],
                        "properties": {
                            "action": {"type": "string", "minLength": 1, "maxLength": 240},
                            "check": {"type": "string", "minLength": 1, "maxLength": 240},
                            "tool_backed": {"type": "boolean"},
                        },
                    },
                },
            },
        },
    )


PREPARE_TASK = build_prepare_task_tool()

VERIFY_STEP = ToolDefinition(
    name="verify_task_step",
    description=(
        "Record a plan step's outcome after checking its acceptance criterion. Provide successful "
        "observation IDs for tool-backed steps. Mark blocked work honestly."
    ),
    parameters={
        "type": "object",
        "additionalProperties": False,
        "required": ["step", "status", "finding"],
        "properties": {
            "step": {"type": "integer", "minimum": 1, "maximum": 8},
            "status": {"enum": ["verified", "blocked"]},
            "finding": {"type": "string", "minLength": 1, "maxLength": 240},
            "observations": {
                "type": "array",
                "maxItems": 8,
                "uniqueItems": True,
                "items": {"type": "string", "minLength": 1, "maxLength": 128},
            },
        },
    },
)
CONTROLS = {tool.name: tool for tool in (PREPARE_TASK, VERIFY_STEP)}


def skill_catalog(registry: ToolRegistry, active_skills: SkillRegistry | None = None) -> str:
    """Describe enabled skill frontmatter metadata deterministically without full Markdown bodies."""
    reg = active_skills or skill_registry
    enabled_skills = reg.list_enabled_skills()
    skills = [f"{record.name}: {record.description}" for record in enabled_skills]
    native = {cap for record in enabled_skills for cap in record.capabilities}
    connected = sorted({
        cap for provider in registry.capability_providers.list_providers() if provider.enabled
        for cap in registry.capability_providers.get_capability_tools(provider.provider_id)
        if cap not in native and registry.resolve_available_capabilities([cap])
    })
    lines = [
        "Answer a self-contained request directly. For work requiring tools, or a multi-step deliverable, "
        "first call prepare_task. Select only useful skills and capabilities. Use an ordered plan when steps "
        "depend on each other. Delegate only substantial independent work that benefits from a specialist, in its own tool turn. "
        "Check tool results and each plan criterion before reporting completion. State which steps are blocked.",
    ]
    if skills:
        lines.extend(skills)
    else:
        lines.append("Enabled skills: none")
    lines.append("Other connected capabilities: " + (", ".join(connected[:40]) or "none"))
    return "\n".join(lines)


def scoped_tool_names(state: AgentState, registry: ToolRegistry) -> set[str]:
    assessment = state.get("task_assessment") or {}
    names = set(registry.resolve_available_capabilities(assessment.get("capabilities", [])))
    if assessment.get("complexity") == "complex" and set(assessment.get("skills", [])) & {"coding", "research"}:
        names.add("delegate_task")
    return names


def prepare_task(
    state: AgentState,
    args: dict[str, Any],
    registry: ToolRegistry,
    active_skills: SkillRegistry | None = None,
) -> tuple[dict[str, Any], str]:
    reg = active_skills or skill_registry
    previous = state.get("task_assessment") or {}
    requested_skills = list(args.get("skills") or [])
    resolved_records: dict[str, SkillRecord] = {}
    for name in requested_skills:
        record = reg.get_skill(name)
        if record is None or not record.enabled:
            raise ToolError(f"Skill '{name}' is unavailable or disabled.")
        resolved_records[name] = record

    new_skills = [name for name in requested_skills if name not in previous.get("skills", [])]
    steps = previous.get("steps", [])
    requested_steps = args.get("steps", [])
    if steps and requested_steps:
        raise ToolError("The existing plan remains active. Report progress with verify_task_step.")
    if not steps and args["complexity"] == "complex" and len(requested_steps) < 2:
        raise ToolError("Complex work requires at least two ordered steps with checks.")
    steps = steps or [{**step, "status": "pending"} for step in requested_steps]
    requested_caps = args.get("capabilities", [])
    unavailable = [cap for cap in requested_caps if not registry.resolve_available_capabilities([cap])]
    if unavailable:
        raise ToolError("A requested capability has no enabled provider. Use the current capability catalog.")
    capabilities = list(dict.fromkeys([
        *previous.get("capabilities", []),
        *requested_caps,
        *(cap for name in new_skills for cap in resolved_records[name].capabilities),
    ]))
    assessment = {
        "intent": args["intent"],
        "complexity": args["complexity"],
        "scope": state.get("project_name"),
        "skills": [*previous.get("skills", []), *new_skills],
        "capabilities": capabilities,
        "steps": steps,
    }
    constraints = ExecutionConstraints.model_validate(state.get("execution_constraints") or {})
    available = sorted(
        name for name in scoped_tool_names({**state, "task_assessment": assessment}, registry)
        if (tool := registry.get(name)) is not None and not constraints.blocks(tool)
        and not (name in WEB_TOOLS and (constraints.local_only or state.get("public_web_tainted")))
    )
    instructions = [resolved_records[name].body.strip() for name in new_skills]
    output = "\n\n".join(["Available tools for the next turn: " + (", ".join(available) or "none"), *instructions])
    return assessment, output


def verify_step(state: AgentState, args: dict[str, Any]) -> dict[str, Any]:
    assessment = state.get("task_assessment") or {}
    steps = assessment.get("steps", [])
    index = args["step"] - 1
    if index >= len(steps):
        raise ToolError("There is no such step in the active plan.")
    if args["status"] == "verified" and any(step["status"] != "verified" for step in steps[:index]):
        raise ToolError("Verify earlier dependencies before completing this step.")
    step = steps[index]
    observations = args.get("observations", [])
    successful = state.get("successful_observations", [])
    if args["status"] == "verified" and (
        (step["tool_backed"] and not observations) or any(item not in successful for item in observations)
    ):
        raise ToolError("Verification requires successful observations from this run.")
    return {**assessment, "steps": [
        *steps[:index],
        {**step, "status": args["status"], "finding": args["finding"], "observations": observations},
        *steps[index + 1:],
    ]}
