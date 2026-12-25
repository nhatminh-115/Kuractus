import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ResponseProvenance } from '../components/chat/ResponseProvenance';
import {
  projectMemoryUpdatesFromRunEvents,
  routingSummaryFromRunEvents,
  userMemoryUpdatesFromRunEvents,
} from '../lib/contextProvenance';
import type { RunEvent } from '../types';

describe('ResponseProvenance cache hit display', () => {
  it('renders a subtle Cache Hit % badge when cachedPromptTokens > 0', () => {
    render(
      <ResponseProvenance
        route="anthropic:claude-sonnet-4-6"
        contextTokens={12000}
        cachedPromptTokens={16800}
        cacheHitPct={84}
      />,
    );

    const badge = screen.getByText('Cache 84%');
    expect(badge).toBeInTheDocument();
    expect(badge).toHaveClass('response-provenance__cache-badge');
    expect(badge).toHaveAttribute('title', expect.stringContaining(`${(16800).toLocaleString()} cached prompt tokens`));
  });

  it('omits the cache badge when cachedPromptTokens is 0 or absent', () => {
    const { rerender } = render(
      <ResponseProvenance
        route="deepseek:deepseek-chat"
        contextTokens={4000}
        cachedPromptTokens={0}
        cacheHitPct={0}
      />,
    );
    expect(screen.queryByText(/Cache /i)).not.toBeInTheDocument();

    rerender(
      <ResponseProvenance
        route="openai:gpt-4o-mini"
        contextTokens={4000}
      />,
    );
    expect(screen.queryByText(/Cache /i)).not.toBeInTheDocument();
  });

  it('aggregates cache hit percentage across multi-round model_response_received events', () => {
    const events: RunEvent[] = [
      {
        id: 'ev-sel',
        event_type: 'model_selected',
        payload: { provider: 'deepseek', model: 'deepseek-chat' },
        created_at: '2026-12-20T00:00:00Z',
      },
      {
        id: 'ev-r1',
        event_type: 'model_response_received',
        payload: { prompt_tokens: 10000, cached_prompt_tokens: 6800 },
        created_at: '2026-12-20T00:00:01Z',
      },
      {
        id: 'ev-r2',
        event_type: 'model_response_received',
        payload: { prompt_tokens: 10000, cached_prompt_tokens: 10000 },
        created_at: '2026-12-20T00:00:02Z',
      },
    ];

    const summary = routingSummaryFromRunEvents(events);
    expect(summary.routeLabel).toBe('deepseek:deepseek-chat');
    expect(summary.cachedPromptTokens).toBe(16800);
    expect(summary.cacheHitPct).toBe(84);
  });

  it('extracts and renders subtle user memory update pills', () => {
    const events: RunEvent[] = [
      {
        id: 'ev-um1',
        event_type: 'user_memory_updated',
        payload: { action: 'updated', name: 'user_env', memory_type: 'user', description: 'Windows 11.' },
        created_at: '2026-12-23T00:00:00Z',
      },
      {
        id: 'ev-um2',
        event_type: 'user_memory_updated',
        payload: { action: 'deleted', name: 'old_rule', memory_type: 'feedback' },
        created_at: '2026-12-23T00:00:01Z',
      },
    ];
    const updates = userMemoryUpdatesFromRunEvents(events);
    expect(updates).toHaveLength(2);

    render(<ResponseProvenance memoryUpdates={updates} />);
    const updatedPill = screen.getByText('Memory updated · user_env');
    const removedPill = screen.getByText('Memory removed · old_rule');
    expect(updatedPill).toHaveClass('response-provenance__memory-badge');
    expect(removedPill).toHaveClass('response-provenance__memory-badge', 'is-deleted');
  });

  it('extracts and renders subtle project memory update pills', () => {
    const events: RunEvent[] = [
      {
        id: 'ev-pm1',
        event_type: 'project_memory_updated',
        payload: {
          action: 'updated',
          project_name: 'Kuractus',
          name: 'architecture_stack',
          memory_type: 'architecture',
          description: 'FastAPI + React + Tauri.',
        },
        created_at: '2026-12-25T00:00:00Z',
      },
      {
        id: 'ev-pm2',
        event_type: 'project_memory_updated',
        payload: { action: 'deleted', project_name: 'Kuractus', name: 'old_status', memory_type: 'status' },
        created_at: '2026-12-25T00:00:01Z',
      },
    ];
    const updates = projectMemoryUpdatesFromRunEvents(events);
    expect(updates).toHaveLength(2);

    render(<ResponseProvenance projectMemoryUpdates={updates} />);
    const updatedPill = screen.getByText('Project memory updated · architecture_stack');
    const removedPill = screen.getByText('Project memory removed · old_status');
    expect(updatedPill).toHaveClass('response-provenance__memory-badge');
    expect(removedPill).toHaveClass('response-provenance__memory-badge', 'is-deleted');
  });
});
