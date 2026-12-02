import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ChatPane, type ChatPaneProps } from '../components/chat/ChatPane';

const renderChat = (props: Partial<ChatPaneProps> = {}) => render(<ChatPane
  projectName="Project"
  threadTitle="Test conversation"
  messages={[]}
  onMessagesChange={vi.fn()}
  isLiveThread
  contextIsLive
  {...props}
/>);

describe('Chat composer', () => {
  it('exposes Instant for DeepSeek and forwards the selection to the turn', () => {
    const onSelectReasoning = vi.fn();
    renderChat({
      modelCatalog: {
        providers: [{
          id: 'deepseek',
          label: 'DeepSeek',
          kind: 'cloud',
          available: true,
          base_url: 'https://api.deepseek.com',
          privacy_status: 'cloud',
          models: [{
            id: 'deepseek-flash',
            label: 'DeepSeek V4 1 Flash',
            capabilities: ['reasoning'],
            tool_support: 'supported',
            reasoning_support: 'max',
          }],
        }],
      },
      selectedModel: 'deepseek:deepseek-flash',
      onSelectReasoning,
    });

    const settings = screen.getByRole('group', { name: 'Message settings' });
    fireEvent.click(within(settings).getByRole('button', { name: 'Conversation reasoning' }));
    const options = screen.getByRole('listbox', { name: 'Conversation reasoning' });
    const instant = within(options).getByRole('option', { name: 'Instant' });
    expect(instant).toHaveTextContent('Disable DeepSeek thinking');
    fireEvent.click(instant);
    expect(onSelectReasoning).toHaveBeenCalledWith('instant');
  });

  it('does not advertise Instant for providers without a no-thinking wire mode', () => {
    renderChat({
      modelCatalog: {
        providers: [{
          id: 'openai',
          label: 'OpenAI',
          kind: 'cloud',
          available: true,
          base_url: 'https://api.openai.com/v1',
          privacy_status: 'cloud',
          models: [{
            id: 'o3-mini',
            label: 'o3-mini',
            capabilities: ['reasoning'],
            tool_support: 'supported',
            reasoning_support: 'max',
          }],
        }],
      },
      selectedModel: 'openai:o3-mini',
    });

    const settings = screen.getByRole('group', { name: 'Message settings' });
    fireEvent.click(within(settings).getByRole('button', { name: 'Conversation reasoning' }));
    const options = screen.getByRole('listbox', { name: 'Conversation reasoning' });
    expect(within(options).queryByRole('option', { name: 'Instant' })).not.toBeInTheDocument();
  });

  it('keeps the main input and send action apart from settings and preserves local-only constraints', async () => {
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    const onAttachRequest = vi.fn();
    renderChat({ onSendMessage, onAttachRequest });
    const textarea = screen.getByRole('textbox', { name: 'Message' });
    const settings = screen.getByRole('group', { name: 'Message settings' });
    expect(settings).not.toContainElement(textarea);
    expect(textarea.parentElement).toContainElement(screen.getByRole('button', { name: 'Send' }));
    fireEvent.click(screen.getByRole('button', { name: 'Attach project object' }));
    expect(onAttachRequest).toHaveBeenCalledOnce();

    fireEvent.click(within(settings).getByRole('button', { name: 'Run limits' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Run limits' })).getByRole('checkbox', { name: 'Local models only' }));
    fireEvent.pointerDown(textarea);
    fireEvent.change(textarea, { target: { value: 'Keep this local' } });
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    expect(onSendMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledWith('Keep this local', [], { local_only: true }, [], null, 'auto'));
  });

  it('shows one popover at a time and supports all Context dismiss actions', () => {
    renderChat();
    const context = screen.getByRole('button', { name: 'Message context' });
    const limits = screen.getByRole('button', { name: 'Run limits' });
    const settings = screen.getByRole('group', { name: 'Message settings' });
    fireEvent.click(context);
    const contextDialog = screen.getByRole('dialog', { name: 'Context' });
    expect(contextDialog.parentElement).toBe(document.body);
    expect(screen.getByRole('button', { name: 'Close context panel' })).toHaveFocus();
    fireEvent.click(limits);
    expect(contextDialog).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Local models only' })).toHaveFocus();
    fireEvent.click(within(settings).getByRole('button', { name: 'Conversation model' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('listbox', { name: 'Conversation model' })).toBeVisible();
    fireEvent.click(context);
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(context).toHaveFocus();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(context);
    fireEvent.pointerDown(screen.getByRole('textbox', { name: 'Message' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(context);
    fireEvent.click(screen.getByRole('button', { name: 'Close context panel' }));
    expect(context).toHaveFocus();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it.each([
    { top: 680, bottom: 712, placement: 'above' },
    { top: 20, bottom: 52, placement: 'below' },
  ])('fits the popover $placement its trigger and within a narrow viewport', ({ top, bottom, placement }) => {
    vi.stubGlobal('innerHeight', 740);
    vi.stubGlobal('innerWidth', 310);
    try {
      renderChat();
      const context = screen.getByRole('button', { name: 'Message context' });
      context.getBoundingClientRect = () => ({ top, bottom, left: 260, right: 292 } as DOMRect);
      fireEvent.click(context);
      const panel = screen.getByRole('dialog', { name: 'Context' });
      expect(panel).toHaveAttribute('data-placement', placement);
      expect(panel.style.left).toBe('12px');
      expect(panel.style.width).toBe('286px');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
