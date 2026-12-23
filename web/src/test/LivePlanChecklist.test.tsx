import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ChatPane } from '../components/chat/ChatPane';
import { LivePlanChecklist } from '../components/chat/LivePlanChecklist';
import type { ChatMessage, TaskPlanState } from '../types';

const samplePlan: TaskPlanState = {
  intent: 'Inspect and fix build',
  skills: ['coding'],
  steps: [
    { index: 1, action: 'Read failing test output', status: 'verified', finding: 'Identified missing export' },
    { index: 2, action: 'Patch module export', status: 'in_progress' },
    { index: 3, action: 'Re-run Vitest suite', status: 'pending' },
  ],
};

describe('LivePlanChecklist and editorial ChatPane layout', () => {
  it('expands automatically while active, renders progress, findings, and toggles collapse', () => {
    render(<LivePlanChecklist plan={samplePlan} runActive />);

    const header = screen.getByRole('button', { name: /Plan · 1\/3 steps/i });
    expect(header).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('coding')).toBeInTheDocument();
    expect(screen.getByText('In progress')).toBeInTheDocument();
    expect(screen.getByText('Read failing test output')).toBeInTheDocument();
    expect(screen.getByText('Identified missing export')).toBeInTheDocument();
    expect(screen.getByText('Patch module export')).toBeInTheDocument();

    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Read failing test output')).not.toBeInTheDocument();
  });

  it('defaults to collapsed when all steps are verified and expands on click', () => {
    const completedPlan: TaskPlanState = {
      intent: 'Ship feature',
      steps: [
        { index: 1, action: 'Implement backend', status: 'verified', finding: 'All API tests green' },
        { index: 2, action: 'Implement UI', status: 'verified', finding: 'Typecheck passed' },
      ],
    };

    render(<LivePlanChecklist plan={completedPlan} runActive={false} />);

    const header = screen.getByRole('button', { name: /Plan · 2\/2 steps/i });
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Completed')).toBeInTheDocument();
    expect(screen.queryByText('All API tests green')).not.toBeInTheDocument();

    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('All API tests green')).toBeInTheDocument();
  });

  it('renders assistant responses in borderless editorial layout and user prompts in compact bubbles', () => {
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: 'Please check the build.' },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Here is the **verified** summary.',
        status: 'Completed',
        plan: {
          steps: [
            { index: 1, action: 'Check build', status: 'verified', finding: 'Exit code 0' },
          ],
        },
      },
    ];

    const { container } = render(
      <ChatPane
        projectName="Kuractus"
        threadTitle="Build check"
        messages={messages}
        onMessagesChange={() => {}}
      />,
    );

    const userBubble = container.querySelector('.chat-message--user .chat-message__bubble--user');
    expect(userBubble).toBeInTheDocument();
    expect(userBubble).toHaveTextContent('Please check the build.');

    const assistantEditorial = container.querySelector('.chat-message--assistant .chat-message__editorial');
    expect(assistantEditorial).toBeInTheDocument();
    expect(assistantEditorial).toHaveTextContent('Here is the verified summary.');
    expect(container.querySelector('.chat-message--assistant .chat-message__bubble')).not.toBeInTheDocument();

    expect(screen.getByRole('button', { name: /Plan · 1\/1 steps/i })).toBeInTheDocument();
  });
});
