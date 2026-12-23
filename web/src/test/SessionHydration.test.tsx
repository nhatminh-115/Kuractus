/**
 * SessionHydration.test.tsx
 *
 * Verifies that switching to a live thread with a sessionId triggers
 * GET /v1/sessions/{sessionId} and reconciles the backend messages into
 * the thread — without destroying existing local state.
 */
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import App from '../App';

const BACKEND_UUID = 'c0ffee00-dead-beef-cafe-000000000001';
const BACKEND_MESSAGE = {
  id: BACKEND_UUID,
  role: 'assistant' as const,
  content: 'Backend-hydrated response',
  branch: 'Root' as const,
  timestamp: '12:00',
  run_id: 'hydrated-run-1',
  context_manifest: {
    estimated_tokens: 96,
    objects: [
      { object_id: 'hydrated-research-source', object_type: 'research_source', selected_by_user: true, source_object_ids: [] },
      { object_id: 'linked-provenance-source', object_type: 'research_source', selected_by_user: false, source_object_ids: [] },
    ],
  },
  routing_provenance: { provider: 'ollama', model: 'local-chat', role: 'root', reasoning_effort: 'medium' },
};

describe('Session Hydration', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/models')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      }
      if (url.includes('/v1/memory')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      if (url.includes('/v1/workspace/projects/Stateful%20Architecture/graph')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({
          objects: [{
            id: 'hydrated-research-source', project_name: 'Stateful Architecture', object_type: 'research_source',
            created_by: 'user', title: 'Hydrated research source', content: 'Saved evidence for this conversation.',
            metadata_json: {}, revision: 1, created_at: '2024-01-01', updated_at: '2024-01-01',
          }],
          objects_next_cursor: null,
        }) });
      }
      if (url.includes('/v1/sessions?')) {
        return Promise.resolve({
          ok: true,
          headers: { get: () => null },
          json: () => Promise.resolve([{
            id: 'restored-session-1', title: 'Recovered conversation', project_name: 'Stateful Architecture',
            created_at: '2024-01-01', updated_at: '2024-01-02',
          }, {
            id: 'live-sess-1', title: 'Live', project_name: 'Stateful Architecture',
            created_at: '2024-01-01', updated_at: '2024-01-01',
          }]),
        });
      }
      if (url.endsWith('/v1/sessions/live-sess-1/state')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({
          session_id: 'live-sess-1', run_id: 'hydrated-run-1', run_status: 'waiting_for_approval',
          approval: {
            id: 'approval-after-reload', run_id: 'hydrated-run-1', session_id: 'live-sess-1',
            tool_call_id: 'call-after-reload', tool_name: 'shell', tool_input: { command: 'inspect' },
            risk_level: 'HIGH', status: 'pending', created_at: '2024-01-01T00:00:00Z',
          },
        }) });
      }
      // Session detail returns a backend message
      if (url.includes('/v1/sessions/')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ id: 'live-sess-1', title: 'Live', created_at: '2024-01-01', updated_at: '2024-01-01', messages: [BACKEND_MESSAGE] }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
  });

  it('selecting a live thread fetches /v1/sessions/{sessionId}', async () => {
    // Seed a live thread via localStorage
    const liveThread = {
      id: 'stateful-live-001',
      projectId: 'stateful',
      title: 'Live thread',
      summary: 'Connected to backend',
      updated: 'now',
      messages: [],
      sessionId: 'live-sess-1',
      source: 'live',
      pinned: false,
    };

    const { initialChatThreads } = await import('../data/workspaceData');
    window.localStorage.setItem('aura-v7-chats', JSON.stringify([liveThread, ...initialChatThreads]));

    await act(async () => {
      render(<App />);
    });

    // Navigate into stateful project
    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });

    // Open project chats
    const chatsBtn = (await screen.findByText(/Open project chats/i)).closest('button')!;
    await act(async () => { fireEvent.click(chatsBtn); });

    // Click the live thread
    const liveThreadBtn = screen.getByText('Live', { selector: '.chat-thread-item strong' });
    await act(async () => { fireEvent.click(liveThreadBtn); });

    expect(await screen.findByRole('button', { name: /Research source.*hydrated-research-source/i })).toBeInTheDocument();
    expect(screen.getByText('0.1k context')).toBeInTheDocument();
    expect(screen.getByText('ollama:local-chat')).toBeInTheDocument();
    expect(screen.getByText('Reasoning · Medium')).toBeInTheDocument();
    expect(await screen.findByTestId('approval-banner')).toBeInTheDocument();

    // A backend-restored thread has no browser-only context selection, so use
    // the latest persisted turn's explicit selections to restore thread context.
    expect(screen.getByRole('button', { name: 'Message context' })).toHaveAttribute('title', 'Context · 1 included');
    fireEvent.click(screen.getByRole('button', { name: 'Message context' }));
    expect(await screen.findByText('1 included')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Hydrated research source/ })[0]).toHaveAttribute('aria-pressed', 'true');
    expect(document.querySelectorAll('.ai-context-item')).toHaveLength(1);

    // /v1/sessions/live-sess-1 was called
    // Fix 1: use type-safe call[0] extraction instead of tuple destructure
    const fetchCalls = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.map(
      (call: unknown[]) => call[0] as string
    );
    const sessionDetailCalls = fetchCalls.filter((url: string) => url.includes('/v1/sessions/live-sess-1'));
    expect(sessionDetailCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('preserves a deliberately empty local context selection over backend history', async () => {
    const liveThread = {
      id: 'stateful-live-empty-context', projectId: 'stateful', title: 'Empty context thread',
      summary: 'The user cleared selected context', updated: 'now', messages: [],
      sessionId: 'live-sess-1', source: 'live', pinned: false, initialContextObjectIds: [],
    };
    const { initialChatThreads } = await import('../data/workspaceData');
    window.localStorage.setItem('aura-v7-chats', JSON.stringify([liveThread, ...initialChatThreads]));

    await act(async () => { render(<App />); });
    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    const chatsButton = (await screen.findByText(/Open project chats/i)).closest('button')!;
    await act(async () => { fireEvent.click(chatsButton); });
    await act(async () => { fireEvent.click(screen.getByText('Live', { selector: '.chat-thread-item strong' })); });

    await screen.findByRole('button', { name: /Research source.*hydrated-research-source/i });
    fireEvent.click(screen.getByRole('button', { name: 'Message context' }));
    expect(await screen.findByText('0 included')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Hydrated research source/ })[0]).toHaveAttribute('aria-pressed', 'false');
  });

  it('polls a live running turn and hydrates its canonical messages after completion', async () => {
    let stateCalls = 0;
    let detailCalls = 0;
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (/\/v1\/sessions(?:\?|$)/.test(url)) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/sessions/live-sess-running/state')) {
        stateCalls += 1;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            session_id: 'live-sess-running',
            run_id: 'hydrated-run-1',
            run_status: stateCalls === 1 ? 'running' : 'completed',
          }),
        });
      }
      if (url.includes('/v1/sessions/live-sess-running')) {
        detailCalls += 1;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            id: 'live-sess-running',
            title: 'Recoverable live chat',
            created_at: '2024-01-01',
            updated_at: '2024-01-01',
            messages: detailCalls === 1 ? [] : [BACKEND_MESSAGE],
          }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    const liveThread = {
      id: 'stateful-live-running',
      projectId: 'stateful',
      title: 'Recoverable live chat',
      summary: 'A retried request is still executing',
      updated: 'now',
      messages: [],
      sessionId: 'live-sess-running',
      source: 'live',
      pinned: false,
    };
    const { initialChatThreads } = await import('../data/workspaceData');
    window.localStorage.setItem('aura-v7-chats', JSON.stringify([liveThread, ...initialChatThreads]));

    await act(async () => { render(<App />); });
    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    const chatsButton = (await screen.findByText(/Open project chats/i)).closest('button')!;
    await act(async () => { fireEvent.click(chatsButton); });
    await act(async () => { fireEvent.click(screen.getByText('Recoverable live chat')); });

    await waitFor(() => expect(screen.getByText('Backend-hydrated response')).toBeInTheDocument(), { timeout: 5000 });
    expect(stateCalls).toBeGreaterThanOrEqual(2);
  });

  it('keeps polling a restored cancellation request until it hydrates the cancelled turn', async () => {
    let stateCalls = 0;
    let detailCalls = 0;
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (/\/v1\/sessions(?:\?|$)/.test(url)) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/sessions/live-sess-cancelling/state')) {
        stateCalls += 1;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            session_id: 'live-sess-cancelling',
            run_id: 'cancelled-run-1',
            run_status: stateCalls < 3 ? 'cancellation_requested' : 'cancelled',
          }),
        });
      }
      if (url.includes('/v1/sessions/live-sess-cancelling')) {
        detailCalls += 1;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            id: 'live-sess-cancelling',
            title: 'Recovering cancelled chat',
            created_at: '2024-01-01',
            updated_at: '2024-01-01',
            messages: detailCalls > 1 ? [BACKEND_MESSAGE] : [],
          }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    const liveThread = {
      id: 'stateful-live-cancelling',
      projectId: 'stateful',
      title: 'Recovering cancelled chat',
      summary: 'Cancellation was requested before reload',
      updated: 'now',
      messages: [],
      sessionId: 'live-sess-cancelling',
      source: 'live',
      pinned: false,
    };
    const { initialChatThreads } = await import('../data/workspaceData');
    window.localStorage.setItem('aura-v7-chats', JSON.stringify([liveThread, ...initialChatThreads]));

    await act(async () => { render(<App />); });
    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    const chatsButton = (await screen.findByText(/Open project chats/i)).closest('button')!;
    await act(async () => { fireEvent.click(chatsButton); });
    await act(async () => { fireEvent.click(screen.getByText('Recovering cancelled chat')); });

    await waitFor(() => expect(stateCalls).toBeGreaterThanOrEqual(1));
    const stopRequested = await screen.findByRole('button', { name: 'Stop requested' });
    expect(stopRequested).toBeDisabled();
    await waitFor(() => expect(screen.getByText('Backend-hydrated response')).toBeInTheDocument(), { timeout: 12_000 });
    expect(stateCalls).toBeGreaterThanOrEqual(3);
  }, 15_000);

  it('restores backend sessions into the matching project chat rail', async () => {
    await act(async () => { render(<App />); });

    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    const chatsButton = (await screen.findByText(/Open project chats/i)).closest('button')!;
    await act(async () => { fireEvent.click(chatsButton); });

    expect(await screen.findByRole('button', { name: /Recovered conversation/ })).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/v1/sessions?page_size=25&project_name=Stateful+Architecture'));
  });

  it('opens the exact source run from project-memory provenance', async () => {
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, headers: { get: () => null }, json: () => Promise.resolve([{
        id: 'memory-source-run', memory_type: 'project', project_name: 'Stateful Architecture',
        key: 'runtime decision', content: 'Keep execution traceable.', confidence: 0.95, is_active: true,
        created_at: '2026-10-04T00:00:00Z',
        metadata_json: { source_session_id: 'source-session-1', source_run_id: 'source-run-1' },
      }]) });
      if (url.includes('/v1/sessions?')) return Promise.resolve({ ok: true, headers: { get: () => null }, json: () => Promise.resolve([]) });
      if (url.includes('/v1/routing/effective')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ profile: { id: 'system-balanced', name: 'System Balanced', version: 1, routes: {} }, winning_scope: 'system' }) });
      if (url.includes('/v1/runs/source-run-1/routing')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ run_id: 'source-run-1', decisions: [] }) });
      if (url.includes('/v1/runs/source-run-1')) return Promise.resolve({
        ok: true,
        headers: { get: () => null },
        json: () => Promise.resolve({
          id: 'source-run-1', session_id: 'source-session-1', status: 'completed',
          user_message: 'Explain the persisted route', final_response: 'The route was persisted.',
          created_at: '2026-10-04T00:00:00Z', updated_at: '2026-10-04T00:00:01Z',
          events: [{ id: 'source-run-event', event_type: 'model_selected', payload: { provider: 'ollama', model: 'local-chat' }, created_at: '2026-10-04T00:00:00Z' }],
        }),
      });
      if (url.includes('/v1/sessions/source-session-1')) return Promise.resolve({ ok: true, json: () => Promise.resolve({
        id: 'source-session-1', title: 'Originating chat', project_name: 'Stateful Architecture',
        created_at: '2026-10-04T00:00:00Z', updated_at: '2026-10-04T00:00:01Z', messages: [BACKEND_MESSAGE],
      }) });
      if (url.includes('/v1/sessions/source-session-1/state')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ session_id: 'source-session-1', run_id: null, run_status: null, approval: null }) });
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    const { initialChatThreads } = await import('../data/workspaceData');
    window.localStorage.setItem('aura-v7-chats', JSON.stringify([{
      id: 'session-source-session-1', projectId: 'stateful', title: 'Originating chat',
      summary: 'Saved live conversation', updated: 'now', messages: [],
      sessionId: 'source-session-1', source: 'live', pinned: false,
    }, ...initialChatThreads]));

    await act(async () => { render(<App />); });
    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open project chats' })); });
    await act(async () => { fireEvent.click(screen.getByTitle('Toggle inspector')); });
    await screen.findByTestId('inspector-panel');
    await act(async () => { fireEvent.click(screen.getByTestId('inspector-tab-memory')); });
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Why Kuractus remembers this' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open source run' })); });

    expect(await screen.findByTestId('inspector-execution')).toBeInTheDocument();
    expect(screen.getByText('Backend-hydrated response')).toBeInTheDocument();
    expect(screen.getByText(/Run ID: source-run-1/)).toBeInTheDocument();
    expect(screen.getByText('Model selected')).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/v1/runs/source-run-1?page_size=100'));
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/v1/runs/source-run-1/routing'));
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/v1/sessions/source-session-1'));
  });

  it('loads older live messages with the next session cursor', async () => {
    const newerMessage = { ...BACKEND_MESSAGE, id: 'newer-message', content: 'Newest page message' };
    const olderMessage = { ...BACKEND_MESSAGE, id: 'older-message', content: 'Older page message' };
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/sessions?')) return Promise.resolve({ ok: true, headers: { get: () => null }, json: () => Promise.resolve([]) });
      if (url.includes('/v1/sessions/live-paged-session')) {
        const olderPage = url.includes('cursor=older-cursor');
        return Promise.resolve({ ok: true, json: () => Promise.resolve({
          id: 'live-paged-session', title: 'Paged thread', created_at: '2024-01-01', updated_at: '2024-01-01',
          messages: [olderPage ? olderMessage : newerMessage],
          messages_next_cursor: olderPage ? null : 'older-cursor',
        }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    const liveThread = {
      id: 'stateful-live-paged', projectId: 'stateful', title: 'Paged thread', summary: 'History pagination',
      updated: 'now', messages: [], sessionId: 'live-paged-session', source: 'live', pinned: false,
    };
    const { initialChatThreads } = await import('../data/workspaceData');
    window.localStorage.setItem('aura-v7-chats', JSON.stringify([liveThread, ...initialChatThreads]));

    await act(async () => { render(<App />); });
    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    const chatsBtn = (await screen.findByText(/Open project chats/i)).closest('button')!;
    await act(async () => { fireEvent.click(chatsBtn); });
    await act(async () => { fireEvent.click(screen.getByText('Paged thread')); });

    expect(await screen.findByText('Newest page message')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Load older messages' })); });
    expect(await screen.findByText('Older page message')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load older messages' })).not.toBeInTheDocument();
    expect((global.fetch as ReturnType<typeof vi.fn>).mock.calls.some(([url]) => String(url).includes('cursor=older-cursor'))).toBe(true);
  });

  it('clears stale older-message loading state restored from local storage', async () => {
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/sessions?')) return Promise.resolve({ ok: true, headers: { get: () => null }, json: () => Promise.resolve([]) });
      if (url.includes('/v1/sessions/stale-load-session')) return Promise.resolve({ ok: false, status: 503, text: () => Promise.resolve('Unavailable') });
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    const liveThread = {
      id: 'stateful-live-stale-load', projectId: 'stateful', title: 'Stale loading thread', summary: 'Reload recovery',
      updated: 'now', messages: [], sessionId: 'stale-load-session', source: 'live', pinned: false,
      messagesNextCursor: 'older-cursor', loadingOlderMessages: true,
    };
    const { initialChatThreads } = await import('../data/workspaceData');
    window.localStorage.setItem('aura-v7-chats', JSON.stringify([liveThread, ...initialChatThreads]));

    await act(async () => { render(<App />); });
    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    const chatsBtn = (await screen.findByText(/Open project chats/i)).closest('button')!;
    await act(async () => { fireEvent.click(chatsBtn); });
    await act(async () => { fireEvent.click(screen.getByText('Stale loading thread')); });

    const loadButton = await screen.findByRole('button', { name: 'Load older messages' });
    expect(loadButton).toBeEnabled();
  });

  it('recovers pending routing confirmation for the selected live session', async () => {
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/sessions?')) return Promise.resolve({ ok: true, headers: { get: () => null }, json: () => Promise.resolve([]) });
      if (url.includes('/v1/routing-confirmations/pending')) {
        const scoped = url.includes('session_id=confirm-session');
        return Promise.resolve({ ok: true, json: () => Promise.resolve(scoped ? [{
          id: 'pending-confirmation', root_run_id: 'pending-root-run', execution_run_id: 'pending-root-run',
          session_id: 'confirm-session', proposed_provider: 'cloud-provider', proposed_model: 'private-model',
          status: 'pending', created_at: '2026-01-01T00:00:00Z',
        }] : []) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    const liveThread = {
      id: 'stateful-live-confirm', projectId: 'stateful', title: 'Confirmation thread', summary: 'Resume routing',
      updated: 'now', messages: [], sessionId: 'confirm-session', source: 'live', pinned: false,
    };
    const { initialChatThreads } = await import('../data/workspaceData');
    window.localStorage.setItem('aura-v7-chats', JSON.stringify([liveThread, ...initialChatThreads]));

    await act(async () => { render(<App />); });
    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    const chatsBtn = (await screen.findByText(/Open project chats/i)).closest('button')!;
    await act(async () => { fireEvent.click(chatsBtn); });
    await act(async () => { fireEvent.click(screen.getByText('Confirmation thread')); });

    expect(await screen.findByRole('heading', { name: 'Use this cloud model?' })).toBeInTheDocument();
    expect(screen.getByText((_, element) => element?.textContent === 'Selected model: private-model · cloud-provider')).toBeInTheDocument();
    expect((global.fetch as ReturnType<typeof vi.fn>).mock.calls.some(([url]) => String(url).includes('session_id=confirm-session'))).toBe(true);
  });

  it('hydration failure does not destroy local thread messages', async () => {
    // Override fetch to fail the session detail call
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/sessions?')) return Promise.resolve({ ok: true, headers: { get: () => null }, json: () => Promise.resolve([]) });
      if (url.includes('/v1/sessions/')) return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('Internal Server Error') });
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    const existingMsg = { id: 'local-1', role: 'user' as const, content: 'Local message preserved', branch: 'Root' as const, timestamp: '11:00' };
    const liveThread = {
      id: 'stateful-live-002',
      projectId: 'stateful',
      title: 'Live thread 2',
      summary: 'Hydration will fail',
      updated: 'now',
      messages: [existingMsg],
      sessionId: 'bad-sess',
      source: 'live',
      pinned: false,
    };

    const { initialChatThreads } = await import('../data/workspaceData');
    window.localStorage.setItem('aura-v7-chats', JSON.stringify([liveThread, ...initialChatThreads]));

    await act(async () => { render(<App />); });

    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    const chatsBtn = (await screen.findByText(/Open project chats/i)).closest('button')!;
    await act(async () => { fireEvent.click(chatsBtn); });

    const liveThreadBtn = screen.getByText('Live thread 2');
    await act(async () => { fireEvent.click(liveThreadBtn); });

    // Local message is still visible (hydration failure is silently swallowed)
    expect(screen.getByText('Local message preserved')).toBeInTheDocument();
  });

  it('locally-rendered turn is NOT duplicated after hydration reconciliation', async () => {
    // Scenario: the user sent a message before navigating away.
    // The message was optimistically rendered with a synthetic local ID.
    // When the user comes back and hydration fires, the backend returns the
    // same turn with its canonical UUID.  The reconciler MUST NOT duplicate it.

    const localOptimisticId = 'live-user-999999';
    const localMsg = {
      id: localOptimisticId,
      role: 'user' as const,
      content: 'Hello from user',
      branch: 'Root' as const,
      timestamp: '11:30',
    };

    // Backend returns the same content with canonical UUID
    const backendMsg = {
      id: BACKEND_UUID,
      role: 'user' as const,
      content: 'Hello from user',   // identical content
      branch: 'Root' as const,
      timestamp: '11:30',
    };

    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/sessions?')) return Promise.resolve({ ok: true, headers: { get: () => null }, json: () => Promise.resolve([]) });
      if (url.includes('/v1/sessions/live-dedup-sess')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ id: 'live-dedup-sess', messages: [backendMsg] }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    const liveThread = {
      id: 'stateful-live-dedup',
      projectId: 'stateful',
      title: 'Live dedup thread',
      summary: 'Dedup test',
      updated: 'now',
      messages: [localMsg],
      sessionId: 'live-dedup-sess',
      source: 'live',
      pinned: false,
    };

    const { initialChatThreads } = await import('../data/workspaceData');
    window.localStorage.setItem('aura-v7-chats', JSON.stringify([liveThread, ...initialChatThreads]));

    await act(async () => { render(<App />); });

    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    const chatsBtn = (await screen.findByText(/Open project chats/i)).closest('button')!;
    await act(async () => { fireEvent.click(chatsBtn); });

    const liveThreadBtn = screen.getByText('Live dedup thread');
    await act(async () => { fireEvent.click(liveThreadBtn); });

    // Wait for hydration async
    await act(async () => { await new Promise((r) => window.setTimeout(r, 50)); });

    // "Hello from user" must appear exactly once — not duplicated
    const allMatches = screen.getAllByText('Hello from user');
    expect(allMatches).toHaveLength(1);
  });

  it('hydrates execution chips for completed and failed persisted responses and loads steps lazily on click', async () => {
    const runDetailCalls: string[] = [];
    const hydratedMessages = [
      {
        id: '11111111-1111-1111-1111-111111111111',
        role: 'user',
        content: 'First question',
        branch: 'Root',
        created_at: '2026-01-01T00:00:00Z',
        run_id: 'run-comp-1',
        run_status: 'completed',
      },
      {
        id: '22222222-2222-2222-2222-222222222222',
        role: 'assistant',
        content: 'Completed response',
        branch: 'Root',
        created_at: '2026-01-01T00:00:01Z',
        run_id: 'run-comp-1',
        run_status: 'completed',
        execution_step_count: 3,
      },
      {
        id: '33333333-3333-3333-3333-333333333333',
        role: 'user',
        content: 'Second question',
        branch: 'Root',
        created_at: '2026-01-01T00:00:02Z',
        run_id: 'run-fail-2',
        run_status: 'failed',
      },
      {
        id: '44444444-4444-4444-4444-444444444444',
        role: 'assistant',
        content: 'DeepSeek reports insufficient API balance or quota (HTTP 402).',
        branch: 'Root',
        created_at: '2026-01-01T00:00:03Z',
        run_id: 'run-fail-2',
        run_status: 'failed',
        execution_step_count: 2,
      },
    ];

    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (/\/v1\/sessions(?:\?|$)/.test(url)) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/sessions/live-sess-chips/state')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ session_id: 'live-sess-chips', run_id: null, run_status: null }) });
      }
      if (url.includes('/v1/sessions/live-sess-chips')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            id: 'live-sess-chips',
            title: 'Hydrated chips',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:03Z',
            messages: hydratedMessages,
          }),
        });
      }
      if (url.includes('/v1/runs/run-comp-1')) {
        runDetailCalls.push('run-comp-1');
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ id: 'run-comp-1', status: 'completed', events: [] }) });
      }
      if (url.includes('/v1/runs/run-fail-2')) {
        runDetailCalls.push('run-fail-2');
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            id: 'run-fail-2',
            session_id: 'live-sess-chips',
            status: 'failed',
            user_message: 'Second question',
            final_response: 'DeepSeek reports insufficient API balance or quota (HTTP 402).',
            error_message: 'Model provider request failed.',
            created_at: '2026-01-01T00:00:02Z',
            updated_at: '2026-01-01T00:00:03Z',
            events: [
              { id: 'ev-1', event_type: 'request_received', payload: { message: 'Second question' }, created_at: '2026-01-01T00:00:02Z' },
              { id: 'ev-2', event_type: 'run_failed', payload: { error_category: 'provider_failure' }, created_at: '2026-01-01T00:00:03Z' },
            ],
          }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    const liveThread = {
      id: 'stateful-live-chips',
      projectId: 'stateful',
      title: 'Hydrated chips',
      summary: 'Hydrated chips test',
      updated: 'now',
      messages: [],
      sessionId: 'live-sess-chips',
      source: 'live',
      pinned: false,
    };
    const { initialChatThreads } = await import('../data/workspaceData');
    window.localStorage.setItem('aura-v7-chats', JSON.stringify([liveThread, ...initialChatThreads]));

    await act(async () => { render(<App />); });
    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    const chatsBtn = (await screen.findByText(/Open project chats/i)).closest('button')!;
    await act(async () => { fireEvent.click(chatsBtn); });
    await act(async () => { fireEvent.click(screen.getByText('Hydrated chips')); });

    expect(await screen.findByText('Completed response')).toBeInTheDocument();
    expect(screen.getByText(/DeepSeek reports insufficient API balance or quota/i)).toBeInTheDocument();
    expect(screen.getByText('Kuractus · 3 steps')).toBeInTheDocument();
    const failedChip = screen.getByRole('button', { name: /Kuractus · 2 steps/i });
    expect(failedChip).toBeInTheDocument();
    expect(runDetailCalls).toEqual([]);

    await act(async () => { fireEvent.click(failedChip); });
    expect(await screen.findByText('Request received')).toBeInTheDocument();
    expect(screen.getByText(/Stopped · Provider failure/i)).toBeInTheDocument();
    expect(runDetailCalls).toEqual(['run-fail-2']);
  });

  it('reconciles a live failed 502 turn with backend session history without duplication', async () => {
    const failedRunId = 'run-live-502';
    let sessionMessages: Record<string, unknown>[] = [];
    global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (/\/v1\/sessions$/.test(url) && init?.method === 'POST') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ id: 'sess-live-502', title: 'Live failure test', project_name: 'Stateful Architecture', created_at: '2026-01-01', updated_at: '2026-01-01' }),
        });
      }
      if (/\/v1\/sessions(?:\?|$)/.test(url)) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/chat')) {
        sessionMessages = [
          { id: 'uuid-u1', role: 'user', content: 'Run check', branch: 'Root', run_id: failedRunId, run_status: 'failed', created_at: '2026-01-01T00:00:00Z' },
          { id: 'uuid-a1', role: 'assistant', content: 'DeepSeek reports insufficient API balance or quota (HTTP 402).', branch: 'Root', run_id: failedRunId, run_status: 'failed', execution_step_count: 2, created_at: '2026-01-01T00:00:01Z' },
        ];
        return Promise.resolve({
          ok: false,
          status: 502,
          text: () => Promise.resolve(JSON.stringify({
            error: 'ModelProviderError',
            code: 'ModelProviderError',
            message: 'DeepSeek reports insufficient API balance or quota (HTTP 402).',
            details: { run_id: failedRunId, provider: 'deepseek', status_code: 402 },
          })),
        });
      }
      if (url.includes(`/v1/runs/${failedRunId}`)) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            id: failedRunId,
            session_id: 'sess-live-502',
            status: 'failed',
            events: [
              { id: 'ev-1', event_type: 'request_received', payload: { message: 'Run check' }, created_at: '2026-01-01T00:00:00Z' },
              { id: 'ev-2', event_type: 'run_failed', payload: { error_category: 'provider_failure' }, created_at: '2026-01-01T00:00:01Z' },
            ],
          }),
        });
      }
      if (url.includes('/v1/sessions/sess-live-502')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ id: 'sess-live-502', title: 'Live failure thread', created_at: '2026-01-01', updated_at: '2026-01-01', messages: sessionMessages }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    const liveThread = {
      id: 'stateful-live-502',
      projectId: 'stateful',
      title: 'Live failure thread',
      summary: '502 test',
      updated: 'now',
      messages: [],
      sessionId: 'sess-live-502',
      source: 'live',
      pinned: false,
    };
    const otherThread = {
      id: 'stateful-other-thread',
      projectId: 'stateful',
      title: 'Other thread',
      summary: 'Switch target',
      updated: 'now',
      messages: [],
      sessionId: 'sess-other-thread',
      source: 'live',
      pinned: false,
    };
    const { initialChatThreads } = await import('../data/workspaceData');
    window.localStorage.setItem('aura-v7-chats', JSON.stringify([liveThread, otherThread, ...initialChatThreads]));

    await act(async () => { render(<App />); });
    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    const chatsBtn = (await screen.findByText(/Open project chats/i)).closest('button')!;
    await act(async () => { fireEvent.click(chatsBtn); });
    await act(async () => { fireEvent.click(screen.getByText('Live failure thread')); });

    fireEvent.change(screen.getByPlaceholderText(/Ask Kuractus in this chat…/i), { target: { value: 'Run check' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Send/i })); });

    expect(await screen.findByText(/DeepSeek reports insufficient API balance or quota \(HTTP 402\)/i)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /Kuractus · 2 steps/i })).toBeInTheDocument();

    // Switch away and back to trigger session hydration reconciliation
    await act(async () => { fireEvent.click(screen.getByText('Other thread')); });
    await act(async () => { fireEvent.click(screen.getByText('Live failure thread')); });
    await act(async () => { await new Promise((r) => window.setTimeout(r, 50)); });

    expect(screen.getAllByText('Run check')).toHaveLength(1);
    expect(screen.getAllByText(/DeepSeek reports insufficient API balance or quota \(HTTP 402\)/i)).toHaveLength(1);
  });
});
