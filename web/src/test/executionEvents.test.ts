import { describe, expect, it } from 'vitest';
import { mapRunEventsToExecutionSteps } from '../lib/executionEvents';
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
});
