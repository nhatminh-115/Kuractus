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
      { label: 'Context window', value: '64,000 tokens' },
      { label: 'Provider', value: 'DeepSeek' },
      { label: 'Selection reason', value: 'best capability match' },
      { label: 'Privacy boundary', value: 'cloud' },
      { label: 'Estimated input', value: '1,200 tokens' },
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
      { label: 'Estimated context', value: '2,400 tokens' },
      { label: 'Available budget', value: '8,000 tokens' },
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

    expect(step.detail).toContain('1,125 tokens');
    expect(step.detail).toContain('820 ms');
    expect(step.details).toEqual(expect.arrayContaining([
      { label: 'Input tokens', value: '1,100 tokens' },
      { label: 'Output tokens', value: '25 tokens' },
      { label: 'Total tokens', value: '1,125 tokens' },
      { label: 'Duration', value: '820 ms' },
    ]));
  });
});
