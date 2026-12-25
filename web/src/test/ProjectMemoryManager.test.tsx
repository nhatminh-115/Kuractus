import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectMemoryManager } from '../components/global/ProjectMemoryManager';
import type { ProjectMemoryRecord } from '../types';

function createFetchMock() {
  const storeByProject: Record<string, ProjectMemoryRecord[]> = {
    'Alpha Project': [
      {
        name: 'arch_stack',
        memory_type: 'architecture',
        description: 'FastAPI + React + Tauri shell.',
        content: 'Async SQLAlchemy with SQLite in desktop mode.',
        updated_at: '2026-12-25T00:00:00+00:00',
      },
      {
        name: 'adr_cache',
        memory_type: 'decision',
        description: 'Snapshot PROJECT_MEMORY.md once per run.',
        content: '**Decision:** Freeze at run start.',
        updated_at: '2026-12-25T00:00:00+00:00',
      },
    ],
    'Beta Project': [],
  };

  const buildIndex = (projectName: string) => {
    const items = storeByProject[projectName] ?? [];
    if (items.length === 0) return `# Project Memory Index: ${projectName}\n\n_No project memories saved yet._\n`;
    return `# Project Memory Index: ${projectName}\n\n` + items.map((m) => `- \`${m.name}\` (${m.memory_type}): ${m.description}`).join('\n');
  };

  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const match = url.match(/\/v1\/projects\/([^/]+)\/memory(?:\/([^/?]+))?/);
    if (!match) {
      return new Response(JSON.stringify({}), { status: 404, headers: { 'Content-Type': 'application/json' } });
    }
    const projectName = decodeURIComponent(match[1]);
    const topicName = match[2] ? decodeURIComponent(match[2]) : null;
    const memories = storeByProject[projectName] ?? (storeByProject[projectName] = []);

    if (method === 'GET' && !topicName) {
      return new Response(JSON.stringify({
        project_name: projectName,
        memories,
        index_markdown: buildIndex(projectName),
        max_files: 50,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (method === 'POST' && !topicName) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const record: ProjectMemoryRecord = {
        name: body.name,
        memory_type: body.memory_type,
        description: body.description,
        content: body.content,
        updated_at: '2026-12-25T01:00:00+00:00',
      };
      const idx = memories.findIndex((m) => m.name === record.name);
      if (idx >= 0) memories[idx] = record;
      else memories.push(record);
      return new Response(JSON.stringify({ ...record, action: idx >= 0 ? 'updated' : 'created' }), {
        status: idx >= 0 ? 200 : 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (method === 'PUT' && topicName) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const idx = memories.findIndex((m) => m.name === topicName);
      if (idx < 0) {
        return new Response(JSON.stringify({ detail: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      memories[idx] = { ...memories[idx], ...body };
      return new Response(JSON.stringify({ ...memories[idx], action: 'updated' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (method === 'DELETE' && topicName) {
      const idx = memories.findIndex((m) => m.name === topicName);
      if (idx < 0) {
        return new Response(JSON.stringify({ detail: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      memories.splice(idx, 1);
      return new Response(null, { status: 204 });
    }

    return new Response(JSON.stringify({ detail: 'Method not allowed' }), { status: 405 });
  });
}

describe('ProjectMemoryManager', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    global.fetch = createFetchMock() as unknown as typeof fetch;
  });

  it('lists, filters, views PROJECT_MEMORY.md, creates, edits, deletes, and reloads on project switch', async () => {
    const { rerender } = render(<ProjectMemoryManager projectName="Alpha Project" />);

    expect(await screen.findByText('arch_stack')).toBeInTheDocument();
    expect(screen.getByText('adr_cache')).toBeInTheDocument();

    // Filter by Decisions
    fireEvent.click(screen.getByRole('tab', { name: /Decisions \(1\)/i }));
    expect(screen.queryByText('arch_stack')).not.toBeInTheDocument();
    expect(screen.getByText('adr_cache')).toBeInTheDocument();

    // Switch back to All
    fireEvent.click(screen.getByRole('tab', { name: /All \(2\)/i }));
    expect(screen.getByText('arch_stack')).toBeInTheDocument();

    // View PROJECT_MEMORY.md
    fireEvent.click(screen.getByRole('button', { name: /View PROJECT_MEMORY\.md/i }));
    const indexPanel = screen.getByLabelText('PROJECT_MEMORY.md index');
    expect(within(indexPanel).getByText(/Project Memory Index: Alpha Project/)).toBeInTheDocument();
    fireEvent.click(within(indexPanel).getByRole('button', { name: /Close/i }));

    // Create a new convention memory
    fireEvent.click(screen.getByRole('button', { name: /New memory/i }));
    fireEvent.change(screen.getByLabelText(/Name \(slug\)/i), { target: { value: 'test_cmd' } });
    fireEvent.change(screen.getByLabelText(/^Type$/i), { target: { value: 'convention' } });
    fireEvent.change(screen.getByLabelText(/Description/i), { target: { value: 'Use pytest and vitest.' } });
    fireEvent.change(screen.getByLabelText(/Content \(Markdown\)/i), { target: { value: 'Run pytest tests/unit.' } });
    fireEvent.click(screen.getByRole('button', { name: /Save memory/i }));

    expect(await screen.findByText('test_cmd')).toBeInTheDocument();

    // Edit the created memory
    const card = screen.getByText('test_cmd').closest('article')!;
    fireEvent.click(within(card).getByRole('button', { name: /Edit/i }));
    fireEvent.change(screen.getByLabelText(/Description/i), { target: { value: 'Use pytest + npm test.' } });
    fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));

    expect(await screen.findByText('Use pytest + npm test.')).toBeInTheDocument();

    // Delete the memory
    const updatedCard = screen.getByText('test_cmd').closest('article')!;
    fireEvent.click(within(updatedCard).getByRole('button', { name: /Delete/i }));
    fireEvent.click(within(updatedCard).getByRole('button', { name: /Confirm delete/i }));
    await waitFor(() => expect(screen.queryByText('test_cmd')).not.toBeInTheDocument());

    // Switching projects clears Alpha state and loads Beta's isolated memories
    rerender(<ProjectMemoryManager projectName="Beta Project" />);
    expect(await screen.findByText('No project memories saved yet')).toBeInTheDocument();
    expect(screen.queryByText('arch_stack')).not.toBeInTheDocument();
  });
});
