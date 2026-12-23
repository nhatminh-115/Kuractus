import {
  ArrowLeft,
  ArrowRight,
  FolderKanban,
  MessageSquareText,
  PanelRightOpen,
  Pencil,
  Plus,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { ChatThreadRecord, ProjectRecord } from '../../data/workspaceData';
import type { WorkspaceMode } from '../../types';
import { useConversationActions } from '../chat/ConversationActions';

export type ConversationDirectoryFilter = 'all' | 'standalone' | string;

interface ConversationViewProps {
  projects: ProjectRecord[];
  conversations: { thread: ChatThreadRecord; project: ProjectRecord | null }[];
  projectId: string | null;
  activeProjectId: string | null;
  activeThreadId: string | null;
  mode: WorkspaceMode;
  showDirectory?: boolean;
  directoryFilter?: ConversationDirectoryFilter;
  onDirectoryFilterChange?: (filter: ConversationDirectoryFilter) => void;
  onSelectProject: (projectId: string | null) => void;
  onOpenProject?: (projectId: string) => void;
  onChangeMode: (mode: WorkspaceMode) => void;
  onOpenConversation: (threadId: string) => void;
  onNewConversation: (projectId?: string | null) => void;
  onBackToList?: () => void;
  creatingConversation: boolean;
  onRenameConversation: (id: string, title: string) => Promise<void>;
  onDeleteConversation: (id: string) => Promise<void>;
  loading: boolean;
  loadError: string | null;
  onRetry: () => void;
  onUpdateConversationNote: (threadId: string, note: string) => void;
  showInspectorToggle: boolean;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  hideConversationList?: boolean;
  children?: ReactNode;
}

const modes: { id: WorkspaceMode; label: string }[] = [
  { id: 'chat', label: 'Conversation' },
  { id: 'board', label: 'Board' },
  { id: 'split', label: 'Split' },
];

export function ConversationView({
  projects,
  conversations,
  projectId,
  activeProjectId,
  activeThreadId,
  mode,
  showDirectory = false,
  directoryFilter = 'all',
  onDirectoryFilterChange,
  onOpenProject,
  onChangeMode,
  onOpenConversation,
  onNewConversation,
  onBackToList,
  creatingConversation,
  onRenameConversation,
  onDeleteConversation,
  loading,
  loadError,
  onRetry,
  onUpdateConversationNote,
  showInspectorToggle,
  inspectorOpen,
  onToggleInspector,
  children,
}: ConversationViewProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [internalFilter, setInternalFilter] = useState<ConversationDirectoryFilter>(directoryFilter);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');

  const effectiveFilter = onDirectoryFilterChange ? directoryFilter : internalFilter;
  const setFilter = (next: ConversationDirectoryFilter) => {
    if (onDirectoryFilterChange) onDirectoryFilterChange(next);
    else setInternalFilter(next);
  };

  const activeProject = (projectId ?? activeProjectId)
    ? projects.find((item) => item.id === (projectId ?? activeProjectId)) ?? null
    : null;

  const filteredConversations = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return conversations.filter(({ thread, project }) => {
      if (effectiveFilter === 'standalone' && (thread.projectId || project)) return false;
      if (effectiveFilter !== 'all' && effectiveFilter !== 'standalone') {
        const matchesProject = thread.projectId === effectiveFilter || project?.id === effectiveFilter;
        if (!matchesProject) return false;
      }
      if (!query) return true;
      const projectName = project?.name ?? thread.projectName ?? 'Standalone';
      return `${thread.title} ${thread.summary ?? ''} ${projectName}`.toLowerCase().includes(query);
    });
  }, [conversations, effectiveFilter, searchQuery]);

  const actions = useConversationActions(
    filteredConversations.map(({ thread }) => thread),
    onRenameConversation,
    onDeleteConversation,
  );

  const beginNoteEdit = (threadId: string, note: string) => {
    setEditingNoteId(threadId);
    setNoteDraft(note);
  };

  const cancelNoteEdit = () => {
    setEditingNoteId(null);
    setNoteDraft('');
  };

  const saveNoteEdit = () => {
    if (!editingNoteId) return;
    onUpdateConversationNote(editingNoteId, noteDraft.trim());
    cancelNoteEdit();
  };

  const handleNewFromDirectory = () => {
    if (effectiveFilter === 'all' || effectiveFilter === 'standalone') {
      onNewConversation(null);
    } else {
      onNewConversation(effectiveFilter);
    }
  };

  if (showDirectory) {
    return (
      <section className="conversation-dir" aria-label="Conversations">
        <div className="conversation-dir__inner">
          <header className="conversation-dir__header">
            <div className="conversation-dir__title-group">
              <h1>Conversations</h1>
              <span className="conversation-dir__count" aria-label={`${filteredConversations.length} conversations`}>
                {filteredConversations.length}
              </span>
            </div>
            <button
              className="conversation-v16__new conversation-dir__new"
              type="button"
              onClick={handleNewFromDirectory}
              disabled={creatingConversation}
              aria-label="New conversation"
            >
              <Plus size={15} />
              <span>New conversation</span>
            </button>
          </header>

          <div className="conversation-dir__toolbar">
            <div className="conversation-dir__filters" role="tablist" aria-label="Filter conversations">
              <button
                type="button"
                role="tab"
                aria-selected={effectiveFilter === 'all'}
                className={effectiveFilter === 'all' ? 'is-active' : ''}
                onClick={() => setFilter('all')}
              >
                All
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveFilter === 'standalone'}
                className={effectiveFilter === 'standalone' ? 'is-active' : ''}
                onClick={() => setFilter('standalone')}
              >
                Standalone
              </button>
              {projects.map((proj) => (
                <button
                  key={proj.id}
                  type="button"
                  role="tab"
                  aria-selected={effectiveFilter === proj.id}
                  className={effectiveFilter === proj.id ? 'is-active' : ''}
                  onClick={() => setFilter(proj.id)}
                >
                  {proj.name}
                </button>
              ))}
            </div>

            <label className="conversation-dir__search">
              <Search size={14} aria-hidden="true" />
              <input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="Search conversations…"
                aria-label="Search conversations"
              />
            </label>
          </div>

          {filteredConversations.length > 0 ? (
            <div className="conversation-dir__list" role="list" aria-label="Conversation list">
              {filteredConversations.map(({ thread, project: threadProject }) => {
                const projectName = threadProject?.name ?? thread.projectName ?? 'Standalone';
                const isStandalone = !threadProject && !thread.projectId;
                const selected = activeThreadId === thread.id;

                if (actions.editingId === thread.id) {
                  return (
                    <form
                      className="conversation-v16__thread-note-editor conversation-dir__editor"
                      key={thread.id}
                      onSubmit={(event) => { event.preventDefault(); void actions.saveRename(thread.id); }}
                    >
                      <label>
                        <span>Rename conversation</span>
                        <input
                          aria-label="Chat title"
                          autoFocus
                          maxLength={255}
                          value={actions.title}
                          onChange={(event) => actions.setTitle(event.target.value)}
                          onKeyDown={(event) => { if (event.key === 'Escape') actions.cancelRename(); }}
                        />
                      </label>
                      <span className="conversation-v16__thread-note-actions">
                        <button type="submit" disabled={actions.busy} aria-label="Save chat title"><Save size={13} /></button>
                        <button type="button" onClick={actions.cancelRename} aria-label="Cancel rename"><X size={13} /></button>
                      </span>
                    </form>
                  );
                }

                if (editingNoteId === thread.id) {
                  return (
                    <form
                      className="conversation-v16__thread-note-editor conversation-dir__editor"
                      key={thread.id}
                      onSubmit={(event) => { event.preventDefault(); saveNoteEdit(); }}
                    >
                      <label>
                        <span>{thread.title}</span>
                        <input
                          aria-label={`Conversation note for ${thread.title}`}
                          value={noteDraft}
                          maxLength={240}
                          autoFocus
                          onChange={(event) => setNoteDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Escape') {
                              event.preventDefault();
                              cancelNoteEdit();
                            }
                          }}
                          placeholder="Add a note under this chat"
                        />
                      </label>
                      <span className="conversation-v16__thread-note-actions">
                        <button type="submit" title="Save conversation note" aria-label="Save conversation note"><Save size={13} /></button>
                        <button type="button" onClick={cancelNoteEdit} title="Cancel editing note" aria-label="Cancel editing note"><X size={13} /></button>
                      </span>
                    </form>
                  );
                }

                return (
                  <div
                    role="listitem"
                    className={`conversation-dir__row ${selected ? 'is-active' : ''}`}
                    key={thread.id}
                    onContextMenu={(event) => actions.openMenu(event, thread.id)}
                  >
                    <button
                      type="button"
                      className="conversation-dir__row-open"
                      aria-label={`Open ${thread.title} in ${projectName}`}
                      title={`${thread.title} · ${projectName}`}
                      onClick={() => onOpenConversation(thread.id)}
                    >
                      <span className="conversation-dir__row-icon">
                        <MessageSquareText size={16} />
                      </span>
                      <span className="conversation-dir__row-copy">
                        <span className="conversation-dir__row-top">
                          <strong>{thread.title}</strong>
                          <span className={`conversation-dir__badge ${isStandalone ? 'is-standalone' : 'is-project'}`}>
                            {projectName}
                          </span>
                        </span>
                        {thread.summary ? (
                          <small className="conversation-dir__row-snippet">{thread.summary}</small>
                        ) : null}
                      </span>
                      <span className="conversation-dir__row-time">{thread.updated}</span>
                      <ArrowRight className="conversation-dir__row-arrow" size={14} aria-hidden="true" />
                    </button>
                    <div className="conversation-dir__row-actions">
                      <button
                        type="button"
                        onClick={() => actions.beginRename(thread.id)}
                        aria-label={`Rename ${thread.title}`}
                        title="Rename conversation"
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        type="button"
                        onClick={() => beginNoteEdit(thread.id, thread.summary)}
                        aria-label={`Edit note for ${thread.title}`}
                        title="Edit note"
                      >
                        <Save size={13} />
                      </button>
                      <button
                        type="button"
                        className="is-danger"
                        onClick={() => void actions.deleteThread(thread.id)}
                        aria-label={`Delete ${thread.title}`}
                        title="Delete conversation"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="conversation-dir__empty">
              <MessageSquareText size={22} />
              <div>
                <strong>
                  {loading
                    ? 'Loading conversations…'
                    : searchQuery.trim()
                      ? 'No matching conversations'
                      : 'No conversations yet'}
                </strong>
                <p>
                  {searchQuery.trim()
                    ? 'Try a different search term or switch filter tabs.'
                    : 'Start a new conversation to work directly with Kuractus.'}
                </p>
              </div>
              {!searchQuery.trim() ? (
                <button
                  type="button"
                  className="conversation-v16__new"
                  onClick={handleNewFromDirectory}
                  disabled={creatingConversation}
                >
                  <Plus size={14} /> New conversation
                </button>
              ) : null}
            </div>
          )}

          {loadError ? (
            <div className="chat-thread-load-error" role="alert">
              <span>{loadError}</span>
              <button type="button" onClick={onRetry}>Retry</button>
            </div>
          ) : null}
          {actions.feedback}
        </div>
      </section>
    );
  }

  return (
    <section
      className={`conversation-v16 conversation-v16--compact-shell ${activeProject ? 'conversation-v16--project' : 'conversation-v16--standalone'}`}
      aria-label="Conversation view"
    >
      <header className="conversation-v16__topbar">
        <div className="conversation-v16__topbar-left">
          {onBackToList ? (
            <button
              type="button"
              className="conversation-v16__back-btn"
              onClick={onBackToList}
            >
              <ArrowLeft size={14} />
              <span>Conversations</span>
            </button>
          ) : null}
          {activeProject ? (
            onOpenProject ? (
              <button
                type="button"
                className="conversation-v16__project-crumb"
                onClick={() => onOpenProject(activeProject.id)}
                title={`Open ${activeProject.name} overview`}
              >
                <FolderKanban size={13} aria-hidden="true" />
                <span>{activeProject.name}</span>
              </button>
            ) : (
              <span className="conversation-v16__project-crumb is-static">
                <FolderKanban size={13} aria-hidden="true" />
                <span>{activeProject.name}</span>
              </span>
            )
          ) : (
            <span className="conversation-v16__project-crumb is-standalone">Standalone</span>
          )}
        </div>

        <div className="conversation-v16__topbar-right">
          <div className="conversation-v16__views" role="tablist" aria-label="Conversation views">
            {modes.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={mode === item.id}
                className={mode === item.id ? 'is-active' : ''}
                disabled={!activeProjectId}
                onClick={() => onChangeMode(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          {showInspectorToggle ? (
            <button
              className={`conversation-v16__context ${inspectorOpen ? 'is-active' : ''}`}
              type="button"
              title="Toggle inspector"
              aria-pressed={inspectorOpen}
              onClick={onToggleInspector}
            >
              <PanelRightOpen size={14} />
              <span>Context</span>
            </button>
          ) : null}
        </div>
      </header>
      <div className="conversation-v16__body">
        {children}
      </div>
    </section>
  );
}
