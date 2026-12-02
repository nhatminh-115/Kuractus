"""Event-to-Agent bridge dispatching proactive event triggers to the Personal Orchestrator."""

import uuid
from typing import Any, Dict, Optional
from sqlalchemy import or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.run_resume_lock import lock_run_execution
from app.approvals.service import ApprovalService
from app.core.logging import logger
from app.db.models import ApprovalModel, MessageModel, RoutingConfirmationModel, RunEventModel, RunModel, RunStatus, ScheduledJobModel, SessionModel, utc_now
from app.db.session import async_session_factory
from app.models.base import FallbackPolicy, PrivacyPolicy, RoutingContext
from app.models.routing_resolver import apply_routing_profile_to_context, resolve_routing_profile
from app.events.types import AURAEvent
from app.memory.service import SQLMemoryService
from app.models.router import model_router
from app.observability.tracer import TraceService
from app.orchestrator.graph import get_compiled_graph
from app.orchestrator.state import AgentState, create_initial_agent_state
from app.tools.registry import tool_registry


async def _finalize_cancelled_run(
    db: AsyncSession,
    *,
    run: RunModel,
    run_id: str,
    session_id: str,
    trace_service: TraceService,
    final_state: Dict[str, Any],
) -> None:
    was_cancelled = final_state.get("execution_status") == RunStatus.CANCELLED.value
    cancelled_run_ids = select(RunModel.id).where(
        or_(RunModel.id == run_id, RunModel.parent_run_id == run_id)
    )
    decided_at = utc_now()
    await db.execute(
        update(ApprovalModel)
        .where(ApprovalModel.run_id.in_(cancelled_run_ids), ApprovalModel.status == "pending")
        .values(status="rejected", decision_notes="Run cancelled before approval.", decided_at=decided_at)
    )
    await db.execute(
        update(RoutingConfirmationModel)
        .where(
            or_(
                RoutingConfirmationModel.root_run_id == run_id,
                RoutingConfirmationModel.execution_run_id.in_(cancelled_run_ids),
            ),
            RoutingConfirmationModel.status == "pending",
        )
        .values(status="rejected", decision_notes="Run cancelled before routing confirmation.", decided_at=decided_at)
    )
    run.status = RunStatus.CANCELLED.value
    run.final_response = (
        "Run cancelled. An operation already in progress may have completed "
        "before Kuractus observed the request."
    )
    run.error_message = None
    final_state["execution_status"] = RunStatus.CANCELLED.value
    final_state["final_response"] = run.final_response
    await db.execute(
        update(MessageModel)
        .where(
            MessageModel.session_id == session_id,
            MessageModel.role == "assistant",
            MessageModel.metadata_json["run_id"].as_string() == run_id,
        )
        .values(content=run.final_response)
    )
    if not was_cancelled:
        await trace_service.record_event(
            run_id=run_id,
            session_id=session_id,
            event_type="run_cancelled",
            payload={"status": RunStatus.CANCELLED.value},
        )


