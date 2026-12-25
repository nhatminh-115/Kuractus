import { describe, expect, it } from 'vitest';
import { extractPlanFromRunEvents, mapRunEventsToExecutionSteps, planFromTaskPayload } from '../lib/executionEvents';
import type { RunEvent } from '../types';

const event = (event_type: string, payload: Record<string, unknown>): RunEvent => ({
  id: event_type,
  event_type,
  payload,
  created_at: '2026-12-02T00:00:00Z',
});

describe('execution trace event projection', () => {
  it('presents provider diagnostics without rendering the raw payload', () => {
    const [step] = mapRunEventsToExecutionSteps([event('model_invocation', {
      round: 3, provider: 'deepseek', model: 'deepseek-flash', status_code: 429,
      phase: 'response_headers', category: 'rate_limit', failure_kind: 'http_status',
      message: 'The provider rate limit was reached (HTTP 429).', duration_ms: 200,
      timeout_ms: 500, retry_count: 0, provider_request_id: 'req-1234',
      request_has_reasoning: true, messages_count: 14, tools_count: 15,
      reasoning_content: 'Hidden fixture', api_key: 'Hidden key',
    })]);
    expect(step.status).toBe('failed');
    expect(step.detail).toContain('HTTP 429');
    expect(step.details).toEqual(expect.arrayContaining([
      { label: 'Model round', value: '3' },
      { label: 'Tool definitions', value: '15' },
      { label: 'Reasoning present in request', value: 'Yes' },
      { label: 'Provider request ID', value: 'req-1234' },
    ]));
    expect(JSON.stringify(step)).not.toContain('Hidden');
  });

  it('shows the transport exception class for a failed response stream', () => {
    const [step] = mapRunEventsToExecutionSteps([event('model_invocation', {
      round: 2,
      provider: 'deepseek',
      model: 'deepseek-flash',
      phase: 'response_body',
      category: 'response_stream',
      failure_kind: 'response_stream',
      transport_error_type: 'StreamError',
      message: 'The provider connection closed or sent invalid data while delivering the response.',
      duration_ms: 740,
      retry_count: 0,
    })]);

    expect(step.status).toBe('failed');
    expect(step.details).toEqual(expect.arrayContaining([
      { label: 'Request phase', value: 'response body' },
      { label: 'Error category', value: 'response stream' },
      { label: 'Transport exception', value: 'StreamError' },
    ]));
  });

  it('uses the sanitized backend model and provider fields', () => {
    const [step] = mapRunEventsToExecutionSteps([
      event('model_selected', {
        provider: 'deepseek',
        model: 'deepseek-v4-1-flash',
        selection_reason: 'best_capability_match',
        privacy: 'cloud',
        context_window: 64000,
        estimated_input_tokens: 1200,
      }),
    ]);

    expect(step.label).toBe('Model selected');
    expect(step.detail).toContain('DeepSeek');
    expect(step.details).toEqual(expect.arrayContaining([
      { label: 'Context window', value: `${(64000).toLocaleString()} tokens` },
      { label: 'Provider', value: 'DeepSeek' },
      { label: 'Selection reason', value: 'best capability match' },
      { label: 'Privacy boundary', value: 'cloud' },
      { label: 'Estimated input', value: `${(1200).toLocaleString()} tokens` },
    ]));
  });

  it('explains context compilation using counts and budget metadata, not object content', () => {
    const [step] = mapRunEventsToExecutionSteps([
      event('context_package_compiled', {
        candidate_count: 9,
        included_item_count: 6,
        excluded_item_count: 3,
        privacy_requirement: 'local_only',
        budget: {
          estimated_context_tokens: 2400,
          available_context_tokens: 8000,
          model_context_window: 32000,
          reserved_output_tokens: 1000,
        },
        selected_item_ids: ['private-object-id'],
      }),
    ]);

    expect(step.detail).toContain('Included 6 of 9');
    expect(step.details).toEqual(expect.arrayContaining([
      { label: 'Estimated context', value: `${(2400).toLocaleString()} tokens` },
      { label: 'Available budget', value: `${(8000).toLocaleString()} tokens` },
      { label: 'Included items', value: '6' },
      { label: 'Privacy requirement', value: 'local only' },
    ]));
    expect(JSON.stringify(step.details)).not.toContain('private-object-id');
  });

  it('shows tool identity but never exposes tool arguments', () => {
    const [step] = mapRunEventsToExecutionSteps([
      event('tool_requested', {
        tool_name: 'filesystem.read',
        arguments: { path: 'C:/private/notes.txt', secret: 'must-not-appear' },
      }),
    ]);

    expect(step.detail).toBe('Requested tool: filesystem.read');
    expect(step.details).toEqual([{ label: 'Tool', value: 'filesystem.read' }]);
    expect(JSON.stringify(step)).not.toContain('must-not-appear');
    expect(JSON.stringify(step)).not.toContain('private/notes.txt');
  });

  it('uses the selected reasoning effort returned by the backend', () => {
    const [step] = mapRunEventsToExecutionSteps([
      event('reasoning_effort_selected', {
        policy_mode: 'user_override',
        selected_effort: 'low',
        configured_bounds: { min: 'low', max: 'max' },
      }),
    ]);

    expect(step.label).toBe('Reasoning mode applied');
    expect(step.detail).toBe('low reasoning effort');
    expect(step.details).toEqual(expect.arrayContaining([
      { label: 'Selected effort', value: 'low' },
      { label: 'Policy mode', value: 'user override' },
      { label: 'Minimum effort', value: 'low' },
      { label: 'Maximum effort', value: 'max' },
    ]));
  });

  it('reports response usage and duration', () => {
    const [step] = mapRunEventsToExecutionSteps([
      event('model_response_received', {
        provider: 'deepseek',
        model: 'deepseek-v4-1-flash',
        prompt_tokens: 1100,
        completion_tokens: 25,
        total_tokens: 1125,
        duration_ms: 820,
      }),
    ]);

    expect(step.detail).toContain(`${(1125).toLocaleString()} tokens`);
    expect(step.detail).toContain('820 ms');
    expect(step.details).toEqual(expect.arrayContaining([
      { label: 'Input tokens', value: `${(1100).toLocaleString()} tokens` },
      { label: 'Output tokens', value: '25 tokens' },
      { label: 'Total tokens', value: `${(1125).toLocaleString()} tokens` },
      { label: 'Duration', value: '820 ms' },
    ]));
  });

  it('formats context_compacted metrics without exposing transcript content', () => {
    const [step] = mapRunEventsToExecutionSteps([
      event('context_compacted', {
        compacted_messages: 6,
        before_estimated_tokens: 7200,
        after_estimated_tokens: 2100,
      }),
    ]);

    expect(step.label).toBe('Working context compacted');
    expect(step.detail).toContain('Compacted 6 earlier messages');
    expect(step.details).toEqual([
      { label: 'Compacted messages', value: '6' },
      { label: 'Before', value: `${(7200).toLocaleString()} tokens` },
      { label: 'After', value: `${(2100).toLocaleString()} tokens` },
    ]);
  });

  it('displays strategy labels and token reduction for 2-tier compaction strategies', () => {
    const [microStep, structuredStep, extractiveStep] = mapRunEventsToExecutionSteps([
      event('context_compacted', {
        strategy: 'micro_tool_prune',
        compacted_messages: 3,
        before_estimated_tokens: 68000,
        after_estimated_tokens: 19500,
      }),
      event('context_compacted', {
        strategy: 'llm_structured',
        compacted_messages: 8,
        before_estimated_tokens: 124000,
        after_estimated_tokens: 21000,
      }),
      event('context_compacted', {
        strategy: 'extractive',
        compacted_messages: 5,
        before_estimated_tokens: 30000,
        after_estimated_tokens: 12000,
      }),
    ]);

    expect(microStep.detail).toContain('Tool micro-compaction');
    expect(microStep.detail).toContain('Pruned 3 stale tool outputs');
    expect(microStep.detail).toContain(`${(68000).toLocaleString()} tokens → ${(19500).toLocaleString()} tokens`);
    expect(microStep.details).toEqual(expect.arrayContaining([{ label: 'Strategy', value: 'Tool micro-compaction' }]));

    expect(structuredStep.detail).toContain('Structured summary');
    expect(structuredStep.detail).toContain('Compacted 8 earlier messages');
    expect(structuredStep.details).toEqual(expect.arrayContaining([{ label: 'Strategy', value: 'Structured summary' }]));

    expect(extractiveStep.detail).toContain('Local extractive');
    expect(extractiveStep.details).toEqual(expect.arrayContaining([{ label: 'Strategy', value: 'Local extractive' }]));
  });

  it('displays cached prompt tokens, hit percentage, and cache creation tokens on model_response_received', () => {
    const [deepseekStep, anthropicStep] = mapRunEventsToExecutionSteps([
      event('model_response_received', {
        provider: 'deepseek',
        model: 'deepseek-chat',
        prompt_tokens: 18400,
        completion_tokens: 620,
        total_tokens: 19020,
        cached_prompt_tokens: 16376,
        cache_creation_tokens: 0,
        duration_ms: 950,
      }),
      event('model_response_received', {
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        prompt_tokens: 18400,
        completion_tokens: 620,
        total_tokens: 19020,
        cached_prompt_tokens: 16376,
        cache_creation_tokens: 1200,
        duration_ms: 1400,
      }),
    ]);

    expect(deepseekStep.detail).toContain(`${(18400).toLocaleString()} in (89% cached) · 620 out`);
    expect(deepseekStep.detail).not.toContain('cache write');
    expect(deepseekStep.details).toEqual(expect.arrayContaining([
      { label: 'Cached input tokens', value: `${(16376).toLocaleString()} tokens (89%)` },
    ]));
    expect(deepseekStep.details?.some((d) => d.label === 'Cache write tokens')).toBe(false);

    expect(anthropicStep.detail).toContain(`${(18400).toLocaleString()} in (89% cached) · 620 out`);
    expect(anthropicStep.detail).toContain(`${(1200).toLocaleString()} cache write`);
    expect(anthropicStep.details).toEqual(expect.arrayContaining([
      { label: 'Cached input tokens', value: `${(16376).toLocaleString()} tokens (89%)` },
      { label: 'Cache write tokens', value: `${(1200).toLocaleString()} tokens` },
    ]));
  });

  it('extracts live and completed TaskPlanState from task_prepared and task_step_recorded events', () => {
    const events: RunEvent[] = [
      event('task_prepared', {
        intent: 'Refactor cache',
        complexity: 'complex',
        skills: ['coding'],
        steps: [
          { action: 'Read cache module', check: 'Found callers', tool_backed: true, status: 'pending' },
          { action: 'Apply edit', check: 'Patch clean', tool_backed: true, status: 'pending' },
          { action: 'Run tests', check: 'Zero failures', tool_backed: true, status: 'pending' },
        ],
      }),
      event('task_step_recorded', {
        intent: 'Refactor cache',
        complexity: 'complex',
        skills: ['coding', 'writing'],
        steps: [
          { action: 'Read cache module', check: 'Found callers', tool_backed: true, status: 'verified', finding: 'Mapped 4 callers' },
          { action: 'Apply edit', check: 'Patch clean', tool_backed: true, status: 'pending' },
          { action: 'Run tests', check: 'Zero failures', tool_backed: true, status: 'blocked', finding: 'Sandbox unavailable' },
        ],
      }),
    ];

    const activePlan = extractPlanFromRunEvents(events, { active: true });
    expect(activePlan?.intent).toBe('Refactor cache');
    expect(activePlan?.skills).toEqual(['coding', 'writing']);
    expect(activePlan?.steps.map((s) => s.status)).toEqual(['verified', 'in_progress', 'blocked']);
    expect(activePlan?.steps[0].finding).toBe('Mapped 4 callers');
    expect(activePlan?.steps[2].finding).toBe('Sandbox unavailable');

    const finalPlan = extractPlanFromRunEvents(events, { active: false });
    expect(finalPlan?.steps.map((s) => s.status)).toEqual(['verified', 'pending', 'blocked']);

    const hydrated = planFromTaskPayload({
      intent: 'Hydrated plan',
      skills: ['research'],
      steps: [{ action: 'Check papers', status: 'verified', finding: 'Found 2 DOIs' }],
    });
    expect(hydrated?.steps[0]).toEqual({
      index: 1,
      action: 'Check papers',
      status: 'verified',
      finding: 'Found 2 DOIs',
    });

    const [prepStep, recStep] = mapRunEventsToExecutionSteps(events);
    expect(prepStep.label).toBe('Task plan prepared');
    expect(prepStep.detail).toContain('3-step plan');
    expect(recStep.label).toBe('Plan step recorded');
    expect(recStep.detail).toContain('1/3 verified');
  });

  it('renders hook_triggered and hook_blocked governance events cleanly', () => {
    const [triggeredStep, blockedStep] = mapRunEventsToExecutionSteps([
      event('hook_triggered', {
        hook_id: 'instant_syntax_verifier',
        hook_name: 'Instant syntax verifier',
        event: 'PostToolUse',
        tool_name: 'write_workspace_file',
        action: 'feedback',
        reason: 'Syntax error in broken.py (line 1)',
        duration_ms: 4,
      }),
      event('hook_blocked', {
        hook_id: 'sensitive_file_and_command_guard',
        hook_name: 'Sensitive file & command guard',
        event: 'PreToolUse',
        tool_name: 'read_workspace_file',
        action: 'block',
        reason: 'Access to sensitive file .env is blocked.',
        duration_ms: 1,
      }),
    ]);

    expect(triggeredStep.label).toBe('Governance hook triggered');
    expect(triggeredStep.status).toBe('done');
    expect(triggeredStep.detail).toContain('Instant syntax verifier');
    expect(triggeredStep.detail).toContain('Syntax error in broken.py');

    expect(blockedStep.label).toBe('Blocked by governance hook');
    expect(blockedStep.status).toBe('failed');
    expect(blockedStep.detail).toContain('Blocked by Sensitive file & command guard');
    expect(blockedStep.detail).toContain('.env');
  });

  it('renders user_memory_updated events cleanly', () => {
    const [addedStep, removedStep] = mapRunEventsToExecutionSteps([
      event('user_memory_updated', {
        action: 'created',
        name: 'user_env',
        memory_type: 'user',
        description: 'Windows 11 machine.',
      }),
      event('user_memory_updated', {
        action: 'deleted',
        name: 'old_rule',
        memory_type: 'feedback',
      }),
    ]);

    expect(addedStep.label).toBe('User memory updated');
    expect(addedStep.detail).toBe('Memory added · user_env');
    expect(removedStep.detail).toBe('Memory removed · old_rule');
  });

  it('renders project_memory_updated events cleanly', () => {
    const [addedStep, updatedStep, removedStep] = mapRunEventsToExecutionSteps([
      event('project_memory_updated', {
        action: 'created',
        project_name: 'Kuractus',
        name: 'architecture_stack',
        memory_type: 'architecture',
        description: 'FastAPI + React + Tauri.',
      }),
      event('project_memory_updated', {
        action: 'updated',
        project_name: 'Kuractus',
        name: 'adr_cache',
        memory_type: 'decision',
      }),
      event('project_memory_updated', {
        action: 'deleted',
        project_name: 'Kuractus',
        name: 'old_status',
        memory_type: 'status',
      }),
    ]);

    expect(addedStep.label).toBe('Project memory updated');
    expect(addedStep.detail).toBe('Project memory added · architecture_stack');
    expect(addedStep.details).toEqual(expect.arrayContaining([
      { label: 'Project', value: 'Kuractus' },
      { label: 'Topic', value: 'architecture_stack' },
      { label: 'Type', value: 'architecture' },
    ]));
    expect(updatedStep.detail).toBe('Project memory updated · adr_cache');
    expect(removedStep.detail).toBe('Project memory removed · old_status');
  });
});
