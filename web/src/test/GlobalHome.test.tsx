import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { GlobalHome } from '../components/global/GlobalHome';
import type { ProjectRecord } from '../data/workspaceData';
import type { ModelCatalog } from '../types';

const project: ProjectRecord = {
  id: 'project-a',
  name: 'Project A',
  subtitle: 'A real project',
  status: 'active',
  accent: 'purple',
  updated: 'today',
  meta: '0 conversations',
  thesis: '',
  next: '',
  source: 'user',
};

const modelCatalog: ModelCatalog = {
  providers: [{
    id: 'openai', label: 'ChatGPT', kind: 'cloud', available: true,
    base_url: 'https://api.openai.com/v1', privacy_status: 'cloud',
    models: [{ id: 'test-model', label: 'Context Model', capabilities: ['general'], tool_support: 'supported', reasoning_support: 'high' }],
  }],
};

describe('GlobalHome', () => {
  it('starts an automatic conversation with per-turn limits and preserves the model, reasoning, and attachment', async () => {
    const onStartConversation = vi.fn();
    const onImportContextFiles = vi.fn().mockResolvedValue([{ id: 'library-file-1', name: 'outline.md' }]);
    const { container } = render(
      <GlobalHome
        projects={[project]}
        conversations={[]}
        defaultProjectId={project.id}
        modelCatalog={modelCatalog}
        onStartConversation={onStartConversation}
        onImportContextFiles={onImportContextFiles}
        onOpenConversation={vi.fn()}
        onOpenConversations={vi.fn()}
        onOpenProjects={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByRole('textbox', { name: 'Start a conversation' }), { target: { value: 'Review the outline' } });
    expect(screen.queryByRole('button', { name: 'Conversation mode' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Run limits'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Local models only' }));

    const file = new File(['research notes'], 'outline.md', { type: 'text/markdown' });
    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(input).not.toBeNull();
    fireEvent.change(input!, { target: { files: [file] } });
    await screen.findByText('outline.md');

    fireEvent.click(screen.getByRole('button', { name: 'Conversation model' }));
    fireEvent.click(screen.getByRole('option', { name: 'ChatGPT · Context Model' }));
    fireEvent.click(screen.getByRole('button', { name: 'Conversation reasoning' }));
    fireEvent.click(screen.getByRole('option', { name: 'High' }));

    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(onStartConversation).toHaveBeenCalledWith(project.id, 'Review the outline', { local_only: true }, ['library-file-1'], 'openai:test-model', 'high'));
    expect(onImportContextFiles).toHaveBeenCalledWith([file], project.id);
  });

  it('uses Enter to submit the prompt while Shift+Enter remains available for a new line', () => {
    const onStartConversation = vi.fn();
    render(
      <GlobalHome
        projects={[project]}
        conversations={[]}
        defaultProjectId={project.id}
        onStartConversation={onStartConversation}
        onImportContextFiles={vi.fn().mockResolvedValue([])}
        onOpenConversation={vi.fn()}
        onOpenConversations={vi.fn()}
        onOpenProjects={vi.fn()}
      />,
    );

    const prompt = screen.getByRole('textbox', { name: 'Start a conversation' });
    fireEvent.change(prompt, { target: { value: 'A concise prompt' } });
    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter', charCode: 13, shiftKey: false });
    expect(onStartConversation).toHaveBeenCalledWith(project.id, 'A concise prompt', undefined, [], null, null);
  });
});