class EventToAgentBridge:
    """
    Subscribes to proactive events (timers, cron ticks, external webhooks)
    and bridges them deterministically into the Personal Orchestrator graph.
    """

    def __init__(self, session_factory=None) -> None:
        self.session_factory = session_factory or async_session_factory

    async def handle_event(self, event: AURAEvent) -> Optional[Dict[str, Any]]:
        """Process an event by triggering an agent turn if payload indicates an agent action."""
        payload = event.payload or {}
        message = payload.get("message") or payload.get("instruction")

        if not message:
            logger.debug(f"Event '{event.event_type}' [{event.id}] has no actionable message. Skipping agent invocation.")
            return None

        session_id = payload.get("session_id") or f"proactive-{event.event_type.replace('.', '-')}"
        # Outbox delivery is at-least-once. Tie the orchestration run to the
        # event so a retry after a process restart cannot create duplicate runs.
        run_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"aura-event-run:{event.id}"))
        project_name = payload.get("project_name")

        logger.info(
            f"EventToAgentBridge triggering run '{run_id}' from event '{event.event_type}'",
            extra={"run_id": run_id, "session_id": session_id, "event_id": event.id},
        )

        async with self.session_factory() as db:
            existing_run = await db.get(RunModel, run_id)
            if existing_run is not None and existing_run.status != RunStatus.RUNNING.value:
                logger.info(
                    "Skipping duplicate event delivery for an existing run",
                    extra={"run_id": run_id, "event_id": event.id},
                )
                return {"run_id": run_id, "execution_status": existing_run.status}
            if existing_run is not None:
                # The persisted run is the source of truth if a retried event
                # carries stale or altered session/message fields.
                session_id = existing_run.session_id
                message = existing_run.user_message

            mem_service = SQLMemoryService(db)
            approval_service = ApprovalService(db)
            trace_service = TraceService(db)

            await mem_service.get_or_create_session(session_id, title=f"Proactive: {event.event_type}")
            session_record = await db.get(SessionModel, session_id)
            if session_record:
                if project_name and not session_record.project_name:
                    session_record.project_name = project_name
                project_name = session_record.project_name or project_name

            profile, winning_scope = await resolve_routing_profile(
                db,
                session_id=session_id,
                project_name=project_name,
            )
            routing_context = apply_routing_profile_to_context(
                profile,
                role="root",
                context=RoutingContext(session_id=session_id, run_id=run_id),
                winning_scope=winning_scope,
            )
            raw_automation_id = payload.get("automation_id")
            automation_record = (
                await db.get(ScheduledJobModel, raw_automation_id)
                if isinstance(raw_automation_id, str) and raw_automation_id
                else None
            )
            automation_metadata = (
                automation_record.metadata_json if automation_record and isinstance(automation_record.metadata_json, dict) else {}
            )
            is_automation = automation_metadata.get("kind") == "automation"
            automation_id = automation_record.id if is_automation and automation_record else None
            automation_name = (
                automation_record.name[:128]
                if is_automation and automation_record and isinstance(automation_record.name, str)
                else None
            )
            if is_automation:
                # Scheduled/manual automation turns are always local-only,
                # even when an assigned profile allows cloud routing.
                routing_context.privacy_requirement = PrivacyPolicy.LOCAL_ONLY
                routing_context.fallback_policy = FallbackPolicy.LOCAL_ONLY
            profile_id = profile.id
            profile_version = profile.version
            if existing_run is not None:
                prior_snapshot = existing_run.routing_snapshot_json if isinstance(existing_run.routing_snapshot_json, dict) else {}
                prior_context = prior_snapshot.get("routing_context")
                if isinstance(prior_context, dict):
                    try:
                        routing_context = RoutingContext.model_validate(prior_context)
                        profile_id = str(prior_snapshot.get("profile_id") or profile_id)
                        prior_version = prior_snapshot.get("profile_version")
                        if isinstance(prior_version, int) and not isinstance(prior_version, bool):
                            profile_version = prior_version
                    except (TypeError, ValueError):
                        logger.warning("Stored event run routing context is invalid; using current profile resolution", extra={"run_id": run_id})
            routing_context_dict = routing_context.model_dump(mode="json")
            routing_snapshot = {
                "execution_source": "event",
                "source_event_id": event.id,
                "profile_id": profile_id,
                "profile_version": profile_version,
                "winning_scope": routing_context.winning_scope,
                "role": "root",
                "is_lock_all": routing_context.is_lock_all,
                "privacy_policy": routing_context.privacy_requirement.value,
                "fallback_policy": routing_context.fallback_policy.value,
                "explicit_model_override": routing_context.explicit_model_override,
                "reasoning_policy": routing_context.reasoning_policy.value if routing_context.reasoning_policy else None,
                "reasoning_effort": routing_context.reasoning_effort.value if routing_context.reasoning_effort else None,
                "routing_context": routing_context_dict,
            }
            if existing_run is not None:
                # Runs created before event provenance was persisted can still
                # be retried by the outbox. Backfill the identity before graph
                # compilation or execution can fail, while retaining the
                # original routing decision and any other snapshot metadata.
                persisted_snapshot = (
                    dict(existing_run.routing_snapshot_json)
                    if isinstance(existing_run.routing_snapshot_json, dict)
                    else {}
                )
                provenance = {
                    "execution_source": "event",
                    "source_event_id": event.id,
                }
                if any(persisted_snapshot.get(key) != value for key, value in provenance.items()):
                    persisted_snapshot.update(provenance)
                    existing_run.routing_snapshot_json = persisted_snapshot
                    await db.commit()

            run_metadata = dict(payload.get("metadata") or {})
            run_metadata["routing_context_dict"] = routing_context_dict
            run_metadata["routing_profile_id"] = profile_id
            run_metadata["routing_profile_version"] = profile_version
            run_metadata["winning_scope"] = routing_context.winning_scope

            if existing_run is None:
                from app.db.session_turns import lock_session_turns

                if not await lock_session_turns(db, session_id):
                    raise RuntimeError("Conversation was removed before event admission.")
                run_record = RunModel(
                    id=run_id,
                    session_id=session_id,
                    status=RunStatus.RUNNING.value,
                    user_message=message,
                    routing_snapshot_json=routing_snapshot,
                )
                db.add(run_record)
                await db.commit()

                await trace_service.record_event(
                    run_id=run_id,
                    session_id=session_id,
                    event_type="routing_profile_resolved",
                    payload=routing_snapshot,
                )
                if automation_id:
                    await trace_service.record_event(
                        run_id=run_id,
                        session_id=session_id,
                        event_type="automation_triggered",
                        payload={
                            "trigger_event_id": event.id,
                            "automation_id": automation_id,
                            "automation_name": automation_name,
                        },
                    )
                await trace_service.record_event(
                    run_id=run_id,
                    session_id=session_id,
                    event_type="request_received",
                    payload={"trigger_event_id": event.id, "message": message},
                )

            compiled_graph = await get_compiled_graph()
            initial_state = create_initial_agent_state(
                run_id=run_id,
                session_id=session_id,
                user_message=message,
                project_name=project_name,
                metadata=run_metadata,
            )
            initial_state["retrieved_context"] = [
                f"[Proactive Event Trigger]: {event.event_type} (source: {event.source})"
            ]

            config = {
                "configurable": {
                    "thread_id": run_id,
                    "db": db,
                    "memory_service": mem_service,
                    "approval_service": approval_service,
                    "trace_service": trace_service,
                    "tool_registry": tool_registry,
                    "model_router": model_router,
                }
            }

            async with lock_run_execution(db, run_id):
                if existing_run is not None:
                    await db.refresh(existing_run)
                    if existing_run.status != RunStatus.RUNNING.value:
                        return {"run_id": run_id, "execution_status": existing_run.status}
                    executor_started = await db.scalar(
                        select(RunEventModel.id)
                        .where(
                            RunEventModel.run_id == run_id,
                            RunEventModel.event_type == "run_executor_started",
                            RunEventModel.payload["source"].as_string() == "event",
                        )
                        .limit(1)
                    )
                    if executor_started is not None:
                        # A previous executor may have completed a side effect
                        # before its next graph checkpoint. Let root recovery
                        # reconcile the saved checkpoint instead of replaying it.
                        return {"run_id": run_id, "execution_status": existing_run.status}
                await trace_service.record_event(
                    run_id=run_id,
                    session_id=session_id,
                    event_type="run_executor_started",
                    payload={"source": "event"},
                )
                if existing_run is None:
                    final_state = await compiled_graph.ainvoke(initial_state, config=config)
                else:
                    checkpoint = await compiled_graph.aget_state(config)
                    if checkpoint and checkpoint.next:
                        final_state = await compiled_graph.ainvoke(None, config=config)
                    elif checkpoint and checkpoint.values:
                        final_state = checkpoint.values
                    else:
                        # The process may have stopped after committing the run but
                        # before LangGraph wrote its first checkpoint.
                        final_state = await compiled_graph.ainvoke(initial_state, config=config)

                # Update run record in DB
                db_run = await db.get(RunModel, run_id)
                if db_run:
                    await db.refresh(db_run)
                    if db_run.cancel_requested_at is not None:
                        await _finalize_cancelled_run(
                            db,
                            run=db_run,
                            run_id=run_id,
                            session_id=session_id,
                            trace_service=trace_service,
                            final_state=final_state,
                        )
                    elif "__interrupt__" in final_state and len(final_state["__interrupt__"]) > 0:
                        interrupt_val = final_state["__interrupt__"][0].value
                        approval_id = interrupt_val.get("approval_id")
                        tool_name = interrupt_val.get("tool_name")
                        risk_level = interrupt_val.get("risk_level")
                        next_status = RunStatus.WAITING_FOR_APPROVAL.value
                        next_response = f"Action requires human approval: Tool '{tool_name}' has risk level '{risk_level}'. Approval ID: {approval_id}"
                    else:
                        next_status = final_state.get("execution_status", RunStatus.COMPLETED.value)
                        next_response = final_state.get("final_response")

                    if db_run.cancel_requested_at is None:
                        finalized = await db.execute(
                            update(RunModel)
                            .where(
                                RunModel.id == run_id,
                                RunModel.status == RunStatus.RUNNING.value,
                                RunModel.cancel_requested_at.is_(None),
                            )
                            .values(status=next_status, final_response=next_response)
                            .execution_options(synchronize_session=False)
                        )
                        if finalized.rowcount == 1:
                            db_run.status = next_status
                            db_run.final_response = next_response
                        else:
                            # Cancellation and terminalization race on this row.
                            # The conditional update is the linearization point: if
                            # cancellation committed first, it wins; otherwise the
                            # API sees a terminal run and rejects the stop request.
                            await db.refresh(db_run)
                            if db_run.cancel_requested_at is not None:
                                await _finalize_cancelled_run(
                                    db,
                                    run=db_run,
                                    run_id=run_id,
                                    session_id=session_id,
                                    trace_service=trace_service,
                                    final_state=final_state,
                                )
                            else:
                                final_state["execution_status"] = db_run.status
                                final_state["final_response"] = db_run.final_response
                    await db.commit()

                return final_state
