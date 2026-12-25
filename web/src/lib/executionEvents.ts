import type { ExecutionStep, RunEvent, TaskPlanState, TaskPlanStep, TaskPlanStepStatus } from '../types';
import { friendlyModelName } from './modelName';

type StepDetail = NonNullable<ExecutionStep['details']>[number];
type Payload = Record<string, unknown>;

function asRecord(value: unknown): Payload | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Payload
    : undefined;
}

function displayValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, 180) : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value.toLocaleString();
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return undefined;
}

function addDetail(details: StepDetail[], label: string, value: unknown): void {
  const formatted = displayValue(value);
  if (formatted) details.push({ label, value: formatted });
}

function addListDetail(details: StepDetail[], label: string, value: unknown): void {
  if (!Array.isArray(value)) return;
  const entries = value
    .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    .slice(0, 6);
  if (entries.length) details.push({ label, value: entries.join(' · ') });
}

function friendlyProviderName(provider?: unknown): string | undefined {
  if (typeof provider !== 'string' || !provider.trim()) return undefined;
  const normalized = provider.toLowerCase();
  const known: Record<string, string> = {
    openai: 'OpenAI',
    deepseek: 'DeepSeek',
    anthropic: 'Anthropic',
    google: 'Google',
    ollama: 'Ollama',
    lmstudio: 'LM Studio',
    mock: 'Demo mode',
  };
  return known[normalized] ?? friendlyModelName(provider);
}

function modelName(model?: unknown): string | undefined {
  return typeof model === 'string' && model.trim() ? friendlyModelName(model) : undefined;
}

function humanize(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim()
    ? value.trim().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ')
    : undefined;
}

