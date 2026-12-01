import {
  ArrowLeft,
  ArrowRight,
  Eye,
  EyeOff,
  MessageSquarePlus,
  MessageSquareText,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Save,
  X,
} from 'lucide-react';
import { useState } from 'react';
import type { ReactNode } from 'react';
import type { ChatThreadRecord, ProjectRecord } from '../../data/workspaceData';
import type { WorkspaceMode } from '../../types';
import { useConversationActions } from '../chat/ConversationActions';

interface ConversationViewProps {
  projects: ProjectRecord[];
  conversations: { thread: ChatThreadRecord; project: ProjectRecord | null }[];
  projectId: string | null;
  activeProjectId: string | null;
  activeThreadId: string | null;
  mode: WorkspaceMode;
  onSelectProject: (projectId: string | null) => void;
  onChangeMode: (mode: WorkspaceMode) => void;
  onOpenConversation: (threadId: string) => void;
  onNewConversation: () => void;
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
  onSelectProject,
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
  const [controlsExpanded, setControlsExpanded] = useState(false);
  const [listCollapsed, setListCollapsed] = useState(() => {
    try { return window.localStorage.getItem('kuractus-conversation-list-collapsed-v1') === 'true'; } catch { return false; }
  });
  const [notesVisible, setNotesVisible] = useState(true);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const project = projectId ? projects.find((item) => item.id === projectId) ?? null : null;
  const availableConversations = project
    ? conversations.filter((item) => item.project?.id === project.id)
    : conversations;
  const actions = useConversationActions(availableConversations.map(({ thread }) => thread), onRenameConversation, onDeleteConversation);

  const toggleListCollapsed = () => {
    setListCollapsed((current) => {
      const next = !current;
      try { window.localStorage.setItem('kuractus-conversation-list-collapsed-v1', String(next)); } catch { /* keep the current view for this session */ }
      return next;
    });
  };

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

