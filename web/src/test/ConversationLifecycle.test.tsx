import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';

const date = '2026-12-01T00:00:00Z';
const projectName = 'Stateful Architecture';
const row = (id: string, title: string, project_name: string | null = null) => ({
  id, title, project_name, created_at: date, updated_at: date,
});
type SessionRow = ReturnType<typeof row>;

function backend(initial: SessionRow[] = []) {
  const rows = new Map(initial.map((session) => [session.id, session]));
  const state = { refuseDelete: false, calls: [] as string[] };
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const method = init?.method ?? 'GET';
    const respond = (body: unknown, status = 200, headers?: HeadersInit) => new Response(
      status === 204 ? null : JSON.stringify(body), { status, headers },
    );
    if (url.pathname === '/v1/sessions') {
      state.calls.push(`${method} ${url.pathname}${url.search}`);
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body));
        const created = row('server-generated-id', body.title, body.project_name);
        rows.set(created.id, created);
        return respond(created, 201);
      }
      const scope = url.searchParams.get('project_name');
      const page = [...rows.values()].filter((session) => !scope || session.project_name === scope);
      if (url.searchParams.get('cursor')) return respond(page.slice(1));
      return respond(page.slice(0, 1), 200, page.length > 1 ? { 'X-Next-Cursor': 'second-page' } : undefined);
    }
    if (url.pathname.startsWith('/v1/sessions/')) {
      state.calls.push(`${method} ${url.pathname}`);
      const id = url.pathname.split('/')[3];
      const session = rows.get(id);
      if (!session) return respond({ detail: 'Session not found.' }, 404);
      if (url.pathname.endsWith('/state')) return respond({ session_id: id });
      if (method === 'PATCH') {
        session.title = JSON.parse(String(init?.body)).title;
        return respond(session);
      }
      if (method === 'DELETE') {
        if (state.refuseDelete) return respond({ detail: 'This conversation has an active run.' }, 409);
        rows.delete(id);
        return respond(null, 204);
      }
      return respond({ ...session, messages: session.id === 'project-chat' ? [{
        id: 'saved-message', role: 'user', content: 'Saved project message', created_at: date,
      }] : [] });
    }
    if (url.pathname === '/v1/models') return respond({ providers: [] });
    return respond([]);
  }));
  return state;
}

function hub() {
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Personal workspace navigation' })).getByRole('button', { name: 'Conversation' }));
}

