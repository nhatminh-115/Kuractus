import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import App from '../App';
import { mockSessionCreate } from './sessionFixtures';
import { api, ChatConnectionError } from '../services/api';

describe('Live Chat and Backend Integration in v9.1 Shell', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it('keeps the original turn attached when a user reconnects manually', async () => {
    global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) =>
      Promise.resolve(mockSessionCreate(url, init) ?? { ok: true, json: async () => [] }));
    const send = vi.spyOn(api, 'sendChat')
      .mockRejectedValueOnce(new ChatConnectionError())
      .mockResolvedValueOnce({
        session_id: 'session', run_id: 'recovered-run', status: 'completed',
        response: 'Recovered reply from the same turn.', tool_results: [],
      });
    await act(async () => { render(<App />); });
    fireEvent.click(screen.getByTitle('Kuractus'));
    fireEvent.click(await screen.findByRole('button', { name: 'Open project chats' }));
    await act(async () => { fireEvent.click(screen.getByTitle('New chat')); });
    fireEvent.change(await screen.findByRole('textbox', { name: 'Message' }), { target: { value: 'Recover this message' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const reconnect = await screen.findByRole('button', { name: 'Reconnect' });
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.click(reconnect);
    expect(await screen.findByText('Recovered reply from the same turn.')).toBeInTheDocument();
    expect(screen.getAllByText('Recover this message')).toHaveLength(1);
    expect(send.mock.calls[0].slice(0, 9)).toEqual(send.mock.calls[1].slice(0, 9));
    expect(send.mock.calls[1][9]?.reconnect).toBe(true);
  });

  it('requests durable cancellation for an active live turn and keeps the composer locked until completion', async () => {
    let completeChat: (() => void) | null = null;
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const created = mockSessionCreate(url, init);
      if (created) return Promise.resolve(created);
      if (url.includes('/v1/chat')) {
        return new Promise((resolve) => {
          completeChat = () => resolve({
            ok: true,
            json: () => Promise.resolve({ run_id: 'run-stop-test', session_id: 'session-stop-test', status: 'cancelled', response: 'Run cancelled.', tool_results: [] }),
          });
        });
      }
      if (url.includes('/v1/runs/cancel-turn')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ run_id: 'run-stop-test', status: 'cancellation_requested', already_requested: false }) });
      }
      if (url.includes('/v1/runs/run-stop-test')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ events: [] }) });
      }
      if (url.includes('/v1/models') || url.includes('/v1/sessions') || url.includes('/v1/memory')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      if (url.includes('/v1/workspace/projects/') && url.includes('/graph')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ objects: [], edges: [], layout: { project_name: 'Kuractus', layout: {}, revision: 0 }, execution_traces: [] }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    global.fetch = fetchMock;

    await act(async () => { render(<App />); });
    const projectButton = screen.getByTitle('Kuractus');
    await act(async () => { fireEvent.click(projectButton); });
    const chatsButton = await screen.findByRole('button', { name: 'Open project chats' });
    await act(async () => { fireEvent.click(chatsButton); });
    await act(async () => { fireEvent.click(screen.getByTitle('New chat')); });

    fireEvent.change(screen.getByPlaceholderText(/Ask Kuractus in this chat…/i), { target: { value: 'Keep running until the backend responds' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Send/i })); });

    expect(await screen.findByText('Kuractus is working')).toBeInTheDocument();
    const stopButton = screen.getByRole('button', { name: /^Stop$/i });
    await act(async () => { fireEvent.click(stopButton); });
    expect(await screen.findByRole('button', { name: 'Stop requested' })).toBeDisabled();
    const cancellationCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/v1/runs/cancel-turn'));
    expect(cancellationCall).toBeDefined();
    expect(JSON.parse(String(cancellationCall?.[1]?.body))).toMatchObject({ session_id: expect.any(String), client_turn_id: expect.any(String) });
    expect(screen.getByRole('button', { name: /Send/i })).toBeDisabled();

    await act(async () => { completeChat?.(); });
    await waitFor(() => expect(screen.queryByText('Kuractus is working')).not.toBeInTheDocument());
  });

  it('sends chat request to /v1/chat and renders completed response with real execution events', async () => {
    let chatPayload: any = null;
    const consoleError = vi.spyOn(console, 'error');
    const consoleWarn = vi.spyOn(console, 'warn');
    vi.spyOn(api, 'fetchWorkspaceObjectPage').mockResolvedValue({
      objects: [
        { id: 'workspace-note-1', object_type: 'manual_note', title: 'Shared project constraint', content: 'Keep the migration reversible.', metadata_json: {}, created_by: 'user' },
        { id: 'research-source-1', object_type: 'research_source', title: 'Durable execution paper', content: 'A paper abstract.', metadata_json: {}, created_by: 'research' },
        { id: 'research-evidence-1', object_type: 'research_evidence', title: 'Checkpoint evidence', content: 'Execution resumes from a checkpoint.', metadata_json: {}, created_by: 'research' },
        { id: 'research-claim-1', object_type: 'research_claim', title: 'Restartability claim', content: 'Verified claim text.', metadata_json: { verification_status: 'verified' }, created_by: 'research' },
      ] as any,
      nextCursor: null,
    });

    global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const created = mockSessionCreate(url, init);
      if (created) return Promise.resolve(created);
      if (url.includes('/v1/workspace/projects/') && url.includes('/graph')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ objects: [{
          id: 'workspace-note-1', object_type: 'manual_note', title: 'Shared project constraint',
          content: 'Keep the migration reversible.', metadata_json: {}, created_by: 'user', session_id: null, source_message_id: null,
        }, {
          id: 'research-source-1', object_type: 'research_source', title: 'Durable execution paper',
          content: 'A paper abstract.', metadata_json: {}, created_by: 'research', session_id: null, source_message_id: null,
        }, {
          id: 'research-evidence-1', object_type: 'research_evidence', title: 'Checkpoint evidence',
          content: 'Execution resumes from a checkpoint.', metadata_json: {}, created_by: 'research', session_id: null, source_message_id: null,
        }, {
          id: 'research-claim-1', object_type: 'research_claim', title: 'Restartability claim',
          content: 'Verified claim text.', metadata_json: { verification_status: 'verified' }, created_by: 'research', session_id: null, source_message_id: null,
        }], edges: [], layout: { project_name: 'Kuractus', layout: {}, revision: 0 }, execution_traces: [] }) });
      }
      if (url.includes('/v1/models')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [{ id: 'mock', label: 'Demo', kind: 'local', available: true, base_url: 'mock://localhost', privacy_status: 'local', models: [{ id: 'model-c', label: 'Model C', capabilities: ['general', 'reasoning'], tool_support: 'supported', reasoning_support: 'high', context_window: 8192 }] }] }) });
      }
      if (url.includes('/v1/sessions')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      if (url.includes('/v1/memory')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      if (url.includes('/v1/chat')) {
        chatPayload = JSON.parse(String(init?.body));
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              run_id: 'run-live-chat-1',
              session_id: chatPayload.session_id,
              status: 'completed',
              response: 'Live backend synthesis response for project architecture.',
              tool_results: [],
            }),
        });
      }
      if (url.includes('/v1/runs/run-live-chat-1/research')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(null) });
      }
      if (url.includes('/v1/runs/run-live-chat-1')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              id: 'run-live-chat-1',
              session_id: 'sess-test',
              status: 'completed',
              user_message: 'Hello from test',
              final_response: 'Live backend synthesis response for project architecture.',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              events: [
                {
                  id: 'ev-context',
                  event_type: 'context_compiled',
                  payload: {
                    estimated_tokens: 184,
                    objects: [
                      { object_id: 'workspace-note-1', object_type: 'manual_note', selected_by_user: true, source_object_ids: [] },
                      { object_id: 'research-claim-1', object_type: 'research_claim', selected_by_user: true, source_object_ids: ['research-evidence-1'] },
                    ],
                  },
                  created_at: new Date().toISOString(),
                },
                {
                  id: 'ev-1',
                  event_type: 'routing_profile_resolved',
                  payload: { profile_name: 'Balanced' },
                  created_at: new Date().toISOString(),
                },
                {
                  id: 'ev-2',
                  event_type: 'model_selected',
                  payload: { model_id: 'model-c', provider: 'mock', model: 'model-c', agent_role: 'root' },
                  created_at: new Date().toISOString(),
                },
                {
                  id: 'ev-reasoning',
                  event_type: 'reasoning_effort_selected',
                  payload: { selected_effort: 'medium' },
                  created_at: new Date().toISOString(),
                },
              ],
            }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      render(<App />);
    });

    // Open project chat
    const projectButton = screen.getByTitle('Kuractus');
    await act(async () => {
      fireEvent.click(projectButton);
    });

    // Click Chats
    const chatsBtn = await screen.findByRole('button', { name: 'Open project chats' });
    await act(async () => {
      fireEvent.click(chatsBtn);
    });

    // Click "New chat" to ensure it's a live thread
    const newChatBtn = screen.getByTitle('New chat');
    await act(async () => {
      fireEvent.click(newChatBtn);
    });

    // The live Context panel uses saved project graph objects and sends their IDs.
    fireEvent.click(screen.getByRole('button', { name: 'Message context' }));
    await waitFor(() => expect(api.fetchWorkspaceObjectPage).toHaveBeenCalled());
    await screen.findByText('Shared project constraint');
    expect((await screen.findByText('Durable execution paper')).closest('.ai-context-item')).toHaveTextContent('research source');
    expect((await screen.findByText('Checkpoint evidence')).closest('.ai-context-item')).toHaveTextContent('research evidence');
    const claimItem = (await screen.findByText('Restartability claim')).closest<HTMLButtonElement>('.ai-context-item')!;
    const reactErrors = vi.spyOn(console, 'error').mockImplementation(() => {});
    fireEvent.click(claimItem);
    expect(claimItem).toHaveAttribute('aria-pressed', 'true');
    const contextItem = screen.getByText('Shared project constraint').closest<HTMLButtonElement>('.ai-context-item')!;
    fireEvent.click(contextItem);
    expect(screen.getByText('Shared project constraint').closest('.ai-context-item')).toHaveAttribute('aria-pressed', 'true');
    expect(reactErrors.mock.calls.some((args) => String(args[0]).includes('Cannot update a component'))).toBe(false);
    reactErrors.mockRestore();

    // Type prompt into textarea and send
    const textarea = screen.getByPlaceholderText(/Ask Kuractus in this chat…/i);
    fireEvent.change(textarea, { target: { value: 'Explain state persistence in Kuractus' } });
    const modelControl = screen.getByRole('button', { name: 'Conversation model' });
    fireEvent.click(modelControl);
    fireEvent.click(screen.getByRole('option', { name: /Model C · Demo/ }));
    expect(modelControl).toHaveTextContent('Model C · Demo');
    const reasoningControl = screen.getByRole('button', { name: 'Conversation reasoning' });
    fireEvent.click(reasoningControl);
    fireEvent.click(screen.getByRole('option', { name: 'Medium' }));
    expect(reasoningControl).toHaveTextContent('Medium');

    const sendBtn = screen.getByRole('button', { name: /Send/i });
    await act(async () => {
      fireEvent.click(sendBtn);
    });

    // Verify chat payload sent to /v1/chat
    expect(chatPayload).not.toBeNull();
    expect(chatPayload.message).toBe('Explain state persistence in Kuractus');
    expect(chatPayload.session_id).toBeDefined();
    expect(chatPayload.client_turn_id).toEqual(expect.any(String));
    expect(chatPayload.context_object_ids).toEqual(['workspace-note-1', 'research-claim-1']);
    expect(chatPayload.model_override).toBe('mock:model-c');
    expect(chatPayload.reasoning_override).toBe('medium');
    expect(chatPayload).not.toHaveProperty('task_type');

    // Verify response rendered in v9.1 UI
    expect(await screen.findByText(/Live backend synthesis response for project architecture/i)).toBeInTheDocument();
    expect(screen.getByText('mock:model-c')).toBeInTheDocument();
    expect(screen.getByText('Reasoning · Medium')).toBeInTheDocument();

    // The live response reuses the persisted context manifest and focuses the exact Research object on Board.
    expect(screen.getByText('0.2k context')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Research claim.*research-claim-1/i })).toBeInTheDocument();

    // Verify execution badge
    expect(await screen.findByText(/Kuractus · 4 steps/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Message context' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show Restartability claim on Board' }));
    expect(await screen.findByRole('tab', { name: 'Board' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('Restartability claim', { selector: '.react-flow__node .aura-node__title' }, { timeout: 5000 })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Restartability claim', { selector: '.react-flow__node .aura-node__title' }).closest('.react-flow__node')).toHaveClass('selected'), { timeout: 5000 });

    // Response provenance must also navigate to the persisted object without the message click stealing focus.
    fireEvent.click(screen.getByRole('tab', { name: 'Conversation' }));
    fireEvent.click(screen.getByRole('button', { name: /Research claim.*research-claim-1/i }));
    expect(await screen.findByRole('tab', { name: 'Board' })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(screen.getByText('Restartability claim', { selector: '.react-flow__node .aura-node__title' }).closest('.react-flow__node')).toHaveClass('selected'));
    expect(consoleError.mock.calls.flat().join(' ')).not.toMatch(/Received NaN/);
    expect(consoleWarn.mock.calls.flat().join(' ')).not.toMatch(/Received NaN/);
  });

  it('handles waiting_for_approval and resumes after decision is submitted', async () => {
    let decisionSubmitted = false;

    global.fetch = vi.fn().mockImplementation((url: string, _init?: RequestInit) => {
      const created = mockSessionCreate(url, _init);
      if (created) return Promise.resolve(created);
      if (url.includes('/v1/models')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      }
      if (url.includes('/v1/sessions')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      if (url.includes('/v1/memory')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      if (url.includes('/v1/chat')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              run_id: 'run-appr-1',
              session_id: 'sess-appr-1',
              status: 'waiting_for_approval',
              approval_id: 'appr-req-001',
              tool_results: [],
            }),
        });
      }
      if (url.includes('/v1/approvals/appr-req-001/decision')) {
        decisionSubmitted = true;
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              approval_id: 'appr-req-001',
              status: 'approved',
              run_id: 'run-appr-1',
              execution_status: 'completed',
              final_response: 'Resumed and finished after approval.',
            }),
        });
      }
      if (url.includes('/v1/approvals/appr-req-001')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              id: 'appr-req-001',
              run_id: 'run-appr-1',
              session_id: 'sess-appr-1',
              tool_name: 'sandbox_shell_execute',
              tool_input: { script: 'deploy.sh' },
              risk_level: 'HIGH',
              status: 'pending',
              created_at: new Date().toISOString(),
            }),
        });
      }
      if (url.includes('/v1/runs/run-appr-1/research')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(null) });
      }
      if (url.includes('/v1/runs/run-appr-1')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              id: 'run-appr-1',
              session_id: 'sess-appr-1',
              status: 'completed',
              user_message: 'Run deploy',
              final_response: 'Resumed and finished after approval.',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              events: [],
            }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      render(<App />);
    });

    // Navigate to project chat
    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0];
    await act(async () => {
      fireEvent.click(projectButton);
    });
    const chatsBtn = await screen.findByRole('button', { name: 'Open project chats' });
    await act(async () => {
      fireEvent.click(chatsBtn);
    });

    // Click new chat
    const newChatBtn = screen.getByTitle('New chat');
    await act(async () => {
      fireEvent.click(newChatBtn);
    });

    // Send command requiring approval
    const textarea = screen.getByPlaceholderText(/Ask Kuractus in this chat…/i);
    fireEvent.change(textarea, { target: { value: 'Execute deploy script' } });
    const sendBtn = screen.getByRole('button', { name: /Send/i });
    await act(async () => {
      fireEvent.click(sendBtn);
    });

    // Verify approval card appears in chat
    expect(await screen.findByTestId('approval-banner')).toBeInTheDocument();
    expect(screen.getAllByText(/sandbox_shell_execute/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/HIGH RISK/i)).toBeInTheDocument();

    // Click Approve Execution
    const approveBtn = screen.getByRole('button', { name: /Approve Execution/i });
    await act(async () => {
      fireEvent.click(approveBtn);
    });

    expect(decisionSubmitted).toBe(true);

    // Verify resumed response rendered
    expect(await screen.findByText(/Resumed and finished after approval/i)).toBeInTheDocument();
  });

  it('shows concise model guidance for a structured privacy boundary error', async () => {
    global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const created = mockSessionCreate(url, init);
      if (created) return Promise.resolve(created);
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/sessions')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/chat')) return Promise.resolve({ ok: false, status: 403, text: () => Promise.resolve(JSON.stringify({ error: 'PrivacyBoundaryViolation', message: 'No local model is eligible.', details: { privacy: 'local_only' } })) });
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    await act(async () => { render(<App />); });
    fireEvent.click(screen.getAllByText(/Stateful Architecture/i)[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Open project chats' }));
    await act(async () => { fireEvent.click(screen.getByTitle('New chat')); });
    fireEvent.change(screen.getByPlaceholderText(/Ask Kuractus in this chat…/i), { target: { value: 'Keep this local' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Send/i })); });
    expect(await screen.findByText(/No local model is eligible\. This conversation cannot send its current context/i)).toBeInTheDocument();
    expect(screen.getByText(/Choose an eligible model or remove sensitive context/i)).toBeInTheDocument();
  });

  it('opens a persisted branch and sends the follow-up to its own session', async () => {
    let chatPayload: Record<string, unknown> | null = null;
    const branchId = 'branch-source-for-first-turn';
    const graph = {
      project_name: 'Stateful Architecture',
      objects: [
        {
          id: 'source-turn-for-branch', project_name: 'Stateful Architecture', session_id: 'old-session', source_message_id: 'old-message',
          object_type: 'conversation_turn', created_by: 'assistant', title: 'Source answer', content: 'The original branch context.',
          metadata_json: { role: 'assistant' }, revision: 1,
          created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z',
        },
        {
          id: branchId, project_name: 'Stateful Architecture', session_id: 'branch-session', source_message_id: null,
          object_type: 'conversation_branch', created_by: 'user', title: 'Continue from the saved answer', content: '',
          metadata_json: {}, revision: 1,
          created_at: '2026-11-02T00:00:00Z', updated_at: '2026-11-02T00:00:00Z',
        },
      ],
      edges: [{
        id: 'branch-context-edge', project_name: 'Stateful Architecture', source_object_id: 'source-turn-for-branch', target_object_id: branchId,
        relation_type: 'branches_to', edge_family: 'context', created_by: 'user', metadata_json: {},
        created_at: '2026-11-02T00:00:00Z',
      }],
      layout: { project_name: 'Stateful Architecture', layout: {}, revision: 0 },
      execution_traces: [],
      execution_history_truncated: false,
      execution_next_cursor: null,
      objects_next_cursor: null,
      edges_next_cursor: null,
    };

    global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const created = mockSessionCreate(url, init);
      if (created) return Promise.resolve(created);
      if (url.includes('/v1/workspace/projects/') && url.includes('/graph')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(graph) });
      }
      if (url.includes('/v1/workspace/projects/') && url.includes('/sessions/')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ session_id: 'branch-session', project_name: graph.project_name }) });
      }
      if (url.includes('/v1/workspace/projects/') && url.includes('/layout')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(graph.layout) });
      }
      if (url.startsWith('/v1/sessions?')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([{
          id: 'branch-session', project_name: graph.project_name, title: 'Saved fork',
          created_at: '2026-11-02T00:00:00Z', updated_at: '2026-11-02T00:00:00Z',
        }]) });
      }
      if (url === '/v1/sessions/branch-session') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({
          id: 'branch-session', project_name: graph.project_name, title: 'Saved fork',
          created_at: '2026-11-02T00:00:00Z', updated_at: '2026-11-02T00:00:00Z',
          messages: [{ id: 'snapshot-message', role: 'assistant', content: 'Inherited fork message', created_at: '2026-11-02T00:00:00Z' }],
        }) });
      }
      if (url.includes('/v1/chat')) {
        chatPayload = JSON.parse(String(init?.body));
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ run_id: 'branch-context-run', session_id: 'branch-session', status: 'completed', response: 'Continued from the saved branch.', tool_results: [] }) });
      }
      if (url.includes('/v1/runs/branch-context-run')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ id: 'branch-context-run', session_id: 'branch-session', status: 'completed', events: [] }) });
      }
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/sessions') || url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    const { container } = render(<App />);
    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0];
    await act(async () => { fireEvent.click(projectButton); });
    const openChats = await screen.findByRole('button', { name: 'Open project chats' });
    await act(async () => { fireEvent.click(openChats); });
    await act(async () => { fireEvent.click(screen.getByTitle('New chat')); });
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Board' })); });

    expect(await screen.findByText('Continue from the saved answer')).toBeInTheDocument();
    const continueInChat = [...container.querySelectorAll(`[data-id="${branchId}"] button`)]
      .find((button) => button.textContent?.includes('Open branch conversation'));
    expect(continueInChat).not.toBeNull();
    fireEvent.click(continueInChat!);
    const textarea = await screen.findByPlaceholderText(/Ask Kuractus in this chat…/i);
    expect(await screen.findByText('Inherited fork message')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Context' })).not.toBeInTheDocument();
    fireEvent.change(textarea, { target: { value: 'Continue this branch.' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Send/i })); });

    await waitFor(() => expect(chatPayload).not.toBeNull());
    expect(chatPayload).toMatchObject({
      message: 'Continue this branch.',
      session_id: 'branch-session',
    });
    expect(chatPayload).not.toHaveProperty('context_object_ids');
  });
});
