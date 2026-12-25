import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import App from '../App';
import * as folderConn from '../lib/folderConnections';

async function openWorkspaceSearch() {
  fireEvent.click(screen.getByRole('button', { name: /Search anything/i }));
  return screen.findByRole('textbox', { name: 'Search saved workspace content' });
}

describe('Navigation and Workspace Shell Invariants', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/models')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ providers: [] }),
        });
      }
      if (url.includes('/v1/sessions')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve([]),
        });
      }
      if (url.includes('/v1/memory')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve([]),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      });
    });
  });

  it('renders the V16 shell navigation without browser tabs or an address bar', async () => {
    await act(async () => {
      render(<App />);
    });

    const nav = screen.getByRole('navigation', { name: 'Personal workspace navigation' });
    for (const label of ['Home', 'Conversation', 'Projects', 'Notes', 'Library', 'Automations', 'Preferences']) {
      expect(within(nav).getByTitle(label)).toBeInTheDocument();
    }
    expect(nav).toBeInTheDocument();
    expect(document.querySelector('.workspace-chrome')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/enter a URL/i)).not.toBeInTheDocument();
  });

  it('opens the Conversation Directory with All/Standalone/project filters and opens a thread with back navigation', async () => {
    const savedProject = {
      id: 'session-live-a', title: 'Saved architecture decision', project_name: 'Stateful Architecture',
      created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
    };
    const savedStandalone = {
      id: 'session-live-standalone', title: 'Quick standalone note chat', project_name: null,
      created_at: '2026-12-01T01:00:00Z', updated_at: '2026-12-01T01:00:00Z',
    };
    const otherFetch = vi.mocked(global.fetch).getMockImplementation()!;
    vi.mocked(global.fetch).mockImplementation((url, options) => {
      if (String(url).includes('/v1/sessions?')) return Promise.resolve(new Response(JSON.stringify([savedProject, savedStandalone])));
      if (String(url).endsWith('/v1/sessions/session-live-a')) return Promise.resolve(new Response(JSON.stringify({ ...savedProject, messages: [] })));
      if (String(url).endsWith('/v1/sessions/session-live-standalone')) return Promise.resolve(new Response(JSON.stringify({ ...savedStandalone, messages: [] })));
      return otherFetch(url, options);
    });
    window.localStorage.setItem('aura-v7-chats', JSON.stringify([
      {
        id: 'live-thread-a', projectId: 'stateful', title: 'Saved architecture decision',
        summary: 'A persisted project conversation', updated: 'just now', messages: [], source: 'live', sessionId: 'session-live-a',
      },
      {
        id: 'live-thread-s', projectId: null, title: 'Quick standalone note chat',
        summary: 'Not tied to a project', updated: '2m ago', messages: [], source: 'live', sessionId: 'session-live-standalone',
      },
    ]));
    await act(async () => { render(<App />); });

    fireEvent.click(within(screen.getByRole('navigation', { name: 'Personal workspace navigation' })).getByTitle('Conversation'));
    const directory = await screen.findByRole('region', { name: 'Conversations' });
    const filterTabs = await within(directory).findByRole('tablist', { name: 'Filter conversations' });
    expect(within(filterTabs).getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true');
    expect(await within(directory).findByRole('button', { name: 'Open Saved architecture decision in Stateful Architecture' })).toBeInTheDocument();
    expect(within(directory).getByRole('button', { name: 'Open Quick standalone note chat in Standalone' })).toBeInTheDocument();
    expect(document.querySelector('.project-chat-workspace')).not.toBeInTheDocument();

    // Filter to Standalone only
    fireEvent.click(within(filterTabs).getByRole('tab', { name: 'Standalone' }));
    expect(within(directory).queryByRole('button', { name: 'Open Saved architecture decision in Stateful Architecture' })).not.toBeInTheDocument();
    expect(within(directory).getByRole('button', { name: 'Open Quick standalone note chat in Standalone' })).toBeInTheDocument();

    // Filter to project & search
    fireEvent.click(within(filterTabs).getByRole('tab', { name: 'Stateful Architecture' }));
    expect(within(directory).getByRole('button', { name: 'Open Saved architecture decision in Stateful Architecture' })).toBeInTheDocument();
    expect(within(directory).queryByRole('button', { name: 'Open Quick standalone note chat in Standalone' })).not.toBeInTheDocument();

    fireEvent.change(within(directory).getByRole('searchbox', { name: 'Search conversations' }), { target: { value: 'architecture' } });
    const savedThread = await within(directory).findByRole('button', { name: 'Open Saved architecture decision in Stateful Architecture' });
    fireEvent.click(savedThread);

    // Opens full-height thread hiding directory list, with compact back button & project breadcrumb
    await waitFor(() => expect(document.querySelector('.project-chat-workspace')).toBeInTheDocument());
    expect(document.querySelector('.conversation-dir')).not.toBeInTheDocument();
    expect(document.querySelector('.project-workspace-heading-v16')).not.toBeInTheDocument();
    const backBtn = screen.getByRole('button', { name: 'Conversations' });
    expect(backBtn).toBeInTheDocument();

    // Back returns to Conversation Directory
    fireEvent.click(backBtn);
    expect(await screen.findByRole('tablist', { name: 'Filter conversations' })).toBeInTheDocument();
    expect(document.querySelector('.project-chat-workspace')).not.toBeInTheDocument();
  });

  it('clicking a project conversation under PINNED PROJECTS opens ConversationView without Project Workspace banner', async () => {
    const saved = {
      id: 'session-sidebar-proj', title: 'Sidebar pinned chat', project_name: 'Stateful Architecture',
      created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
    };
    const otherFetch = vi.mocked(global.fetch).getMockImplementation()!;
    vi.mocked(global.fetch).mockImplementation((url, options) => {
      if (String(url).includes('/v1/sessions?')) return Promise.resolve(new Response(JSON.stringify([saved])));
      if (String(url).endsWith('/v1/sessions/session-sidebar-proj')) return Promise.resolve(new Response(JSON.stringify({ ...saved, messages: [{ id: 'm1', role: 'assistant', content: 'Loaded in dedicated view', created_at: '2026-12-01T00:00:00Z' }] })));
      return otherFetch(url, options);
    });
    window.localStorage.setItem('aura-v7-chats', JSON.stringify([{
      id: 'live-sidebar-proj', projectId: 'stateful', title: 'Sidebar pinned chat',
      summary: 'Pinned under project in sidebar', updated: 'just now', messages: [], source: 'live', sessionId: 'session-sidebar-proj',
    }]));
    await act(async () => { render(<App />); });

    const projectGroup = await screen.findByRole('group', { name: 'Stateful Architecture chats' });
    fireEvent.click(await within(projectGroup).findByRole('button', { name: 'Open Sidebar pinned chat in Stateful Architecture' }));

    expect(await screen.findByText('Loaded in dedicated view')).toBeInTheDocument();
    expect(document.querySelector('.conversation-v16__topbar')).toBeInTheDocument();
    expect(document.querySelector('.project-workspace-heading-v16')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Conversations' })).toBeInTheDocument();
    const topbar = document.querySelector<HTMLElement>('.conversation-v16__topbar')!;
    expect(within(topbar).getByRole('button', { name: 'Stateful Architecture' })).toBeInTheDocument();
    expect(within(projectGroup).getByRole('button', { name: 'Open Sidebar pinned chat in Stateful Architecture' })).toHaveAttribute('aria-current', 'page');
  });

  it('runs a real workspace search from the V16 search action and displays backend results', async () => {
    const searchResults = [{
      object_id: 'object-search-1', object_type: 'manual_note', title: 'A saved finding',
      excerpt: 'This contains the phrase unique omnibox search.', project_name: null,
      created_by: 'user', updated_at: '2026-10-01T12:00:00Z',
    }];
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/workspace/search')) return Promise.resolve({ ok: true, json: () => Promise.resolve(searchResults) });
      if (url.includes('/v1/workspace/projects')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/sessions') || url.includes('/v1/memory') || url.includes('/v1/workspace/notes') || url.includes('/v1/workspace/library')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    await act(async () => { render(<App />); });

    const input = await openWorkspaceSearch();
    fireEvent.change(input, { target: { value: 'unique omnibox search' } });
    await act(async () => { fireEvent.submit(input.closest('form')!); });

    expect(await screen.findByText('A saved finding')).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/v1/workspace/search?query=unique+omnibox+search'));
  });

  it('loads later pages from the backend workspace search', async () => {
    const first = {
      object_id: 'search-page-one', object_type: 'manual_note', title: 'First saved result',
      excerpt: 'First page matching phrase.', project_name: null, created_by: 'user', updated_at: '2026-10-01T12:00:00Z',
    };
    const second = { ...first, object_id: 'search-page-two', title: 'Older saved result', excerpt: 'Later page matching phrase.' };
    global.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/v1/workspace/search?')) {
        const params = new URL(url, 'http://aura.test').searchParams;
        return Promise.resolve({
          ok: true,
          headers: new Headers(params.has('cursor') ? {} : { 'X-Next-Cursor': 'search-older-page' }),
          json: () => Promise.resolve(params.has('cursor') ? [second] : [first]),
        } as Response);
      }
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) } as Response);
      if (url.includes('/v1/sessions') || url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response);
      return Promise.resolve({ ok: true, headers: new Headers(), json: () => Promise.resolve([]) } as Response);
    });
    await act(async () => { render(<App />); });

    const input = await openWorkspaceSearch();
    fireEvent.change(input, { target: { value: 'matching phrase' } });
    await act(async () => { fireEvent.submit(input.closest('form')!); });
    expect(await screen.findByText('First saved result')).toBeInTheDocument();
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/v1/workspace/search?query=matching+phrase&limit=25'));

    fireEvent.click(screen.getByRole('button', { name: 'Load more results' }));
    expect(await screen.findByText('Older saved result')).toBeInTheDocument();
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/v1/workspace/search?query=matching+phrase&limit=25&cursor=search-older-page'));
    expect(screen.getByText('First saved result')).toBeInTheDocument();
  });

  it('merges indexed connected-folder metadata and opens the original file on demand', async () => {
    const indexedFile: folderConn.IndexedFolderFile = {
      connectionId: 'folder-1', connectionName: 'Research', relativePath: 'papers/overview.pdf',
      name: 'overview.pdf', size: 512, lastModified: 1760000000000, mimeType: 'application/pdf',
    };
    vi.spyOn(folderConn, 'searchDirectoryIndexes').mockResolvedValue([indexedFile]);
    const openFile = vi.spyOn(folderConn, 'openIndexedFolderFile').mockResolvedValue(new File(['contents'], 'overview.pdf', { type: 'application/pdf' }));
    const originalCreateObjectURL = URL.createObjectURL;
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:aura-folder-file') });
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/workspace/search')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/workspace/projects')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/sessions') || url.includes('/v1/memory') || url.includes('/v1/workspace/notes') || url.includes('/v1/workspace/library')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    await act(async () => { render(<App />); });

    const input = await openWorkspaceSearch();
    fireEvent.change(input, { target: { value: 'overview.pdf' } });
    await act(async () => { fireEvent.submit(input.closest('form')!); });
    fireEvent.click(await screen.findByRole('button', { name: /overview\.pdf/ }));
    await waitFor(() => expect(openFile).toHaveBeenCalledWith(indexedFile));
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreateObjectURL });
  });

  it('opens a persisted search match at its node in the project Board', async () => {
    const project = { id: 'search-project', name: 'Search Project', subtitle: 'Indexed workspace', created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z' };
    const object = { id: 'search-match-1', project_name: project.name, session_id: null, source_message_id: null, object_type: 'context_bridge', created_by: 'user', title: 'Bridge match', content: '', metadata_json: { bridge_options: { conclusions: true }, bridge_sections: { conclusions: 'Keep this conclusion.' } }, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z' };
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/workspace/search')) return Promise.resolve({ ok: true, json: () => Promise.resolve([{ object_id: object.id, object_type: object.object_type, title: object.title, excerpt: 'Keep this conclusion.', project_name: project.name, created_by: 'user', updated_at: object.updated_at }]) });
      if (url.includes('/v1/workspace/projects/') && url.includes('/graph')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ project_name: project.name, objects: [object], edges: [], layout: { project_name: project.name, layout: {}, revision: 0, updated_at: null }, execution_traces: [] }) });
      if (url.includes('/v1/workspace/projects')) return Promise.resolve({ ok: true, json: () => Promise.resolve([project]) });
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/sessions') || url.includes('/v1/memory') || url.includes('/v1/workspace/notes') || url.includes('/v1/workspace/library')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    await act(async () => { render(<App />); });

    const input = await openWorkspaceSearch();
    fireEvent.change(input, { target: { value: 'bridge match unique' } });
    await act(async () => { fireEvent.submit(input.closest('form')!); });
    fireEvent.click(await screen.findByRole('button', { name: /Bridge match/ }));

    const viewTabs = await screen.findByRole('tablist', { name: 'Conversation views' });
    expect(within(viewTabs).getByRole('tab', { name: 'Board' })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/v1/workspace/projects/Search%20Project/graph')));
    await waitFor(() => expect(document.querySelector('[data-id="search-match-1"]')).toHaveClass('selected'), { timeout: 5000 });
  });

  it('opens a project-scoped manual note at its node in the project Board', async () => {
    const project = { id: 'note-project', name: 'Note Project', subtitle: 'Project notes', created_at: '2026-10-02T00:00:00Z', updated_at: '2026-10-02T00:00:00Z' };
    const note = { id: 'board-note-search-match', project_name: project.name, session_id: null, source_message_id: null, object_type: 'manual_note', created_by: 'user', title: 'Board note match', content: 'Project-specific constraints.', metadata_json: {}, created_at: '2026-10-02T00:00:00Z', updated_at: '2026-10-02T00:00:00Z' };
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v1/workspace/search')) return Promise.resolve({ ok: true, json: () => Promise.resolve([{ object_id: note.id, object_type: note.object_type, title: note.title, excerpt: note.content, project_name: project.name, created_by: 'user', updated_at: note.updated_at }]) });
      if (url.includes('/v1/workspace/projects/') && url.includes('/graph')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ project_name: project.name, objects: [note], edges: [], layout: { project_name: project.name, layout: {}, revision: 0, updated_at: null }, execution_traces: [] }) });
      if (url.includes('/v1/workspace/projects')) return Promise.resolve({ ok: true, json: () => Promise.resolve([project]) });
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) });
      if (url.includes('/v1/sessions') || url.includes('/v1/memory') || url.includes('/v1/workspace/notes') || url.includes('/v1/workspace/library')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    await act(async () => { render(<App />); });

    const input = await openWorkspaceSearch();
    fireEvent.change(input, { target: { value: 'board note match' } });
    await act(async () => { fireEvent.submit(input.closest('form')!); });
    fireEvent.click(await screen.findByRole('button', { name: /Board note match/ }));

    const viewTabs = await screen.findByRole('tablist', { name: 'Conversation views' });
    expect(within(viewTabs).getByRole('tab', { name: 'Board' })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/v1/workspace/projects/Note%20Project/graph')));
    await waitFor(() => expect(document.querySelector('[data-id="board-note-search-match"]')).toHaveClass('selected'));
  });

  it('opening a project shows one project overview in the V16 page shell', async () => {
    await act(async () => {
      render(<App />);
    });

    const projectButton = screen.getByTitle('Stateful Architecture');
    await act(async () => { fireEvent.click(projectButton); });

    expect(await screen.findByRole('heading', { name: 'Stateful Architecture' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Project navigation' })).toBeInTheDocument();
    expect(document.querySelector('.workspace-chrome')).not.toBeInTheDocument();
  });

  it('returns from a Library preview with the collection, view, focus and scroll retained', async () => {
    render(<App />);
    fireEvent.click(screen.getByTitle('Library'));
    const reference = await screen.findByRole('button', { name: 'Reference' });
    fireEvent.click(within(reference.parentElement!).getByRole('button', { name: 'Study' }));
    fireEvent.click(screen.getByTitle('Grid view'));
    const file = (await screen.findByText(/German A1 Tracker/i)).closest('button')!;
    const workspace = file.closest('main')!;
    workspace.scrollTop = 176;
    fireEvent.click(file);
    expect(await screen.findByRole('button', { name: 'Back to Library' })).toBeVisible();
    expect(file).not.toBeVisible();
    workspace.scrollTop = 0;
    fireEvent.click(screen.getByRole('button', { name: 'Back to Library' }));
    expect(file).toBeVisible();
    expect(file).toHaveFocus();
    expect(file.closest('article')).toHaveClass('is-search-focused', 'library-item--grid');
    expect(document.querySelector('.library-collections .is-active')).toHaveTextContent('Study');
    expect(workspace.scrollTop).toBe(176);
  });

  it('project navigation exposes only Overview, Files, and Memory, while Board/Split live in Conversation view', async () => {
    await act(async () => {
      render(<App />);
    });

    const projectButton = screen.getByTitle('Stateful Architecture');
    await act(async () => { fireEvent.click(projectButton); });

    const nav = await screen.findByRole('navigation', { name: 'Project navigation' });
    expect(within(nav).getByRole('button', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('button', { name: 'Files' })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: 'Memory' })).toBeInTheDocument();
    expect(within(nav).queryByRole('button', { name: 'Conversations' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('button', { name: 'Board' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('button', { name: 'Split' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Open in Conversation/i })).not.toBeInTheDocument();

    fireEvent.click(within(nav).getByRole('button', { name: 'Memory' }));
    await waitFor(() => expect(screen.getByRole('navigation', { name: 'Project navigation' }).querySelector('button.is-active')).toHaveTextContent('Memory'));
    expect(await screen.findByRole('heading', { name: 'Project Memory' })).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Project navigation' })).getByRole('button', { name: 'Files' }));
    await waitFor(() => expect(screen.getByRole('navigation', { name: 'Project navigation' }).querySelector('button.is-active')).toHaveTextContent('Files'));
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Project navigation' })).getByRole('button', { name: 'Overview' }));
    await waitFor(() => expect(screen.getByRole('navigation', { name: 'Project navigation' }).querySelector('button.is-active')).toHaveTextContent('Overview'));

    // Switching to Board / Split happens via ConversationView's compact top bar
    fireEvent.click(await screen.findByRole('button', { name: 'Open Board' }));
    const viewTabs = await screen.findByRole('tablist', { name: 'Conversation views' });
    expect(within(viewTabs).getByRole('tab', { name: 'Board' })).toHaveAttribute('aria-selected', 'true');
    expect(document.querySelector('.project-workspace-heading-v16')).not.toBeInTheDocument();
    expect(document.querySelector('.routing-trigger-wrap')).not.toBeInTheDocument();
    expect(document.querySelector('.inspector-toggle')).not.toBeInTheDocument();

    fireEvent.click(within(viewTabs).getByRole('tab', { name: 'Split' }));
    expect(within(viewTabs).getByRole('tab', { name: 'Split' })).toHaveAttribute('aria-selected', 'true');
    expect(document.querySelector('.routing-trigger-wrap')).not.toBeInTheDocument();
    expect(document.querySelector('.inspector-toggle')).not.toBeInTheDocument();
    expect(document.querySelector('.workspace-chrome')).not.toBeInTheDocument();
  });

  it('searches every Library reference linked to the project from Project Files', async () => {
    const match = {
      id: 'far-project-file', name: 'A far-page source', kind: 'PDF', collection: 'Research',
      detail: 'Contains the old unique phrase', tags: ['reference'], project_names: ['Stateful Architecture'],
      size: 2048, mime_type: 'application/pdf', revision: 1, created_at: '2026-10-02T00:00:00Z', updated_at: '2026-10-02T00:00:00Z',
    };
    const olderMatch = { ...match, id: 'older-project-file', name: 'An older source' };
    global.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/v1/workspace/library?')) {
        const params = new URL(url, 'http://aura.test').searchParams;
        if (params.has('q')) return Promise.resolve({
          ok: true,
          headers: new Headers(params.has('cursor') ? {} : { 'X-Next-Cursor': 'older-file-page' }),
          json: () => Promise.resolve(params.has('cursor') ? [olderMatch] : [match]),
        } as Response);
        return Promise.resolve({ ok: true, headers: new Headers(), json: () => Promise.resolve([]) } as Response);
      }
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) } as Response);
      if (url.includes('/v1/sessions')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response);
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response);
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) } as Response);
    });
    await act(async () => { render(<App />); });

    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    const filesButton = screen.getAllByRole('button').find((button) => button.textContent?.includes('Project + linked Library'))!;
    await act(async () => { fireEvent.click(filesButton); });

    fireEvent.change(screen.getByPlaceholderText('Search project files and artifacts'), { target: { value: 'old unique phrase' } });
    expect(await screen.findByText('A far-page source')).toBeInTheDocument();
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/v1/workspace/library?page_size=50&q=old+unique+phrase&project_name=Stateful+Architecture'));
    expect(screen.queryByText(/Search covers loaded Library references/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Load more matches' }));
    expect(await screen.findByText('An older source')).toBeInTheDocument();
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/v1/workspace/library?page_size=50&cursor=older-file-page&q=old+unique+phrase&project_name=Stateful+Architecture'));
  });

  it('searches all unlinked Library references from the project link picker', async () => {
    const candidate = {
      id: 'unloaded-library-candidate', name: 'A far-page source', kind: 'PDF', collection: 'Research',
      detail: 'Contains an unlinked unique phrase', tags: ['reference'], project_names: [],
      size: 2048, mime_type: 'application/pdf', revision: 1, created_at: '2026-10-02T00:00:00Z', updated_at: '2026-10-02T00:00:00Z',
    };
    global.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/v1/workspace/library?')) {
        const params = new URL(url, 'http://aura.test').searchParams;
        if (params.has('unlinked_project_name') && params.has('q')) return Promise.resolve({
          ok: true,
          headers: new Headers(),
          json: () => Promise.resolve([candidate]),
        } as Response);
        return Promise.resolve({ ok: true, headers: new Headers(), json: () => Promise.resolve([]) } as Response);
      }
      if (url.includes(`/v1/workspace/library/${candidate.id}`) && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...candidate, project_names: body.project_names, revision: body.expected_revision + 1 }) } as Response);
      }
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) } as Response);
      if (url.includes('/v1/sessions')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response);
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response);
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) } as Response);
    });
    await act(async () => { render(<App />); });

    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => { fireEvent.click(projectButton); });
    const filesButton = screen.getAllByRole('button').find((button) => button.textContent?.includes('Project + linked Library'))!;
    await act(async () => { fireEvent.click(filesButton); });
    fireEvent.click(screen.getByRole('button', { name: /Link from Library/i }));
    fireEvent.change(screen.getByPlaceholderText('Search all unlinked Library files'), { target: { value: 'unlinked unique phrase' } });

    const result = await screen.findByRole('button', { name: /A far-page source/ });
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/v1/workspace/library?page_size=50&q=unlinked+unique+phrase&unlinked_project_name=Stateful+Architecture'));
    await act(async () => { fireEvent.click(result); });

    await waitFor(() => {
      const update = vi.mocked(global.fetch).mock.calls.find(([input, init]) => String(input).includes(`/v1/workspace/library/${candidate.id}`) && init?.method === 'PUT');
      expect(update).toBeDefined();
      expect(JSON.parse(String(update?.[1]?.body)).project_names).toContain('Stateful Architecture');
      expect(JSON.parse(String(update?.[1]?.body)).expected_revision).toBe(1);
    });
    expect(screen.queryByRole('button', { name: /A far-page source/ })).not.toBeInTheDocument();
  });


  it('file object opens its dedicated preview surface without a browser tab strip', async () => {
    await act(async () => {
      render(<App />);
    });

    // Click Library via sidebar title
    const libraryNav = screen.getByTitle('Library');
    await act(async () => {
      fireEvent.click(libraryNav);
    });

    // Click on a library item to open dedicated tab
    const fileItem = await screen.findByText(/German A1 Tracker/i);
    await act(async () => {
      fireEvent.click(fileItem.closest('button')!);
    });

    expect(await screen.findByRole('button', { name: /Open in browser/ })).toBeInTheDocument();
    expect(document.querySelector('.file-preview-view')).toBeInTheDocument();
    expect(document.querySelector('.workspace-chrome')).not.toBeInTheDocument();
  });

  it('exposes Preferences from the shell and leaves browser history controls out of the workspace', async () => {
    await act(async () => {
      render(<App />);
    });

    fireEvent.click(within(screen.getByRole('navigation', { name: 'Personal workspace navigation' })).getByTitle('Preferences'));
    expect(await screen.findByRole('heading', { name: 'Preferences' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Server API token' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Models and API keys' })).toBeInTheDocument();
    expect(screen.queryByText(/Routing Studio/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Set up server access|Manage server token/i }));
    expect(await screen.findByRole('dialog', { name: 'API access' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close API access' }));
    expect(screen.queryByTitle('Back')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Forward')).not.toBeInTheDocument();
  });

  it('keeps model and reasoning controls inside the composer without exposing routing UI', async () => {
    await act(async () => {
      render(<App />);
    });

    // Open a project, then open its conversations in ConversationView.
    const projectButton = screen.getAllByText(/Stateful Architecture/i)[0].closest('button')!;
    await act(async () => {
      fireEvent.click(projectButton);
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open project chats' })); });

    const composer = screen.getByPlaceholderText(/Ask Kuractus in this chat/i);
    fireEvent.focus(composer);
    expect(screen.getByRole('button', { name: 'Conversation model' })).toHaveTextContent('Automatic');
    expect(screen.getByRole('button', { name: 'Conversation reasoning' })).toHaveTextContent('Auto');
    expect(document.querySelector('.routing-trigger-wrap')).not.toBeInTheDocument();
    expect(screen.queryByText(/Routing…|System Balanced|Winning scope|Routing Studio/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Assistant work mode/i })).not.toBeInTheDocument();

    // Old sidebar model picker is absent
    expect(screen.queryByTestId('model-picker')).not.toBeInTheDocument();
    expect(screen.queryByText(/Select Model Override/i)).not.toBeInTheDocument();
  });

  it('truthfully handles connected-folder when directory picker is unsupported', async () => {
    vi.spyOn(folderConn, 'supportsDirectoryPicker').mockReturnValue(false);

    await act(async () => {
      render(<App />);
    });

    // Go to Library
    const libraryNav = screen.getByTitle('Library');
    await act(async () => {
      fireEvent.click(libraryNav);
    });

    // The unsupported note is rendered
    expect(screen.getByText(/Folder connections need Chrome or Edge/i)).toBeInTheDocument();
  });

  it('jumps Chat to the clicked node message in Split view across threads and re-focuses on repeat clicks', async () => {
    const scrollIntoViewMock = vi.spyOn(window.HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});

    const project = { id: 'split-project', name: 'Split Project', subtitle: 'Split nav test', created_at: '2026-10-02T00:00:00Z', updated_at: '2026-10-02T00:00:00Z' };
    const sessions = [
      { id: 'sess-a', title: 'Thread A', project_name: project.name, created_at: '2026-10-02T00:00:00Z', updated_at: '2026-10-02T00:01:00Z' },
      { id: 'sess-b', title: 'Thread B', project_name: project.name, created_at: '2026-10-02T00:02:00Z', updated_at: '2026-10-02T00:03:00Z' },
    ];
    const messagesBySession: Record<string, Array<{ id: string; role: string; content: string; created_at: string }>> = {
      'sess-a': [
        { id: 'msg-a-u1', role: 'user', content: 'Question in Thread A', created_at: '2026-10-02T00:00:00Z' },
        { id: 'msg-a-a1', role: 'assistant', content: 'Answer in Thread A', created_at: '2026-10-02T00:00:10Z' },
      ],
      'sess-b': [
        { id: 'msg-b-u1', role: 'user', content: 'Question in Thread B', created_at: '2026-10-02T00:02:00Z' },
        { id: 'msg-b-a1', role: 'assistant', content: 'Target answer in Thread B', created_at: '2026-10-02T00:02:10Z' },
      ],
    };
    const graphPayload = {
      project_name: project.name,
      objects: [
        {
          id: 'obj-b-u1', project_name: project.name, session_id: 'sess-b', source_message_id: 'msg-b-u1',
          object_type: 'conversation_turn', created_by: 'user', title: 'Question in Thread B', content: 'Question in Thread B',
          metadata_json: { role: 'user' }, revision: 1, created_at: '2026-10-02T00:02:00Z', updated_at: '2026-10-02T00:02:00Z',
        },
        {
          id: 'obj-b-a1', project_name: project.name, session_id: 'sess-b', source_message_id: 'msg-b-a1',
          object_type: 'conversation_turn', created_by: 'assistant', title: 'Thread B target node', content: 'Target answer in Thread B',
          metadata_json: { role: 'assistant' }, revision: 1, created_at: '2026-10-02T00:02:10Z', updated_at: '2026-10-02T00:02:10Z',
        },
      ],
      edges: [
        { id: 'edge-b-1', project_name: project.name, source_object_id: 'obj-b-u1', target_object_id: 'obj-b-a1', relation_type: 'reply', edge_family: 'context', created_by: 'system', created_at: '2026-10-02T00:02:10Z', updated_at: '2026-10-02T00:02:10Z' },
      ],
      execution_traces: [],
      layout: { project_name: project.name, layout: {}, revision: 0, updated_at: null },
    };

    global.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/models')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ providers: [] }) } as Response);
      if (url.includes('/v1/memory')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response);
      if (url.includes('/v1/workspace/projects/') && url.includes('/graph')) return Promise.resolve({ ok: true, json: () => Promise.resolve(graphPayload) } as Response);
      if (url.includes('/v1/workspace/projects')) return Promise.resolve({ ok: true, json: () => Promise.resolve([project]) } as Response);
      if (url.includes('/v1/workspace/notes') || url.includes('/v1/workspace/library')) return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response);
      if (url.includes('/v1/sessions/') && url.endsWith('/execution-state')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ run_id: null, run_status: null }) } as Response);
      if (url.includes('/v1/sessions/sess-')) {
        const id = url.includes('sess-b') ? 'sess-b' : 'sess-a';
        const session = sessions.find((s) => s.id === id)!;
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...session, messages: messagesBySession[id] }) } as Response);
      }
      if (url.includes('/v1/sessions')) return Promise.resolve({ ok: true, json: () => Promise.resolve(sessions) } as Response);
      if (url.includes('/v1/workspace/sessions/') && url.includes('/attach')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ session_id: 'sess-a', project_name: project.name }) } as Response);
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) } as Response);
    });

    await act(async () => { render(<App />); });
    await act(async () => { fireEvent.click(await screen.findByTitle('Split Project')); });
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Open Board' })); });
    const viewTabs = await screen.findByRole('tablist', { name: 'Conversation views' });
    await act(async () => { fireEvent.click(within(viewTabs).getByRole('tab', { name: 'Split' })); });

    const nodeCard = await screen.findByText('Thread B target node');
    const rfNode = nodeCard.closest('.react-flow__node')!;
    expect(rfNode).toBeTruthy();

    scrollIntoViewMock.mockClear();
    await act(async () => { fireEvent.click(rfNode); });

    const splitChat = document.querySelector<HTMLElement>('.split-workspace__chat')!;
    await waitFor(() => {
      expect(within(splitChat).getByText('Target answer in Thread B')).toBeInTheDocument();
      expect(scrollIntoViewMock).toHaveBeenCalled();
    });
    const focusedBubble = within(splitChat).getByText('Target answer in Thread B').closest('.chat-message');
    expect(focusedBubble).toHaveClass('is-focused');

    const prevCalls = scrollIntoViewMock.mock.calls.length;
    await act(async () => { fireEvent.click(rfNode); });
    await waitFor(() => expect(scrollIntoViewMock.mock.calls.length).toBeGreaterThan(prevCalls));
  });
});