  return (
    <section className={`conversation-v16 ${project ? 'conversation-v16--project' : 'conversation-v16--all'}`} aria-label="Conversations">
      <header className="conversation-v16__header">
        {onBackToList ? <button type="button" className="conversation-v16__back secondary-button" onClick={onBackToList}><ArrowLeft size={15} /> Conversations</button> : null}
        <div className="conversation-v16__controls" id="conversation-inline-controls" hidden={!controlsExpanded}>
          <label className="conversation-v16__scope">
            <span>Project scope</span>
            <select aria-label="Conversation project scope" value={project?.id ?? ''} onChange={(event) => onSelectProject(event.target.value || null)} disabled={!projects.length}>
              {projects.length ? <><option value="">All projects</option>{projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</> : <option value="">No projects yet</option>}
            </select>
          </label>
          <div className="conversation-v16__views" role="tablist" aria-label="Conversation views">
            {modes.map((item) => (
              <button key={item.id} type="button" role="tab" aria-selected={mode === item.id} className={mode === item.id ? 'is-active' : ''} disabled={!activeProjectId} onClick={() => onChangeMode(item.id)}>{item.label}</button>
            ))}
          </div>
          {showInspectorToggle ? <button className={`conversation-v16__context ${inspectorOpen ? 'is-active' : ''}`} type="button" title="Toggle inspector" aria-pressed={inspectorOpen} onClick={onToggleInspector}><PanelRightOpen size={14} /> Context</button> : null}
        </div>
        <button className={`conversation-v16__controls-toggle ${controlsExpanded ? 'is-open' : ''}`} type="button" aria-label={controlsExpanded ? 'Collapse conversation options' : 'Expand conversation options'} title="Conversation options" aria-expanded={controlsExpanded} aria-controls="conversation-inline-controls" onClick={() => setControlsExpanded((value) => !value)}>
          {controlsExpanded ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
        </button>
      </header>
      {project ? children : (
          <div className={`conversation-v16__all-projects ${listCollapsed ? 'is-collapsed' : ''}`}>
            <div className="conversation-v16__all-heading">
              <h2 className="conversation-v16__all-heading-copy">Conversations</h2>
              <div className="conversation-v16__all-heading-actions">
                <button className="conversation-v16__new" type="button" onClick={onNewConversation} disabled={creatingConversation} aria-label="New conversation" title="New conversation">
                  <MessageSquarePlus size={15} /><span>New conversation</span>
                </button>
                <button className="conversation-v16__list-collapse" type="button" onClick={toggleListCollapsed} aria-label={listCollapsed ? 'Expand conversation list' : 'Collapse conversation list'} aria-expanded={!listCollapsed} title={listCollapsed ? 'Expand conversation list' : 'Collapse conversation list'}>
                  {listCollapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
                </button>
                <button className="conversation-v16__notes-toggle" type="button" onClick={() => setNotesVisible((value) => !value)} aria-label={notesVisible ? 'Hide conversation notes' : 'Show conversation notes'} aria-pressed={notesVisible} title={notesVisible ? 'Hide conversation notes' : 'Show conversation notes'}>
                  {notesVisible ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </div>
            {availableConversations.length ? (
              <div className="conversation-v16__all-list">
                {availableConversations.map(({ thread, project: threadProject }) => {
                  const projectName = threadProject?.name ?? thread.projectName ?? 'Standalone';
                  const selected = activeProjectId === thread.projectId && activeThreadId === thread.id;
                  if (actions.editingId === thread.id) return (
                    <form className="conversation-v16__thread-note-editor" key={thread.id} onSubmit={(event) => { event.preventDefault(); void actions.saveRename(thread.id); }}>
                      <label><span>Rename conversation</span><input aria-label="Chat title" autoFocus maxLength={255} value={actions.title} onChange={(event) => actions.setTitle(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape') actions.cancelRename(); }} /></label>
                      <span className="conversation-v16__thread-note-actions">
                        <button type="submit" disabled={actions.busy} aria-label="Save chat title"><Save size={13} /></button>
                        <button type="button" onClick={actions.cancelRename} aria-label="Cancel rename"><X size={13} /></button>
                      </span>
                    </form>
                  );
                  return editingNoteId === thread.id ? (
                    <form className="conversation-v16__thread-note-editor" key={thread.id} onSubmit={(event) => { event.preventDefault(); saveNoteEdit(); }}>
                      <label>
                        <span>{thread.title}</span>
                        <input aria-label={`Conversation note for ${thread.title}`} value={noteDraft} maxLength={240} autoFocus onChange={(event) => setNoteDraft(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); cancelNoteEdit(); } }} placeholder="Add a note under this chat" />
                      </label>
                      <span className="conversation-v16__thread-note-actions">
                        <button type="submit" title="Save conversation note" aria-label="Save conversation note"><Save size={13} /></button>
                        <button type="button" onClick={cancelNoteEdit} title="Cancel editing note" aria-label="Cancel editing note"><X size={13} /></button>
                      </span>
                    </form>
                  ) : (
                    <div className={`conversation-v16__thread ${selected ? 'is-active' : ''}`} key={thread.id} onContextMenu={(event) => actions.openMenu(event, thread.id)}>
                      <button type="button" className="conversation-v16__thread-open" aria-current={selected ? 'page' : undefined} aria-label={`Open ${thread.title} in ${projectName}`} title={`${thread.title} · ${projectName}`} onClick={() => onOpenConversation(thread.id)}>
                        <span className="conversation-v16__thread-icon"><MessageSquareText size={16} /></span>
                        <span className="conversation-v16__thread-copy"><strong>{thread.title}</strong>{notesVisible ? <small><span>{projectName}</span>{thread.summary ? <span className="conversation-v16__thread-note">{thread.summary}</span> : null}</small> : null}</span>
                        <span className="conversation-v16__thread-time">{thread.updated}</span><ArrowRight size={14} />
                      </button>
                      <button className="conversation-v16__thread-edit" type="button" onClick={() => beginNoteEdit(thread.id, thread.summary)} aria-label={`Edit note for ${thread.title}`} title="Edit note"><Pencil size={13} /></button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="conversation-v16__all-empty">
                <MessageSquareText size={19} />
                <div><strong>{loading ? 'Loading conversations…' : 'No conversations yet'}</strong><p>Use New conversation to start here.</p></div>
              </div>
            )}
            {loadError ? <div className="chat-thread-load-error" role="alert"><span>{loadError}</span><button type="button" onClick={onRetry}>Retry</button></div> : null}
            {actions.feedback}
          </div>
      )}
    </section>
  );
}