function formatDuration(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`;
}

function formatTokens(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return `${value.toLocaleString()} tokens`;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function computeCacheHitPercent(cachedTokens: number | undefined, promptTokens: number | undefined): number | undefined {
  if (cachedTokens === undefined || cachedTokens <= 0 || promptTokens === undefined || promptTokens <= 0) {
    return undefined;
  }
  return Math.min(100, Math.round((cachedTokens / promptTokens) * 100));
}

function formatCompactionStrategy(value: unknown): string | undefined {
  if (value === 'micro_tool_prune') return 'Tool micro-compaction';
  if (value === 'llm_structured') return 'Structured summary';
  if (value === 'extractive') return 'Local extractive';
  return undefined;
}

function modelAndProvider(payload: Payload): string | undefined {
  const model = modelName(payload.model);
  const provider = friendlyProviderName(payload.provider);
  if (model && provider) return `${provider} · ${model}`;
  return model ?? provider;
}

function buildStepDetails(eventType: string, payload: Payload): StepDetail[] {
  const details: StepDetail[] = [];
  const addHumanized = (label: string, value: unknown) => addDetail(details, label, humanize(value));

  switch (eventType) {
    case 'request_received':
      addDetail(details, 'Specialist', payload.specialist);
      break;
    case 'run_executor_started':
      addHumanized('Started from', payload.source);
      break;
    case 'run_recovered':
      addHumanized('Recovery action', payload.recovery_action);
      addHumanized('Recovery source', payload.source);
      break;
    case 'run_interrupted':
      addHumanized('Recovery action', payload.recovery_action);
      addHumanized('Error category', payload.error_category);
      break;
    case 'routing_profile_resolved':
      addHumanized('Profile scope', payload.winning_scope);
      addHumanized('Privacy policy', payload.privacy_policy);
      addHumanized('Fallback policy', payload.fallback_policy);
      addHumanized('Reasoning policy', payload.reasoning_policy);
      addHumanized('Reasoning effort', payload.reasoning_effort);
      addDetail(details, 'Profile version', payload.profile_version);
      break;
    case 'context_loaded': {
      addDetail(details, 'Context items', payload.context_count);
      addDetail(details, 'Conversation messages', payload.history_length);
      addDetail(details, 'Compiled objects', payload.compiled_object_count);
      for (const [field, label] of [
        ['profile_memory_ids', 'Profile memories'],
        ['project_memory_ids', 'Project memories'],
        ['semantic_memory_ids', 'Semantic memories'],
        ['episode_memory_ids', 'Episode memories'],
      ] as const) {
        if (Array.isArray(payload[field])) addDetail(details, label, payload[field].length);
      }
      break;
    }
    case 'context_compiled': {
      addDetail(details, 'Estimated context', formatTokens(payload.estimated_tokens));
      addDetail(details, 'Source characters', payload.character_count);
      addHumanized('Privacy requirement', payload.privacy_requirement);
      const objects = Array.isArray(payload.objects) ? payload.objects.map(asRecord).filter((item): item is Payload => Boolean(item)) : [];
      if (objects.length) {
        addDetail(details, 'Workspace objects', objects.length);
        addDetail(details, 'Selected by you', objects.filter((item) => item.selected_by_user === true).length);
        const types = [...new Set(objects.map((item) => item.object_type).filter((item): item is string => typeof item === 'string'))];
        if (types.length) {
          addDetail(details, 'Object types', types.slice(0, 5).map((type) => {
            const count = objects.filter((item) => item.object_type === type).length;
            return `${humanize(type)}: ${count}`;
          }).join(' · '));
        }
      }
      addListDetail(details, 'Required capabilities', payload.required_capabilities);
      addListDetail(details, 'Resolved tools', payload.resolved_tool_names);
      break;
    }
    case 'context_package_compiled': {
      const budget = asRecord(payload.budget);
      if (budget) {
        addDetail(details, 'Estimated context', formatTokens(budget.estimated_context_tokens));
        addDetail(details, 'Available budget', formatTokens(budget.available_context_tokens));
        addDetail(details, 'Model context window', formatTokens(budget.model_context_window));
        addDetail(details, 'Reserved output', formatTokens(budget.reserved_output_tokens));
        addHumanized('Tokenizer', budget.tokenizer);
      }
      addDetail(details, 'Candidate items', payload.candidate_count);
      addDetail(details, 'Included items', payload.included_item_count);
      addDetail(details, 'Excluded items', payload.excluded_item_count);
      addHumanized('Privacy requirement', payload.privacy_requirement);
      break;
    }
    case 'model_selected':
      addDetail(details, 'Provider', friendlyProviderName(payload.provider));
      addDetail(details, 'Model', modelName(payload.model));
      addHumanized('Selection reason', payload.selection_reason);
      addHumanized('Task type', payload.task_type);
      addHumanized('Privacy boundary', payload.privacy);
      addHumanized('Fallback policy', payload.fallback_policy);
      addDetail(details, 'Context window', formatTokens(payload.context_window));
      addDetail(details, 'Estimated input', formatTokens(payload.estimated_input_tokens));
      addDetail(details, 'Reserved output', formatTokens(payload.reserved_output_tokens));
      addListDetail(details, 'Required capabilities', payload.required_capabilities);
      break;
    case 'reasoning_effort_selected': {
      const effort = humanize(payload.selected_effort);
      addDetail(details, 'Selected effort', effort ? (effort.toLowerCase() === 'auto' ? 'Auto · provider default' : effort) : 'Provider default · no explicit override');
      addHumanized('Policy mode', payload.policy_mode);
      const bounds = asRecord(payload.configured_bounds);
      if (bounds) {
        addHumanized('Minimum effort', bounds.min);
        addHumanized('Maximum effort', bounds.max);
      }
      break;
    }
    case 'fallback_considered':
      addHumanized('Fallback policy', payload.fallback_policy);
      addDetail(details, 'Primary provider', friendlyProviderName(payload.primary_provider));
      addDetail(details, 'Selected provider', friendlyProviderName(payload.selected_provider));
      addDetail(details, 'Candidate model', modelName(payload.candidate_model));
      break;
    case 'fallback_blocked':
      addHumanized('Policy', payload.policy);
      addHumanized('Reason', payload.error_type);
      addHumanized('Privacy boundary', payload.privacy_boundary);
      addDetail(details, 'Proposed provider', friendlyProviderName(payload.proposed_provider));
      addDetail(details, 'Proposed model', modelName(payload.proposed_model));
      break;
    case 'context_window_blocked':
      addDetail(details, 'Provider', friendlyProviderName(payload.provider));
      addDetail(details, 'Model', modelName(payload.model));
      addDetail(details, 'Estimated input', formatTokens(payload.estimated_input_tokens));
      addDetail(details, 'Reserved output', formatTokens(payload.reserved_output_tokens));
      addDetail(details, 'Model context window', formatTokens(payload.context_window));
      break;
    case 'context_compacted': {
      const strategy = formatCompactionStrategy(payload.strategy);
      if (strategy) addDetail(details, 'Strategy', strategy);
      addDetail(details, 'Compacted messages', payload.compacted_messages);
      addDetail(details, 'Before', formatTokens(payload.before_estimated_tokens));
      addDetail(details, 'After', formatTokens(payload.after_estimated_tokens));
      break;
    }
    case 'model_called': {
      addDetail(details, 'Model round', payload.round);
      addDetail(details, 'Messages sent', payload.messages_count);
      addDetail(details, 'Tools available', payload.tools_count);
      addDetail(details, 'Estimated input', formatTokens(payload.estimated_input_tokens));
      addDetail(details, 'Model context window', formatTokens(payload.context_window));
      const decision = asRecord(payload.routing_decision);
      if (decision) {
        addDetail(details, 'Routed provider', friendlyProviderName(decision.provider));
        addDetail(details, 'Routed model', modelName(decision.model));
        addHumanized('Routing reason', decision.reason);
      }
      break;
    }
    case 'model_invocation':
      addDetail(details, 'Model round', payload.round);
      addDetail(details, 'Provider', friendlyProviderName(payload.provider));
      addDetail(details, 'Model', modelName(payload.model));
      addHumanized('Request phase', payload.phase);
      addDetail(details, 'HTTP status', payload.status_code);
      addHumanized('Error category', payload.category);
      addDetail(details, 'Transport exception', payload.transport_error_type);
      addDetail(details, 'Provider message', payload.message);
      addDetail(details, 'Duration', formatDuration(payload.duration_ms));
      addDetail(details, 'Timeout', formatDuration(payload.timeout_ms));
      addDetail(details, 'Retries', payload.retry_count);
      addDetail(details, 'Provider request ID', payload.provider_request_id);
      addDetail(details, 'Messages sent', payload.messages_count);
      addDetail(details, 'Tool definitions', payload.tools_count);
      addDetail(details, 'Tool calls in request', payload.request_tool_calls);
      addDetail(details, 'Tool calls in response', payload.response_tool_calls);
      if (typeof payload.request_has_reasoning === 'boolean') addDetail(details, 'Reasoning present in request', payload.request_has_reasoning ? 'Yes' : 'No');
      if (typeof payload.response_has_reasoning === 'boolean') addDetail(details, 'Reasoning present in response', payload.response_has_reasoning ? 'Yes' : 'No');
      break;
    case 'model_response_received': {
      const promptTokens = nonNegativeNumber(payload.prompt_tokens);
      const cachedPromptTokens = nonNegativeNumber(payload.cached_prompt_tokens);
      const cacheCreationTokens = nonNegativeNumber(payload.cache_creation_tokens);
      const cacheHitPct = computeCacheHitPercent(cachedPromptTokens, promptTokens);
      addDetail(details, 'Provider', friendlyProviderName(payload.provider));
      addDetail(details, 'Model', modelName(payload.model));
      addDetail(details, 'Input tokens', formatTokens(payload.prompt_tokens));
      if (cachedPromptTokens !== undefined && cachedPromptTokens > 0) {
        addDetail(
          details,
          'Cached input tokens',
          cacheHitPct !== undefined
            ? `${cachedPromptTokens.toLocaleString()} tokens (${cacheHitPct}%)`
            : formatTokens(cachedPromptTokens),
        );
      }
      if (cacheCreationTokens !== undefined && cacheCreationTokens > 0) {
        addDetail(details, 'Cache write tokens', formatTokens(cacheCreationTokens));
      }
      addDetail(details, 'Output tokens', formatTokens(payload.completion_tokens));
      addDetail(details, 'Total tokens', formatTokens(payload.total_tokens));
      addDetail(details, 'Duration', formatDuration(payload.duration_ms));
      break;
    }
    case 'response_generated':
      addDetail(details, 'Response length', typeof payload.response_length === 'number' ? `${payload.response_length.toLocaleString()} characters` : undefined);
      addDetail(details, 'Execution step', payload.step);
      break;
    case 'tool_requested':
      addDetail(details, 'Tool', payload.tool_name ?? payload.tool);
      break;
    case 'tool_executed': {
      addDetail(details, 'Tool', payload.tool_name ?? payload.tool);
      addHumanized('Result', payload.status);
      addHumanized('Error category', asRecord(payload.result)?.error_category);
      addDetail(details, 'Execution step', payload.step);
      break;
    }
    case 'approval_requested':
      addDetail(details, 'Tool', payload.tool_name);
      addHumanized('Risk level', payload.risk_level);
      break;
    case 'approval_granted':
    case 'approval_rejected':
      addDetail(details, 'Tool', payload.tool_name);
      addDetail(details, 'Input edited', payload.edited);
      break;
    case 'delegation_started':
    case 'delegation_completed':
    case 'delegation_failed':
      addHumanized('Specialist', payload.specialist);
      addHumanized('Status', payload.status);
      addDetail(details, 'Reported steps', payload.steps);
      break;
    case 'step_completed':
      addDetail(details, 'Step', payload.step);
      addDetail(details, 'Tool calls', payload.total_tool_calls);
      addDetail(details, 'Tool results', payload.tool_results_count);
      addDetail(details, 'Consecutive failures', payload.consecutive_failures);
      break;
    case 'hook_triggered':
    case 'hook_blocked':
      addDetail(details, 'Hook', payload.hook_name ?? payload.hook_id);
      addDetail(details, 'Lifecycle event', payload.event);
      addDetail(details, 'Tool', payload.tool_name);
      addHumanized('Action', payload.action);
      addDetail(details, 'Reason', payload.reason);
      addDetail(details, 'Duration', formatDuration(payload.duration_ms));
      break;
    case 'task_prepared':
    case 'task_step_recorded': {
      addDetail(details, 'Intent', payload.intent);
      addHumanized('Complexity', payload.complexity);
      addListDetail(details, 'Skills', payload.skills);
      const rawSteps = Array.isArray(payload.steps) ? payload.steps : [];
      if (rawSteps.length > 0) {
        const verifiedCount = rawSteps.filter((step) => asRecord(step)?.status === 'verified').length;
        addDetail(details, 'Progress', `${verifiedCount}/${rawSteps.length} verified`);
      }
      break;
    }
    case 'memory_updated':
      addDetail(details, 'Memory items updated', payload.memory_count);
      addDetail(details, 'Project', payload.project_name);
      break;
    case 'project_memory_updated':
      addHumanized('Action', payload.action);
      addDetail(details, 'Project', payload.project_name);
      addDetail(details, 'Topic', payload.name);
      addHumanized('Type', payload.memory_type);
      break;
    case 'run_failed':
      addHumanized('Error category', payload.error_category);
      break;
    case 'run_completed':
    case 'run_cancelled':
      addHumanized('Final status', payload.status);
      break;
  }

  return eventType === 'model_invocation' ? details : details.slice(0, 8);
}

function buildStepSummary(eventType: string, payload: Payload, details: StepDetail[]): string {
  const providerModel = modelAndProvider(payload);
  const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;

  switch (eventType) {
    case 'request_received':
      return 'Chat request accepted';
    case 'run_executor_started':
      return payload.source === 'chat' ? 'Started the chat execution pipeline' : 'Execution pipeline started';
    case 'routing_profile_resolved':
      return 'Applied the conversation routing and privacy policies';
    case 'context_loaded': {
      const contextCount = count(payload.context_count);
      const historyLength = count(payload.history_length);
      if (contextCount !== undefined && historyLength !== undefined) return `Loaded ${contextCount} context items and ${historyLength} conversation messages`;
      return 'Loaded conversation context and history';
    }
    case 'context_compiled': {
      const objects = Array.isArray(payload.objects) ? payload.objects.length : undefined;
      const tokens = formatTokens(payload.estimated_tokens);
      return objects !== undefined ? `Compiled ${objects} workspace objects${tokens ? ` · ${tokens}` : ''}` : 'Compiled the selected workspace context';
    }
    case 'context_package_compiled': {
      const included = count(payload.included_item_count);
      const candidates = count(payload.candidate_count);
      const budget = asRecord(payload.budget);
      const tokens = formatTokens(budget?.estimated_context_tokens);
      if (included !== undefined && candidates !== undefined) return `Included ${included} of ${candidates} context candidates${tokens ? ` · ${tokens}` : ''}`;
      return 'Prepared the context package within the model budget';
    }
    case 'model_selected':
      return providerModel ?? 'Selected a compatible model';
    case 'reasoning_effort_selected': {
      const effort = humanize(payload.selected_effort);
      return effort ? (effort.toLowerCase() === 'auto' ? 'Auto · provider default' : `${effort} reasoning effort`) : 'Provider default · no explicit override';
    }
    case 'fallback_considered': {
      const candidate = modelName(payload.candidate_model);
      const provider = friendlyProviderName(payload.selected_provider ?? payload.primary_provider);
      return candidate ? `Evaluated ${candidate}` : provider ? `Evaluated route through ${provider}` : 'Evaluated compatible fallback routes';
    }
    case 'fallback_blocked':
      return humanize(payload.error_type) ?? 'Fallback was blocked by routing policy';
    case 'context_window_blocked':
      return 'Request exceeded the available model context window';
    case 'context_compacted': {
      const strategy = formatCompactionStrategy(payload.strategy);
      const compacted = count(payload.compacted_messages);
      const before = formatTokens(payload.before_estimated_tokens);
      const after = formatTokens(payload.after_estimated_tokens);
      const delta = [before, after].filter(Boolean).join(' → ');
      const prefix = strategy ? `${strategy} · ` : '';
      if (compacted !== undefined && delta) {
        const action = payload.strategy === 'micro_tool_prune'
          ? `Pruned ${compacted} stale tool output${compacted === 1 ? '' : 's'}`
          : `Compacted ${compacted} earlier message${compacted === 1 ? '' : 's'}`;
        return `${prefix}${action} · ${delta}`;
      }
      if (payload.strategy === 'micro_tool_prune' && compacted !== undefined) {
        return `${prefix}Pruned ${compacted} stale tool output${compacted === 1 ? '' : 's'}`;
      }
      return delta ? `${prefix}Compacted working context · ${delta}` : `${prefix}Compacted older working messages`;
    }
    case 'model_called': {
      const messages = count(payload.messages_count);
      const tools = count(payload.tools_count);
      if (messages !== undefined && tools !== undefined) return `Sent ${messages} messages · ${tools} tools available`;
      return 'Sent the prepared request to the selected model';
    }
    case 'model_response_received': {
      const promptTokens = nonNegativeNumber(payload.prompt_tokens);
      const completionTokens = nonNegativeNumber(payload.completion_tokens);
      const cachedPromptTokens = nonNegativeNumber(payload.cached_prompt_tokens);
      const cacheCreationTokens = nonNegativeNumber(payload.cache_creation_tokens);
      const hitPct = computeCacheHitPercent(cachedPromptTokens, promptTokens);
      const duration = formatDuration(payload.duration_ms);
      if ((cachedPromptTokens && cachedPromptTokens > 0) || (cacheCreationTokens && cacheCreationTokens > 0)) {
        const cachedNote = hitPct !== undefined
          ? ` (${hitPct}% cached)`
          : cachedPromptTokens && cachedPromptTokens > 0
            ? ` (${cachedPromptTokens.toLocaleString()} cached)`
            : '';
        const inputPart = promptTokens !== undefined ? `${promptTokens.toLocaleString()} in${cachedNote}` : undefined;
        const outputPart = completionTokens !== undefined ? `${completionTokens.toLocaleString()} out` : undefined;
        const writePart = cacheCreationTokens && cacheCreationTokens > 0
          ? `${cacheCreationTokens.toLocaleString()} cache write`
          : undefined;
        return [providerModel, inputPart, outputPart, writePart, duration].filter(Boolean).join(' · ')
          || 'Received a response from the model';
      }
      const tokens = formatTokens(payload.total_tokens);
      return [providerModel, tokens, duration].filter(Boolean).join(' · ') || 'Received a response from the model';
    }
    case 'model_invocation':
      return typeof payload.message === 'string' ? payload.message : 'Provider finished processing this invocation';
    case 'response_generated':
      return typeof payload.response_length === 'number' ? `Generated ${payload.response_length.toLocaleString()} characters` : 'Formatted the final response';
    case 'tool_requested':
      return `Requested tool: ${String(payload.tool_name ?? payload.tool ?? 'action')}`;
    case 'tool_executed':
      return `${payload.status === 'failed' ? 'Tool failed' : 'Tool finished'}: ${String(payload.tool_name ?? payload.tool ?? 'action')}`;
    case 'approval_requested':
      return `Authorization requested for ${String(payload.tool_name ?? 'a tool')}`;
    case 'approval_granted':
      return `Approved ${String(payload.tool_name ?? 'the requested operation')}`;
    case 'approval_rejected':
      return `Rejected ${String(payload.tool_name ?? 'the requested operation')}`;
    case 'delegation_started':
      return `Started ${String(payload.specialist ?? 'specialist')} work`;
    case 'delegation_completed':
      return `${String(payload.specialist ?? 'Specialist')} work completed`;
    case 'delegation_failed':
      return `${String(payload.specialist ?? 'Specialist')} work failed`;
    case 'step_completed':
      return typeof payload.step === 'number' ? `Completed execution step ${payload.step}` : 'Completed an execution step';
    case 'hook_blocked': {
      const hookLabel = typeof payload.hook_name === 'string' && payload.hook_name.trim()
        ? payload.hook_name.trim()
        : String(payload.hook_id ?? 'Hook');
      const reason = typeof payload.reason === 'string' && payload.reason.trim()
        ? ` · ${payload.reason.trim().slice(0, 120)}`
        : '';
      return `Blocked by ${hookLabel}${reason}`;
    }
    case 'hook_triggered': {
      const hookLabel = typeof payload.hook_name === 'string' && payload.hook_name.trim()
        ? payload.hook_name.trim()
        : String(payload.hook_id ?? 'Hook');
      const action = humanize(payload.action);
      const reason = typeof payload.reason === 'string' && payload.reason.trim()
        ? ` · ${payload.reason.trim().slice(0, 120)}`
        : '';
      return `${hookLabel}${action ? ` (${action})` : ''}${reason}`;
    }
    case 'task_prepared': {
      const countSteps = Array.isArray(payload.steps) ? payload.steps.length : 0;
      return countSteps > 0 ? `Prepared ${countSteps}-step plan` : 'Prepared task scope and skills';
    }
    case 'task_step_recorded': {
      const rawSteps = Array.isArray(payload.steps) ? payload.steps : [];
      const verifiedCount = rawSteps.filter((step) => asRecord(step)?.status === 'verified').length;
      return rawSteps.length > 0 ? `Plan updated · ${verifiedCount}/${rawSteps.length} verified` : 'Updated task plan';
    }
    case 'memory_updated':
      return typeof payload.memory_count === 'number' ? `Updated ${payload.memory_count} memory item${payload.memory_count === 1 ? '' : 's'}` : 'Updated conversation memory';
    case 'user_memory_updated': {
      const action = payload.action;
      const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : 'topic';
      if (action === 'deleted') return `Memory removed · ${name}`;
      if (action === 'created') return `Memory added · ${name}`;
      return `Memory updated · ${name}`;
    }
    case 'project_memory_updated': {
      const action = payload.action;
      const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : 'topic';
      if (action === 'deleted') return `Project memory removed · ${name}`;
      if (action === 'created') return `Project memory added · ${name}`;
      return `Project memory updated · ${name}`;
    }
    case 'run_failed':
      return humanize(payload.error_category) ? `Stopped · ${humanize(payload.error_category)}` : 'Execution stopped with an error';
    case 'run_cancelled':
      return 'Execution cancelled';
    case 'run_completed':
      return 'Final response produced';
    default:
      return details.length ? 'Operational metadata recorded' : eventType.replace(/_/g, ' ');
  }
}

export function mapRunEventsToExecutionSteps(events: RunEvent[]): ExecutionStep[] {
  if (!events || events.length === 0) {
    return [
      {
        id: 'step-done',
        label: 'Run completed',
        detail: 'Direct model response',
        status: 'done',
      },
    ];
  }

  return events.map((event, index) => {
    const payload = event.payload || {};
    const details = buildStepDetails(event.event_type, payload);
    const status = event.event_type.endsWith('_failed')
      || event.event_type === 'run_failed'
      || event.event_type === 'hook_blocked'
      || (event.event_type === 'model_invocation' && typeof payload.failure_kind === 'string')
      || (event.event_type === 'tool_executed' && (
        payload.status === 'failed' || asRecord(payload.result)?.success === false
      ))
      ? 'failed'
      : 'done';

    const labels: Record<string, string> = {
      request_received: 'Request received',
      run_executor_started: 'Execution started',
      run_recovered: 'Execution recovered',
      run_interrupted: 'Execution interrupted',
      routing_profile_resolved: 'Model settings applied',
      context_loaded: 'Context loaded',
      context_compiled: 'Context compiled',
      context_package_compiled: 'Context package prepared',
      model_selected: 'Model selected',
      reasoning_effort_selected: 'Reasoning mode applied',
      fallback_considered: 'Fallback route evaluated',
      fallback_blocked: 'Fallback route blocked',
      context_window_blocked: 'Context window check',
      context_compacted: 'Working context compacted',
      model_called: 'Model request sent',
      model_response_received: 'Model response received',
      model_invocation: 'Provider diagnostics',
      response_generated: 'Response generated',
      tool_requested: 'Tool requested',
      tool_executed: 'Tool executed',
      approval_requested: 'Approval requested',
      approval_granted: 'Approval granted',
      approval_rejected: 'Approval rejected',
      delegation_started: 'Specialist started',
      delegation_completed: 'Specialist completed',
      delegation_failed: 'Specialist failed',
      step_completed: 'Execution step completed',
      hook_triggered: 'Governance hook triggered',
      hook_blocked: 'Blocked by governance hook',
      task_prepared: 'Task plan prepared',
      task_step_recorded: 'Plan step recorded',
      memory_updated: 'Memory updated',
      user_memory_updated: 'User memory updated',
      project_memory_updated: 'Project memory updated',
      run_failed: 'Run failed',
      run_cancelled: 'Run cancelled',
      run_completed: 'Run completed',
    };

    return {
      id: event.id || `event-step-${index}`,
      label: labels[event.event_type] ?? event.event_type.replace(/_/g, ' '),
      detail: buildStepSummary(event.event_type, payload, details),
      status,
      details,
    };
  });
}

function normalizePlanStatus(value: unknown): TaskPlanStepStatus {
  if (value === 'verified' || value === 'blocked' || value === 'in_progress' || value === 'pending') {
    return value;
  }
  return 'pending';
}

export function planFromTaskPayload(
  payload: Record<string, unknown> | undefined,
  options?: { active?: boolean },
): TaskPlanState | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const rawSteps = payload.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return undefined;

  const steps: TaskPlanStep[] = [];
  rawSteps.forEach((entry, idx) => {
    const row = asRecord(entry);
    if (!row) return;
    const rawAction = typeof row.action === 'string' && row.action.trim()
      ? row.action.trim()
      : `Step ${idx + 1}`;
    const step: TaskPlanStep = {
      index: steps.length + 1,
      action: rawAction,
      status: normalizePlanStatus(row.status),
    };
    if (typeof row.check === 'string' && row.check.trim()) step.check = row.check.trim();
    if (typeof row.tool_backed === 'boolean') step.tool_backed = row.tool_backed;
    if (typeof row.finding === 'string' && row.finding.trim()) step.finding = row.finding.trim();
    steps.push(step);
  });

  if (steps.length === 0) return undefined;

  if (options?.active && !steps.some((step) => step.status === 'in_progress')) {
    const firstPending = steps.find((step) => step.status === 'pending');
    if (firstPending) {
      firstPending.status = 'in_progress';
    }
  }

  const intent = typeof payload.intent === 'string' && payload.intent.trim() ? payload.intent.trim() : undefined;
  const skills = Array.isArray(payload.skills)
    ? [...new Set(payload.skills.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map((s) => s.trim()))]
    : undefined;

  return {
    ...(intent ? { intent } : {}),
    ...(skills && skills.length > 0 ? { skills } : {}),
    steps,
  };
}

export function extractPlanFromRunEvents(
  events: RunEvent[],
  options?: { active?: boolean },
): TaskPlanState | undefined {
  if (!Array.isArray(events) || events.length === 0) return undefined;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.event_type !== 'task_prepared' && event.event_type !== 'task_step_recorded') continue;
    const plan = planFromTaskPayload(event.payload, options);
    if (plan) return plan;
  }
  return undefined;
}
