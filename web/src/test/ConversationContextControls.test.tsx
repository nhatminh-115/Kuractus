import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationContextControls } from '../components/chat/ConversationContextControls';
import { api } from '../services/api';
import type { ConversationContextStatus } from '../types';

const available: ConversationContextStatus = {
  availability: 'available', recent_turns: 6, eligible_messages: 18, retained_messages: 20, estimated_tokens: 1250,
  compacted_messages: 0, compacted_at: null, before_estimated_tokens: null, after_estimated_tokens: null,
};
const compacted: ConversationContextStatus = {
  ...available, availability: 'compacted', eligible_messages: 0, estimated_tokens: 420,
  compacted_messages: 18, compacted_at: '2026-12-01T00:00:00Z', before_estimated_tokens: 1250, after_estimated_tokens: 420,
};

describe('Manual conversation context', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reports running and estimated savings for the active conversation', async () => {
    vi.spyOn(api, 'fetchConversationContext').mockResolvedValue(available);
    let finish!: (result: ConversationContextStatus) => void;
    const compact = vi.spyOn(api, 'compactConversationContext').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<ConversationContextControls sessionId="active-chat" runActive={false} />);
    const button = screen.getByRole('button', { name: 'Compact context now' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(compact).toHaveBeenCalledWith('active-chat');
    expect(button).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Compacting conversation context');
    await act(async () => { finish(compacted); });
    expect(screen.getByText(/Last compaction/)).toHaveTextContent(`${(1250).toLocaleString()} → 420 estimated tokens`);
    expect(screen.getByText(/The full chat remains available/)).toBeInTheDocument();
  });

  it('blocks active runs and lets the user reconcile an ambiguous write', async () => {
    const inspect = vi.spyOn(api, 'fetchConversationContext').mockResolvedValue(available);
    vi.spyOn(api, 'compactConversationContext').mockRejectedValue(new TypeError('Connection lost'));
    const { rerender } = render(<ConversationContextControls sessionId="active-chat" runActive />);
    const button = screen.getByRole('button', { name: 'Compact context now' });
    await screen.findByText(/Finish or stop/);
    expect(button).toBeDisabled();
    rerender(<ConversationContextControls sessionId="active-chat" runActive={false} />);
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm compaction');
    inspect.mockResolvedValue({ ...compacted, availability: 'up_to_date', strategy: 'llm_structured' });
    fireEvent.click(screen.getByRole('button', { name: 'Check context again' }));
    expect(await screen.findByText(/Last compaction/)).toHaveTextContent('420 estimated tokens');
    expect(screen.getByText('Structured summary')).toBeInTheDocument();
    expect(button).toBeDisabled();
  });

  it('displays local extractive strategy badge when compacted locally', async () => {
    vi.spyOn(api, 'fetchConversationContext').mockResolvedValue({
      ...compacted,
      availability: 'up_to_date',
      strategy: 'extractive',
    });
    render(<ConversationContextControls sessionId="local-chat" runActive={false} />);
    expect(await screen.findByText('Local extractive')).toBeInTheDocument();
    expect(screen.getByText(/Last compaction/)).toHaveTextContent(`${(1250).toLocaleString()} → 420 estimated tokens`);
  });
});
