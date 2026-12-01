/**
 * DemoLiveSeparation.test.tsx
 *
 * Invariant: demo threads (source: 'demo') MUST NOT silently call POST /v1/chat.
 * Invariant: new live threads are created by handleStartLiveChat, not by
 *            mutating a demo thread.
 * Invariant: clicking "Start live chat" from demo banner creates a brand-new
 *            thread with source: 'live'.
 * Invariant: CTA with draft text sends that exact text; CTA with empty draft
 *            persists a session without sending a chat turn.
 */
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import App from '../App';
import { CREATED_TEST_SESSION_ID, mockSessionCreate } from './sessionFixtures';

describe('Demo / Live Separation', () => {
  let postCalls: { url: string; body: string }[];

  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
    postCalls = [];

    global.fetch = vi.fn().mockImplementation((url: string, options?: RequestInit) => {
      const created = mockSessionCreate(url, options);
      if (created) return Promise.resolve(created);
      if (options?.method === 'POST' && url.includes('/v1/chat')) {
        postCalls.push({ url, body: typeof options.body === 'string' ? options.body : '' });
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ run_id: 'run-1', session_id: 'sess-1', status: 'completed', response: 'Reply', tool_results: [] }),
        });
      }
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [{ id: 'test-provider', label: 'Test Provider', kind: 'cloud', available: true, base_url: '', privacy_status: 'cloud', models: [{ id: 'test-model', label: 'Test Model', capabilities: ['general'], tool_support: 'supported', reasoning_support: 'high' }] }] }) });
      if (url.includes('/v1/sessions')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
  });

  async function openStatefulChats() {
    await act(async () => { render(<App />); });
    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    const chatsBtn = (await screen.findByText(/Open project chats/i)).closest('button')!;
    await act(async () => { fireEvent.click(chatsBtn); });
  }

  it('all seed threads are marked as demo', async () => {
    const { initialChatThreads } = await import('../data/workspaceData');
    const nonDemo = initialChatThreads.filter((t) => t.source !== 'demo');
    expect(nonDemo).toHaveLength(0);
  });

  it('sending text from a demo thread does NOT call POST /v1/chat', async () => {
    await openStatefulChats();

    // The active thread is a demo thread — type and press Enter
    const textarea = screen.getByPlaceholderText(/Ask Kuractus in this chat/i);
    await act(async () => {
      fireEvent.change(textarea, { target: { value: 'Test from demo' } });
      fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false });
    });

    // Wait for any potential async effects
    await act(async () => { await new Promise((r) => window.setTimeout(r, 100)); });

    expect(postCalls).toHaveLength(0);
  });

  it('demo thread shows a demo-mode banner', async () => {
    await openStatefulChats();
    expect(screen.getByText(/demo thread/i)).toBeInTheDocument();
  });

  it('keeps Stop available for a local demo run', async () => {
    await openStatefulChats();
    const textarea = screen.getByPlaceholderText(/Ask Kuractus in this chat/i);
    fireEvent.change(textarea, { target: { value: 'Stop this local demo response' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Send/i })); });

    expect(await screen.findByText('Kuractus is working')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Stop/i })); });
    expect(screen.queryByText('Kuractus is working')).not.toBeInTheDocument();
    expect(postCalls).toHaveLength(0);
  });

  it('shows live progress and supports cancellation when Start live chat launches the first turn', async () => {
    let completeChat: (() => void) | null = null;
    const fetchMock = vi.fn().mockImplementation((url: string, options?: RequestInit) => {
      const created = mockSessionCreate(url, options);
      if (created) return Promise.resolve(created);
      if (options?.method === 'POST' && url.includes('/v1/chat')) {
        postCalls.push({ url, body: typeof options.body === 'string' ? options.body : '' });
        return new Promise((resolve) => {
          completeChat = () => resolve({
            ok: true,
            json: () => Promise.resolve({ run_id: 'run-cta-cancel', session_id: 'session-cta-cancel', status: 'cancelled', response: 'Run cancelled.', tool_results: [] }),
          });
        });
      }
      if (url.includes('/v1/runs/cancel-turn')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ run_id: 'run-cta-cancel', status: 'cancellation_requested', already_requested: false }) });
      }
      if (url.includes('/v1/runs/run-cta-cancel')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ events: [] }) });
      }
      if (url.includes('/v1/models') || url.includes('/v1/sessions') || url.includes('/v1/memory')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    global.fetch = fetchMock;
    await openStatefulChats();

    fireEvent.change(screen.getByPlaceholderText(/Ask Kuractus in this chat/i), { target: { value: 'Start a live turn that can be stopped' } });
    await act(async () => { fireEvent.click(screen.getByText('Start live chat')); });

    expect(await screen.findByText('Kuractus is working')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Stop$/i })); });
    expect(await screen.findByRole('button', { name: 'Stop requested' })).toBeDisabled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/v1/runs/cancel-turn'))).toBe(true);
    expect(postCalls).toHaveLength(1);

    await act(async () => { completeChat?.(); });
    await waitFor(() => expect(screen.queryByText('Kuractus is working')).not.toBeInTheDocument());
  });

  it('newThread creates a live thread (source: live)', async () => {
    await openStatefulChats();

    // Click the new-thread button
    const newChatBtn = screen.getByTitle('New chat');
    await act(async () => { fireEvent.click(newChatBtn); });

    // The new thread is live — demo banner must be gone
    const demoBanners = screen.queryAllByText(/demo thread/i);
    expect(demoBanners).toHaveLength(0);
  });

  it('CTA with non-empty draft creates live thread AND sends exact draft text to backend', async () => {
    await openStatefulChats();

    // Type a draft message
    const textarea = screen.getByPlaceholderText(/Ask Kuractus in this chat/i);
    const draftText = 'Explain the architecture';
    await act(async () => {
      fireEvent.change(textarea, { target: { value: draftText } });
    });
    const modelControl = screen.getByRole('button', { name: 'Conversation model' });
    fireEvent.click(modelControl);
    fireEvent.click(screen.getByRole('option', { name: /Test Model · Test Provider/ }));
    expect(modelControl).toHaveTextContent('Test Model · Test Provider');
    const reasoningControl = screen.getByRole('button', { name: 'Conversation reasoning' });
    fireEvent.click(reasoningControl);
    fireEvent.click(screen.getByRole('option', { name: 'High' }));
    expect(reasoningControl).toHaveTextContent('High');

    // Click "Start live chat" CTA button
    const ctaBtn = screen.getByText('Start live chat');
    await act(async () => { fireEvent.click(ctaBtn); });

    // Wait for async backend call
    await act(async () => { await new Promise((r) => window.setTimeout(r, 100)); });

    // The CTA created a fresh live thread instead of promoting the demo thread.
    expect(await screen.findByRole('heading', { name: draftText })).toBeInTheDocument();
    expect(screen.queryByText(/demo thread/i)).not.toBeInTheDocument();
    // Backend was called exactly once.
    expect(postCalls).toHaveLength(1);
    // The exact draft text was sent — NOT the literal CTA label.
    const payload = JSON.parse(postCalls[0].body);
    expect(payload.message).toBe(draftText);
    expect(payload.message).not.toBe('Start live chat');
    expect(payload.session_id).toBe(CREATED_TEST_SESSION_ID);
    expect(payload.client_turn_id).toEqual(expect.any(String));
    expect(payload.model_override).toBe('test-provider:test-model');
    expect(payload.reasoning_override).toBe('high');
    expect(payload).not.toHaveProperty('task_type');
    expect(payload.context_object_ids).toBeUndefined();
    expect(await screen.findByText('Reply')).toBeInTheDocument();
  });

  it('CTA with empty draft creates live thread without sending a chat turn', async () => {
    await openStatefulChats();

    // Ensure textarea is empty
    const textarea = screen.getByPlaceholderText(/Ask Kuractus in this chat/i);
    await act(async () => {
      fireEvent.change(textarea, { target: { value: '' } });
    });

    // Click CTA
    const ctaBtn = screen.getByText('Start live chat');
    await act(async () => { fireEvent.click(ctaBtn); });

    // Wait for any potential async
    await act(async () => { await new Promise((r) => window.setTimeout(r, 100)); });

    // No chat turn was submitted
    expect(postCalls).toHaveLength(0);

    // Demo banner is gone — we switched to the new live thread
    expect(screen.queryAllByText(/demo thread/i)).toHaveLength(0);
  });
});
