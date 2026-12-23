import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PreferencesView } from '../components/global/PreferencesView';
import { api } from '../services/api';
import type { UserMemoryRecord } from '../types';

const initialMemories: UserMemoryRecord[] = [
  {
    name: 'user_os',
    memory_type: 'user',
    description: 'Windows 11 with PowerShell 5.1.',
    content: 'Prefers concise responses.',
    updated_at: '2026-12-23T00:00:00Z',
  },
  {
    name: 'always_timers',
    memory_type: 'feedback',
    description: 'Always attach watchdog timers.',
    content: '**Rule:** Set timers.\n**Why:** Avoid hangs.\n**When to apply:** Always.',
    updated_at: '2026-12-23T00:00:00Z',
  },
];

describe('Preferences User Memory Manager', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api, 'fetchSkills').mockResolvedValue({ skills: [], available_capabilities: [] });
    vi.spyOn(api, 'fetchHooks').mockResolvedValue({ hooks: [] });
  });

  it('lists and filters memories, views MEMORY.md, creates, edits, and deletes', async () => {
    let items = [...initialMemories];
    vi.spyOn(api, 'fetchUserMemories').mockImplementation(async () => ({
      memories: items,
      index_markdown: '# Global User Memory Index\n\n- `user_os` (user): Windows 11 with PowerShell 5.1.\n',
      max_files: 50,
    }));
    const upsertSpy = vi.spyOn(api, 'upsertUserMemory').mockImplementation(async (payload) => {
      const next: UserMemoryRecord = {
        ...payload,
        updated_at: '2026-12-23T01:00:00Z',
      };
      items = [...items, next];
      return { ...next, action: 'created' };
    });
    const updateSpy = vi.spyOn(api, 'updateUserMemory').mockImplementation(async (name, payload) => {
      const current = items.find((item) => item.name === name)!;
      const next: UserMemoryRecord = {
        ...current,
        memory_type: payload.memory_type ?? current.memory_type,
        description: payload.description ?? current.description,
        content: payload.content ?? current.content,
        updated_at: '2026-12-23T02:00:00Z',
      };
      items = items.map((item) => (item.name === name ? next : item));
      return { ...next, action: 'updated' };
    });
    const deleteSpy = vi.spyOn(api, 'deleteUserMemory').mockImplementation(async (name) => {
      items = items.filter((item) => item.name !== name);
    });

    render(
      <PreferencesView
        apiTokenConfigured={false}
        desktop={false}
        onOpenApiAccess={vi.fn()}
        onOpenAIProvider={vi.fn()}
        onOpenDesktopSettings={vi.fn()}
      />,
    );

    expect(await screen.findByText('2 saved')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Manage memory/i }));

    expect(await screen.findByRole('heading', { name: 'User Memory' })).toBeInTheDocument();
    expect(screen.getByText('user_os')).toBeInTheDocument();
    expect(screen.getByText('always_timers')).toBeInTheDocument();

    // Filter tabs
    fireEvent.click(screen.getByRole('tab', { name: 'Learned Rules (1)' }));
    expect(screen.queryByText('user_os')).not.toBeInTheDocument();
    expect(screen.getByText('always_timers')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'All (2)' }));

    // View MEMORY.md index
    fireEvent.click(screen.getByRole('button', { name: /View MEMORY\.md/i }));
    expect(await screen.findByText(/# Global User Memory Index/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Hide MEMORY\.md/i }));

    // Create new memory
    fireEvent.click(screen.getByRole('button', { name: /New memory/i }));
    fireEvent.change(screen.getByLabelText('Name (slug)'), { target: { value: 'docs_url' } });
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'reference' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Internal docs link.' } });
    fireEvent.change(screen.getByLabelText('Content (Markdown)'), { target: { value: 'https://docs.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save memory' }));

    await waitFor(() => expect(upsertSpy).toHaveBeenCalledWith({
      name: 'docs_url',
      memory_type: 'reference',
      description: 'Internal docs link.',
      content: 'https://docs.example.com',
    }));
    expect(await screen.findByText('docs_url')).toBeInTheDocument();

    // Edit existing memory
    const userCard = screen.getByText('user_os').closest<HTMLElement>('article')!;
    fireEvent.click(within(userCard).getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Windows 11 + WSL2.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith('user_os', expect.objectContaining({
      description: 'Windows 11 + WSL2.',
    })));
    expect(await screen.findByText('Windows 11 + WSL2.')).toBeInTheDocument();

    // Delete memory with inline confirmation
    const docsCard = screen.getByText('docs_url').closest<HTMLElement>('article')!;
    fireEvent.click(within(docsCard).getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(docsCard).getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith('docs_url'));
    expect(screen.queryByText('docs_url')).not.toBeInTheDocument();

    // Back button must never have title="Back"
    const backBtn = screen.getByRole('button', { name: /Back to Preferences/i });
    expect(backBtn).not.toHaveAttribute('title', 'Back');
    fireEvent.click(backBtn);
    expect(await screen.findByRole('heading', { name: 'Preferences' })).toBeInTheDocument();
  });
});
