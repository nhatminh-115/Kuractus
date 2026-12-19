import {
  Check,
  ChevronDown,
  FolderKanban,
  Home,
  Library,
  LockKeyhole,
  MessageSquare,
  MessageSquareText,
  NotebookPen,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Workflow,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type { ChatThreadRecord, ProjectRecord } from '../../data/workspaceData';
import type { RuntimePhase } from '../global/DesktopRuntimeControl';
import { useConversationActions } from '../chat/ConversationActions';
import { KuractusMark } from './KuractusMark';

export type SidebarDestination = 'home' | 'conversation' | 'projects' | 'notes' | 'library' | 'study' | 'automations' | 'preferences';

const globalNav: { label: string; id: SidebarDestination; icon: typeof Home }[] = [
  { label: 'Home', id: 'home', icon: Home },
  { label: 'Conversation', id: 'conversation', icon: MessageSquareText },
  { label: 'Projects', id: 'projects', icon: FolderKanban },
  { label: 'Notes', id: 'notes', icon: NotebookPen },
  { label: 'Library', id: 'library', icon: Library },
  { label: 'Automations', id: 'automations', icon: Workflow },
  { label: 'Preferences', id: 'preferences', icon: LockKeyhole },
];

interface SidebarProps {
  projects: ProjectRecord[];
  threads?: ChatThreadRecord[];
  activeThreadId?: string | null;
  creatingConversation?: boolean;
  collapsed: boolean;
  runtimePhase: RuntimePhase | null;
  active: SidebarDestination | null;
  activeProjectId: string | null;
  onCollapsedChange: (collapsed: boolean) => void;
  onNavigate: (destination: SidebarDestination) => void;
  onProjectOpen: (projectId: string) => void;
  onNewProject: () => void;
  onSelectConversation?: (threadId: string) => void;
  onNewStandaloneChat?: () => void;
  onNewProjectChat?: (projectId: string) => void;
  onRenameConversation?: (id: string, title: string) => Promise<void>;
  onDeleteConversation?: (id: string) => Promise<void>;
}

function projectMonogram(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return words.length > 1
    ? words.slice(0, 2).map((word) => word[0]).join('').toUpperCase()
    : (words[0] ?? 'P').slice(0, 2).toUpperCase();
}

const noopAsync = async () => {};

export function Sidebar({
  projects,
  threads = [],
  activeThreadId = null,
  creatingConversation = false,
  collapsed,
  runtimePhase,
  active,
  activeProjectId,
  onCollapsedChange,
  onNavigate,
  onProjectOpen,
  onNewProject,
  onSelectConversation,
  onNewStandaloneChat,
  onNewProjectChat,
  onRenameConversation = noopAsync,
  onDeleteConversation = noopAsync,
}: SidebarProps) {
  const [hovered, setHovered] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const visuallyExpanded = !collapsed || hovered;

  const standaloneThreads = useMemo(() => threads.filter((thread) => !thread.projectId), [threads]);
  const threadsByProject = useMemo(() => {
    const grouped = new Map<string, ChatThreadRecord[]>();
    for (const thread of threads) {
      if (!thread.projectId) continue;
      const list = grouped.get(thread.projectId) ?? [];
      list.push(thread);
      grouped.set(thread.projectId, list);
    }
    return grouped;
  }, [threads]);

  const actions = useConversationActions(threads, onRenameConversation, onDeleteConversation);

  const toggleProjectCollapsed = (projectId: string) => {
    setCollapsedProjects((current) => ({ ...current, [projectId]: !current[projectId] }));
  };

  const renderChatRow = (thread: ChatThreadRecord, scopeLabel: string, nested: boolean) => {
    const selected = activeThreadId === thread.id && (thread.projectId ? activeProjectId === thread.projectId : !activeProjectId || active === 'conversation');
    if (actions.editingId === thread.id) {
      return (
        <div
          key={thread.id}
          className={`sidebar-chat-editor ${nested ? 'is-nested' : ''}`}
          onContextMenu={(event) => actions.openMenu(event, thread.id)}
        >
          <input
            className="sidebar-chat-rename"
            aria-label="Chat title"
            autoFocus
            maxLength={255}
            value={actions.title}
            onChange={(event) => actions.setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void actions.saveRename(thread.id);
              }
              if (event.key === 'Escape') actions.cancelRename();
            }}
          />
          <div className="sidebar-chat-rename-actions">
            <button type="button" aria-label="Save chat title" disabled={actions.busy} onClick={() => void actions.saveRename(thread.id)}>
              <Check size={11} />
            </button>
            <button type="button" aria-label="Cancel rename" onClick={() => actions.cancelRename()}>
              <X size={11} />
            </button>
          </div>
        </div>
      );
    }
    return (
      <button
        key={thread.id}
        type="button"
        className={`sidebar-chat-item chat-thread-item ${nested ? 'sidebar-project-child' : ''} ${selected ? 'is-active' : ''}`}
        title={`${thread.title} · ${scopeLabel}`}
        aria-label={`Open ${thread.title} in ${scopeLabel}`}
        aria-current={selected ? 'page' : undefined}
        onClick={() => onSelectConversation?.(thread.id)}
        onContextMenu={(event) => actions.openMenu(event, thread.id)}
      >
        {nested ? <span className="project-tree-line" aria-hidden="true" /> : <MessageSquare size={13} />}
        <strong className="sidebar-chat-title">{thread.title}</strong>
      </button>
    );
  };

  return (
    <aside
      aria-label="Workspace sidebar"
      className={`sidebar sidebar--prototype ${collapsed ? 'sidebar--collapsed' : ''} ${visuallyExpanded ? 'sidebar--peek-open' : ''}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div className="sidebar-brand" role="img" aria-label="Kuractus">
        <div className="sidebar-brand__mark"><KuractusMark /></div>
        {visuallyExpanded ? <strong className="sidebar-brand__name">KURACTUS</strong> : null}
        {!collapsed && runtimePhase ? <span className={`sidebar-runtime-dot sidebar-runtime-dot--${runtimePhase}`} title={`Kuractus runtime: ${runtimePhase}`} aria-label={`Kuractus runtime: ${runtimePhase}`} /> : null}
      </div>

      <div className="sidebar-scroll-region">
        <div className="sidebar-nav-label">YOUR SPACE</div>
        <nav className="sidebar-nav sidebar-nav--global" aria-label="Personal workspace navigation">
          {globalNav.map(({ label, id, icon: Icon }) => {
            const isActive = active === id || (id === 'library' && active === 'study');
            return (
              <button
                key={id}
                className={`sidebar-nav__item ${isActive ? 'is-active' : ''}`}
                type="button"
                title={label}
                aria-label={label}
                aria-current={isActive ? 'page' : undefined}
                onClick={() => onNavigate(id)}
              >
                <Icon size={17} strokeWidth={1.8} />
                {visuallyExpanded ? <span>{label}</span> : null}
                {id === 'projects' && visuallyExpanded ? <span className="sidebar-nav__count">{String(projects.length).padStart(2, '0')}</span> : null}
              </button>
            );
          })}
        </nav>

        {(standaloneThreads.length > 0 || onNewStandaloneChat) && visuallyExpanded ? (
          <>
            <div className="sidebar-section-head sidebar-section-head--chats">
              <span>CHATS</span>
              {onNewStandaloneChat ? (
                <button
                  className="sidebar-projects-add"
                  type="button"
                  onClick={onNewStandaloneChat}
                  disabled={creatingConversation}
                  title="New conversation"
                  aria-label="New conversation"
                >
                  <Plus size={14} />
                </button>
              ) : null}
            </div>
            {standaloneThreads.length > 0 ? (
              <nav className="sidebar-chat-list" aria-label="Standalone conversations">
                {standaloneThreads.map((thread) => renderChatRow(thread, 'Standalone', false))}
              </nav>
            ) : null}
          </>
        ) : null}

        <div className="sidebar-section-head sidebar-section-head--projects">
          {visuallyExpanded ? <span>PINNED PROJECTS</span> : <span className="sidebar-section-dot" />}
          {visuallyExpanded ? <button className="sidebar-projects-add" type="button" onClick={onNewProject} title="New project" aria-label="New project"><Plus size={15} /></button> : null}
        </div>

        <nav className="sidebar-project-list" aria-label="Projects">
          {projects.map((project) => {
            const projectChats = threadsByProject.get(project.id) ?? [];
            const isProjectActive = activeProjectId === project.id;
            const projectExpanded = !collapsedProjects[project.id];
            return (
              <div key={project.id} className={`sidebar-project-group ${isProjectActive ? 'is-active' : ''}`}>
                <div className="sidebar-project-head">
                  <button
                    type="button"
                    className={`sidebar-project-row ${isProjectActive ? 'is-active' : ''}`}
                    onClick={() => onProjectOpen(project.id)}
                    title={project.name}
                    aria-label={project.name}
                    aria-current={isProjectActive ? 'page' : undefined}
                  >
                    <span className={`sidebar-project-mark sidebar-project-mark--${project.accent}`}>{projectMonogram(project.name)}</span>
                    {visuallyExpanded ? <span className="sidebar-project-name">{project.name}</span> : null}
                    <span className={`sidebar-project-status sidebar-project-status--${project.status}`} aria-hidden="true" />
                  </button>
                  {visuallyExpanded && onNewProjectChat ? (
                    <button
                      type="button"
                      className="sidebar-project-action sidebar-project-action--add"
                      onClick={() => onNewProjectChat(project.id)}
                      disabled={creatingConversation}
                      title={isProjectActive ? 'New chat' : `New chat in ${project.name}`}
                      aria-label={`New chat in ${project.name}`}
                    >
                      <Plus size={13} />
                    </button>
                  ) : null}
                  {visuallyExpanded && projectChats.length > 0 ? (
                    <button
                      type="button"
                      className="sidebar-project-action sidebar-project-action--toggle"
                      onClick={() => toggleProjectCollapsed(project.id)}
                      title={projectExpanded ? `Collapse ${project.name} chats` : `Expand ${project.name} chats`}
                      aria-label={projectExpanded ? `Collapse ${project.name} chats` : `Expand ${project.name} chats`}
                      aria-expanded={projectExpanded}
                    >
                      <ChevronDown size={13} className={`project-tree-chevron ${projectExpanded ? '' : 'is-collapsed'}`} />
                    </button>
                  ) : null}
                </div>
                {visuallyExpanded && projectExpanded && projectChats.length > 0 ? (
                  <div className="sidebar-project-chats" role="group" aria-label={`${project.name} chats`}>
                    {projectChats.map((thread) => renderChatRow(thread, project.name, true))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </nav>

        <div className="sidebar-spacer" />
      </div>

      {actions.feedback}

      <div className="sidebar-footer sidebar-footer--prototype">
        <button
          className="sidebar-collapse"
          type="button"
          onClick={() => onCollapsedChange(!collapsed)}
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-expanded={!collapsed}
        >
          {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          {visuallyExpanded ? <span>{collapsed ? 'Expand sidebar' : 'Collapse sidebar'}</span> : null}
        </button>
      </div>
    </aside>
  );
}
