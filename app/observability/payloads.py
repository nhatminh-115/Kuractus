"""Privacy-preserving projections for persisted operational run events."""

from typing import Any
from app.models.provider_diagnostics import sanitize_model_invocation

SAFE_OPERATIONAL_ERROR_CODES = frozenset({
    "research_providers_unavailable",
    "privacy_boundary_violation",
})
SAFE_RESEARCH_PROVIDER_NAMES = frozenset({"Semantic Scholar", "arXiv", "Crossref"})


def safe_operational_error_metadata(metadata: object) -> dict[str, Any]:
    """Project only explicitly approved, non-content tool failure metadata."""
    if not isinstance(metadata, dict) or metadata.get("error_code") not in SAFE_OPERATIONAL_ERROR_CODES:
        return {}
    safe: dict[str, Any] = {"error_code": metadata["error_code"]}
    failed_providers = metadata.get("failed_providers")
    if isinstance(failed_providers, list):
        providers = list(dict.fromkeys(
            name for name in failed_providers
            if isinstance(name, str) and name in SAFE_RESEARCH_PROVIDER_NAMES
        ))
        if providers:
            safe["failed_providers"] = providers
    return safe


def sanitize_trace_payload(event_type: str, payload: object) -> dict[str, Any]:
    """Keep operational provenance while excluding prompts, arguments, and content."""
    if not isinstance(payload, dict):
        return {}

    def pick(source: dict[str, Any], keys: tuple[str, ...]) -> dict[str, Any]:
        return {key: source[key] for key in keys if key in source}

    if event_type == "request_received":
        return pick(payload, ("session_id", "parent_run_id", "specialist", "trigger_event_id"))
    if event_type == "run_executor_started":
        source = payload.get("source")
        return {"source": source} if source in {"chat", "event"} else {}
    if event_type == "run_recovered":
        safe: dict[str, Any] = {}
        action = payload.get("recovery_action")
        if action in {
            "waiting_for_approval", "waiting_for_routing_confirmation",
            "completed", "failed", "cancelled",
        }:
            safe["recovery_action"] = action
        source = payload.get("source")
        if source in {"terminal_checkpoint", "cancel_request"}:
            safe["source"] = source
        return safe
    if event_type == "run_interrupted":
        safe = {"recovery_action": "failed_safe"} if payload.get("recovery_action") == "failed_safe" else {}
        error_category = payload.get("error_category")
        if error_category in {"executor_lost", "orphaned_child"}:
            safe["error_category"] = error_category
        return safe
    if event_type == "routing_profile_resolved":
        return pick(payload, (
            "profile_id", "profile_version", "winning_scope", "role", "is_lock_all",
            "privacy_policy", "fallback_policy", "explicit_model_override",
            "reasoning_policy", "reasoning_effort",
        ))
    if event_type == "model_selected":
        return pick(payload, (
            "agent_role", "task_type", "provider", "model", "profile_id", "profile_version",
            "winning_scope", "selection_reason", "privacy", "fallback_policy", "context_window",
            "estimated_input_tokens", "reserved_output_tokens", "required_context_window",
            "required_capabilities", "requires_tools", "requires_vision",
            "requires_structured_output", "requires_long_context",
        ))
    if event_type == "context_compiled":
        safe = pick(payload, (
            "estimated_tokens", "character_count", "privacy_requirement", "required_capabilities",
            "required_tool_capabilities", "resolved_tool_names",
        ))
        objects = payload.get("objects")
        if isinstance(objects, list):
            safe["objects"] = [
                {
                    "object_id": row["object_id"],
                    "object_type": row["object_type"],
                    "selected_by_user": row.get("selected_by_user") is True,
                    **({"source_object_ids": [value for value in row["source_object_ids"] if isinstance(value, str)]}
                       if isinstance(row.get("source_object_ids"), list) else {}),
                    **({"selected_sections": {
                        key: value for key, value in row["selected_sections"].items()
                        if isinstance(key, str) and (value is None or isinstance(value, bool))
                    }} if isinstance(row.get("selected_sections"), dict) else {}),
                }
                for row in objects[:128]
                if isinstance(row, dict)
                and isinstance(row.get("object_id"), str)
                and isinstance(row.get("object_type"), str)
            ]
        sources = payload.get("privacy_sources")
        if isinstance(sources, list):
            safe["privacy_sources"] = [
                {"object_id": row["object_id"], "privacy_policy": row["privacy_policy"]}
                for row in sources[:128]
                if isinstance(row, dict)
                and isinstance(row.get("object_id"), str)
                and isinstance(row.get("privacy_policy"), str)
            ]
        requirements = payload.get("capability_requirements")
        if isinstance(requirements, dict):
            safe["capability_requirements"] = pick(requirements, (
                "requires_tools", "requires_vision", "requires_structured_output", "requires_long_context",
            ))
        return safe
    if event_type == "context_loaded":
        safe = pick(payload, (
            "context_count", "history_length", "compiled_object_count",
            "project_memory_privacy", "memory_privacy_requirement",
        ))
        raw_profile_ids = payload.get("profile_memory_ids")
        if isinstance(raw_profile_ids, dict):
            safe["profile_memory_ids"] = list(dict.fromkeys(
                value for value in raw_profile_ids.values() if isinstance(value, str) and value
            ))[:128]
        for field in ("project_memory_ids", "episode_memory_ids"):
            values = payload.get(field)
            if isinstance(values, list):
                safe[field] = list(dict.fromkeys(value for value in values if isinstance(value, str) and value))[:128]
        raw_semantic_ids = payload.get("semantic_memory_ids")
        if isinstance(raw_semantic_ids, list):
            safe["semantic_memory_ids"] = list(dict.fromkeys(
                value for group in raw_semantic_ids if isinstance(group, list)
                for value in group if isinstance(value, str) and value
            ))[:128]
        sources = payload.get("memory_privacy_sources")
        if isinstance(sources, list):
            safe["memory_privacy_sources"] = [
                {"memory_id": row["memory_id"], "privacy_policy": row["privacy_policy"]}
                for row in sources[:128]
                if isinstance(row, dict)
                and isinstance(row.get("memory_id"), str)
                and isinstance(row.get("privacy_policy"), str)
            ]
        return safe
    if event_type == "context_package_compiled":
        safe: dict[str, Any] = {}
        budget = payload.get("budget")
        if isinstance(budget, dict):
            safe_budget: dict[str, Any] = {}
            integer_fields = (
                "model_context_window", "effective_context_window", "system_tokens", "tool_tokens",
                "user_tokens", "conversation_tokens", "reserved_output_tokens", "safety_margin_tokens",
                "available_context_tokens", "estimated_context_tokens", "remaining_context_tokens",
            )
            for field in integer_fields:
                value = budget.get(field)
                if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
                    safe_budget[field] = value
            if budget.get("model_context_window") is None:
                safe_budget["model_context_window"] = None
            if budget.get("context_window_source") in {"model_metadata", "conservative_fallback"}:
                safe_budget["context_window_source"] = budget["context_window_source"]
            tokenizer = budget.get("tokenizer")
            if isinstance(tokenizer, str) and len(tokenizer) <= 64:
                safe_budget["tokenizer"] = tokenizer
            safe["budget"] = safe_budget
        for field in ("candidate_count", "included_item_count", "excluded_item_count"):
            value = payload.get(field)
            if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
                safe[field] = value
        safe["version"] = 1
        project_name = payload.get("project_name")
        if isinstance(project_name, str):
            safe["project_name"] = project_name[:128]
        privacy = payload.get("privacy_requirement")
        if isinstance(privacy, str) and privacy in {"public", "internal", "confidential", "local_only"}:
            safe["privacy_requirement"] = privacy
        privacy_sources = payload.get("privacy_sources")
        if isinstance(privacy_sources, list):
            safe["privacy_sources"] = [
                {"object_id": row["object_id"][:128], "privacy_policy": row["privacy_policy"]}
                for row in privacy_sources[:256]
                if isinstance(row, dict)
                and isinstance(row.get("object_id"), str)
                and isinstance(row.get("privacy_policy"), str)
                and row.get("privacy_policy") in {"public", "internal", "confidential", "local_only"}
            ]

        valid_priorities = {
            "explicit_selection", "user_authored_note", "context_bridge", "required_ancestry",
            "verified_research_evidence", "project_memory", "external_retrieved", "optional_execution",
        }

        def safe_ids(values: object, limit: int = 256) -> list[str]:
            if not isinstance(values, list):
                return []
            return list(dict.fromkeys(value[:128] for value in values if isinstance(value, str) and value))[:limit]

        safe["selected_item_ids"] = safe_ids(payload.get("selected_item_ids"))
        priority_classes = payload.get("priority_classes")
        if isinstance(priority_classes, dict):
            safe["priority_classes"] = {
                key: safe_ids(value)
                for key, value in priority_classes.items()
                if isinstance(key, str) and key in valid_priorities and isinstance(value, list)
            }
        scores = payload.get("scores")
        if isinstance(scores, dict):
            safe_scores: dict[str, dict[str, Any]] = {}
            for item_id, score in list(scores.items())[:256]:
                if not isinstance(item_id, str) or not isinstance(score, dict):
                    continue
                row: dict[str, Any] = {}
                for field in ("relevance", "freshness", "authority", "utility", "weighted_total"):
                    value = score.get(field)
                    if value is None and field != "weighted_total":
                        row[field] = None
                    elif isinstance(value, (int, float)) and not isinstance(value, bool):
                        row[field] = float(value)
                priority = score.get("priority_class")
                if isinstance(priority, str) and priority in valid_priorities:
                    row["priority_class"] = priority
                safe_scores[item_id[:128]] = row
            safe["scores"] = safe_scores
        included = payload.get("included_objects")
        if isinstance(included, list):
            rows = []
            for item in included[:256]:
                if not isinstance(item, dict):
                    continue
                item_id = item.get("item_id")
                source_type = item.get("source_type")
                if not isinstance(item_id, str) or not isinstance(source_type, str):
                    continue
                row = {
                    "item_id": item_id[:128],
                    "source_type": source_type[:64],
                    "selected_by_user": item.get("selected_by_user") is True,
                    "source_object_ids": safe_ids(item.get("source_object_ids"), 64),
                    "priority_class": item.get("priority_class") if isinstance(item.get("priority_class"), str) and item.get("priority_class") in valid_priorities else "project_memory",
                }
                for field in ("source_id", "object_id", "project_id"):
                    value = item.get(field)
                    if isinstance(value, str):
                        row[field] = value[:128]
                sections = item.get("selected_sections")
                if isinstance(sections, dict):
                    row["selected_sections"] = {
                        key: value for key, value in sections.items()
                        if isinstance(key, str) and (value is None or isinstance(value, bool))
                    }
                tokens = item.get("estimated_tokens")
                if isinstance(tokens, int) and not isinstance(tokens, bool) and tokens >= 0:
                    row["estimated_tokens"] = tokens
                rows.append(row)
            safe["included_objects"] = rows
        exclusions = payload.get("exclusions")
        valid_reasons = {
            "out_of_scope", "privacy_blocked", "capability_mismatch", "duplicate", "lower_priority",
            "stale", "over_budget", "invalid_provenance", "unsupported_type", "unsupported_scope", "invalid_scope",
        }
        if isinstance(exclusions, list):
            safe["exclusions"] = [
                {"item_id": row["item_id"][:128], "reason": row["reason"]}
                for row in exclusions[:256]
                if isinstance(row, dict)
                and isinstance(row.get("item_id"), str)
                and isinstance(row.get("reason"), str)
                and row.get("reason") in valid_reasons
            ]
        transformations = payload.get("transformations")
        valid_transformations = {"exact_duplicate_merge", "extractive_sentences"}
        if isinstance(transformations, list):
            safe["transformations"] = [
                {
                    "item_id": row["item_id"][:128],
                    "transformation": row["transformation"],
                    "original_tokens": row["original_tokens"],
                    "final_tokens": row["final_tokens"],
                    "provenance": safe_ids(row.get("provenance"), 64),
                }
                for row in transformations[:256]
                if isinstance(row, dict)
                and isinstance(row.get("item_id"), str)
                and isinstance(row.get("transformation"), str)
                and row.get("transformation") in valid_transformations
                and isinstance(row.get("original_tokens"), int)
                and isinstance(row.get("final_tokens"), int)
            ]
        return safe
    if event_type == "reasoning_effort_selected":
        return pick(payload, ("policy_mode", "configured_bounds", "selected_effort"))
    if event_type == "fallback_considered":
        return pick(payload, ("fallback_policy", "primary_provider", "selected_provider", "candidate_model"))
    if event_type == "fallback_blocked":
        return pick(payload, ("policy", "error_type", "privacy_boundary", "proposed_provider", "proposed_model"))
    if event_type == "context_window_blocked":
        return pick(payload, ("provider", "model", "estimated_input_tokens", "reserved_output_tokens", "context_window"))
    if event_type == "context_compacted":
        safe = pick(payload, ("strategy", "before_estimated_tokens", "after_estimated_tokens", "compacted_messages"))
        if safe.get("strategy") not in {"llm_structured", "extractive", "micro_tool_prune"}:
            safe.pop("strategy", None)
        for key in ("before_estimated_tokens", "after_estimated_tokens", "compacted_messages"):
            value = safe.get(key)
            if not isinstance(value, int) or isinstance(value, bool) or value < 0:
                safe.pop(key, None)
        return safe
    if event_type == "model_called":
        safe = pick(payload, ("round", "messages_count", "tools_count", "estimated_input_tokens", "context_window"))
        decision = payload.get("routing_decision")
        if isinstance(decision, dict):
            safe["routing_decision"] = pick(decision, ("provider", "model", "reason"))
        return safe
    if event_type == "model_invocation":
        return sanitize_model_invocation(payload)
    if event_type == "model_response_received":
        safe = pick(payload, (
            "provider",
            "model",
            "prompt_tokens",
            "completion_tokens",
            "total_tokens",
            "cached_prompt_tokens",
            "cache_creation_tokens",
            "duration_ms",
        ))
        for key in (
            "prompt_tokens",
            "completion_tokens",
            "total_tokens",
            "cached_prompt_tokens",
            "cache_creation_tokens",
            "duration_ms",
        ):
            value = safe.get(key)
            if not isinstance(value, int) or isinstance(value, bool) or value < 0:
                safe.pop(key, None)
        return safe
    if event_type == "response_generated":
        return pick(payload, ("response_length", "step"))
    if event_type == "tool_requested":
        return pick(payload, ("tool", "tool_name", "tool_call_id"))
    if event_type == "tool_executed":
        safe = pick(payload, ("tool", "tool_name", "tool_call_id", "step"))
        result = payload.get("result")
        if isinstance(result, dict):
            safe_result = pick(result, ("success", "error_category"))
            metadata = result.get("metadata")
            if isinstance(metadata, dict):
                safe_metadata = pick(metadata, ("artifact_id", "object_id", "bytes", "line_count", "exit_code"))
                if result.get("success") is False:
                    safe_metadata.update(safe_operational_error_metadata(metadata))
                if safe_metadata:
                    safe_result["metadata"] = safe_metadata
            safe["result"] = safe_result
        return safe
    if event_type == "approval_requested":
        return pick(payload, ("tool_name", "tool_call_id", "approval_id", "risk_level"))
    if event_type in {"approval_granted", "approval_rejected"}:
        return pick(payload, ("approval_id", "tool_call_id", "tool_name", "edited"))
    if event_type in {"delegation_started", "delegation_completed", "delegation_failed"}:
        return pick(payload, ("specialist", "child_run_id", "status", "steps", "steps_taken"))
    if event_type.startswith("routing_confirmation_"):
        return pick(payload, (
            "confirmation_id", "execution_run_id", "proposed_provider", "proposed_model", "decision", "status",
        ))
    if event_type == "step_completed":
        return pick(payload, ("step", "total_tool_calls", "consecutive_failures", "tool_results_count"))
    if event_type in {"task_prepared", "task_step_recorded"}:
        valid_complexities = {"simple", "medium", "complex"}
        valid_statuses = {"pending", "in_progress", "verified", "blocked"}
        safe: dict[str, Any] = {}
        intent = payload.get("intent")
        if isinstance(intent, str) and intent.strip():
            safe["intent"] = intent.strip()[:240]
        complexity = payload.get("complexity")
        if isinstance(complexity, str) and complexity in valid_complexities:
            safe["complexity"] = complexity
        raw_skills = payload.get("skills")
        if isinstance(raw_skills, list):
            safe["skills"] = list(dict.fromkeys(
                item.strip()[:64]
                for item in raw_skills
                if isinstance(item, str) and item.strip()
            ))[:12]
        else:
            safe["skills"] = []
        raw_steps = payload.get("steps")
        safe_steps: list[dict[str, Any]] = []
        if isinstance(raw_steps, list):
            for step in raw_steps[:16]:
                if not isinstance(step, dict):
                    continue
                status = step.get("status")
                safe_step: dict[str, Any] = {
                    "status": status if isinstance(status, str) and status in valid_statuses else "pending",
                }
                for text_field in ("action", "check", "finding"):
                    val = step.get(text_field)
                    if isinstance(val, str) and val.strip():
                        safe_step[text_field] = val.strip()[:240]
                if isinstance(step.get("tool_backed"), bool):
                    safe_step["tool_backed"] = step["tool_backed"]
                safe_steps.append(safe_step)
        safe["steps"] = safe_steps
        return safe
    if event_type in {"hook_triggered", "hook_blocked"}:
        safe = {}
        for key in ("hook_id", "hook_name", "event", "tool_name", "action"):
            val = payload.get(key)
            if isinstance(val, str) and val.strip():
                safe[key] = val.strip()[:120]
        reason = payload.get("reason")
        if isinstance(reason, str) and reason.strip():
            safe["reason"] = reason.strip()[:240]
        duration_ms = payload.get("duration_ms")
        if isinstance(duration_ms, int) and not isinstance(duration_ms, bool) and duration_ms >= 0:
            safe["duration_ms"] = duration_ms
        return safe
    if event_type == "memory_updated":
        return pick(payload, ("memory_count", "project_name"))
    if event_type == "user_memory_updated":
        safe = {}
        action = payload.get("action")
        if action in {"created", "updated", "deleted"}:
            safe["action"] = action
        name = payload.get("name")
        if isinstance(name, str) and name.strip():
            safe["name"] = name.strip()[:64]
        memory_type = payload.get("memory_type")
        if memory_type in {"user", "feedback", "reference"}:
            safe["memory_type"] = memory_type
        description = payload.get("description")
        if isinstance(description, str) and description.strip():
            safe["description"] = description.strip()[:140]
        return safe
    if event_type == "project_memory_updated":
        safe = {}
        action = payload.get("action")
        if action in {"created", "updated", "deleted"}:
            safe["action"] = action
        project_name = payload.get("project_name")
        if isinstance(project_name, str) and project_name.strip():
            safe["project_name"] = project_name.strip()[:128]
        name = payload.get("name")
        if isinstance(name, str) and name.strip():
            safe["name"] = name.strip()[:64]
        memory_type = payload.get("memory_type")
        if memory_type in {"architecture", "decision", "convention", "status"}:
            safe["memory_type"] = memory_type
        description = payload.get("description")
        if isinstance(description, str) and description.strip():
            safe["description"] = description.strip()[:140]
        return safe
    if event_type == "automation_triggered":
        safe = pick(payload, ("trigger_event_id", "automation_id"))
        name = payload.get("automation_name")
        if isinstance(name, str):
            safe["automation_name"] = name[:120]
        return safe
    if event_type == "run_failed":
        return pick(payload, ("error_category",))
    if event_type in {"run_completed", "run_cancelled"}:
        return pick(payload, ("status",))
    return {}