describe('Conversation Hub', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
  });

  it('creates a standalone backend session and uses that identity to rename and delete', async () => {
    const state = backend();
    render(<App />);
    hub();
    expect(document.querySelector('.conversation-v16__all-projects')).not.toBeInTheDocument();
    const sidebar = screen.getByRole('complementary', { name: 'Workspace sidebar' });
    const create = within(sidebar).getByRole('button', { name: 'New conversation' });
    expect(create).toHaveAttribute('title', 'New conversation');
    expect(create).toHaveTextContent(/^$/);
    expect(within(sidebar).queryByRole('button', { name: /conversation notes/i })).not.toBeInTheDocument();
    fireEvent.click(create);
    const standaloneGroup = await screen.findByRole('navigation', { name: 'Standalone conversations' });
    const opened = await within(standaloneGroup).findByRole('button', { name: 'Open New conversation in Standalone' });
    expect(opened).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('Start a conversation')).toBeVisible();
    expect(screen.queryByText('New project chat')).not.toBeInTheDocument();
    expect(opened.closest('.app-shell')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Conversation view' }).closest('main')).toHaveClass('workspace--conversation-shell');
    fireEvent.contextMenu(opened);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename chat' }));
    fireEvent.change(screen.getByLabelText('Chat title'), { target: { value: 'Saved title' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save chat title' }));
    const renamed = await within(screen.getByRole('navigation', { name: 'Standalone conversations' })).findByRole('button', { name: 'Open Saved title in Standalone' });
    expect(state.calls).toContain('PATCH /v1/sessions/server-generated-id');
    fireEvent.contextMenu(renamed);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete chat' }));
    await waitFor(() => expect(renamed).not.toBeInTheDocument());
    expect(state.calls).toContain('DELETE /v1/sessions/server-generated-id');
    expect(window.confirm).toHaveBeenCalled();
    expect(localStorage.getItem('aura-v7-chats')).not.toContain('server-generated-id');
  });

  it('keeps the full saved title for a conversation started from Home', async () => {
    const state = backend();
    const title = 'Explain a coroutine in a short Markdown answer.';
    const { unmount } = render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Project for new conversation' }));
    fireEvent.click(screen.getByRole('option', { name: projectName }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Start a conversation' }), { target: { value: title } });
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(state.calls).toContain('POST /v1/sessions'));
    expect(await screen.findByText(title, { selector: '.chat-thread-item strong' })).toBeInTheDocument();

    unmount();
    localStorage.removeItem('aura-v7-chats');
    render(<App />);
    hub();
    const directory = await screen.findByRole('region', { name: 'Conversations' });
    expect(await within(directory).findByRole('button', { name: `Open ${title} in ${projectName}` })).toBeInTheDocument();
  });

  it('opens a saved project conversation and preserves it when deletion fails', async () => {
    const state = backend([row('project-chat', 'Project history', projectName)]);
    state.refuseDelete = true;
    render(<App />);
    hub();
    const directory = await screen.findByRole('region', { name: 'Conversations' });
    const open = await within(directory).findByRole('button', { name: 'Open Project history in Stateful Architecture' });
    fireEvent.click(open);
    expect(await screen.findByText('Saved project message')).toBeInTheDocument();
    const projectGroup = await screen.findByRole('group', { name: `${projectName} chats` });
    const sidebarItem = await within(projectGroup).findByRole('button', { name: 'Open Project history in Stateful Architecture' });
    fireEvent.contextMenu(sidebarItem);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete chat' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This conversation has an active run.');
    expect(sidebarItem).toBeInTheDocument();
  });

  it('opens the project Conversation surface and uses the same rename and delete actions', async () => {
    const state = backend([row('project-chat', 'Project history', projectName)]);
    render(<App />);
    fireEvent.click(screen.getAllByText(projectName)[0].closest('button')!);
    fireEvent.click(await screen.findByRole('button', { name: 'Open project chats' }));
    expect(document.querySelector('.chat-thread-rail')).not.toBeInTheDocument();
    expect(document.querySelector('.project-workspace-heading-v16')).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Conversations' })).toBeInTheDocument();
    const projectChats = await screen.findByRole('group', { name: `${projectName} chats` });
    fireEvent.click(await within(projectChats).findByText('Project history'));
    expect(screen.getByRole('navigation', { name: 'Personal workspace navigation' }).querySelector('[aria-label="Conversation"]')).toHaveAttribute('aria-current', 'page');
    expect(await screen.findByText('Saved project message')).toBeInTheDocument();
    fireEvent.contextMenu(within(projectChats).getByText('Project history'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename chat' }));
    fireEvent.change(screen.getByLabelText('Chat title'), { target: { value: 'Renamed project chat' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save chat title' }));
    fireEvent.contextMenu(await within(projectChats).findByText('Renamed project chat'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete chat' }));
    await waitFor(() => expect(within(projectChats).queryByText('Renamed project chat')).not.toBeInTheDocument());
    expect(state.calls).toContain('PATCH /v1/sessions/project-chat');
    expect(state.calls).toContain('DELETE /v1/sessions/project-chat');
  });

  it('uses all backend pages to discard persisted cache entries absent after restore', async () => {
    const state = backend([row('before-a', 'Backup A'), row('before-b', 'Backup B', projectName)]);
    const stash = Array.from({ length: 10 }, (_, index) => ({
      id: `old-${index}`, sessionId: `after-${index}`, projectId: null,
      source: 'live', title: `After snapshot ${index}`, summary: '', updated: 'now', messages: [],
    }));
    localStorage.setItem('aura-v7-chats', JSON.stringify(stash));
    const app = render(<App />);
    hub();
    const directory = await screen.findByRole('region', { name: 'Conversations' });
    expect(await within(directory).findByRole('button', { name: 'Open Backup B in Stateful Architecture' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Open After snapshot/ })).not.toBeInTheDocument();
    expect(state.calls).toContain('GET /v1/sessions?page_size=100&cursor=second-page');
    expect(localStorage.getItem('aura-v7-chats')).not.toContain('After snapshot');
    app.unmount();

    render(<App />);
    hub();
    const standalone = await screen.findByRole('navigation', { name: 'Standalone conversations' });
    expect(await within(standalone).findByRole('button', { name: 'Open Backup A in Standalone' })).toBeInTheDocument();
    expect(within(standalone).queryByRole('button', { name: /Open After snapshot/ })).not.toBeInTheDocument();
  });
});
