import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ExecutionSidecar } from '../components/chat/ExecutionSidecar';

describe('ExecutionSidecar', () => {
  it('expands operational details on demand', () => {
    render(
      <ExecutionSidecar
        title="Kuractus · 1 step"
        onClose={vi.fn()}
        steps={[{
          id: 'model',
          label: 'Model selected',
          detail: 'DeepSeek · DeepSeek V4 1 Flash',
          status: 'done',
          details: [
            { label: 'Provider', value: 'DeepSeek' },
            { label: 'Model', value: 'DeepSeek V4 1 Flash' },
            { label: 'Context window', value: '64,000 tokens' },
          ],
        }]}
      />,
    );

    expect(screen.queryByText('Context window')).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: 'Show details for Model selected' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);

    expect(screen.getByText('Context window')).toBeInTheDocument();
    expect(screen.getByText('64,000 tokens')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide details for Model selected' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('keeps the close action distinct and accessible', () => {
    const onClose = vi.fn();
    render(<ExecutionSidecar title="Kuractus" steps={[]} onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: 'Close execution trace' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
