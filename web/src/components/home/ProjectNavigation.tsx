import { Files, LayoutDashboard, Plus } from 'lucide-react';
import type { ProjectRecord } from '../../data/workspaceData';

interface ProjectNavigationProps {
  project?: ProjectRecord;
  showProjectHeading?: boolean;
  active: 'overview' | 'files';
  onOverview: () => void;
  onFiles: () => void;
  onNewConversation?: () => void;
}

const items = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'files', label: 'Files', icon: Files },
] as const;

export function ProjectNavigation({
  project,
  showProjectHeading = false,
  active,
  onOverview,
  onFiles,
  onNewConversation,
}: ProjectNavigationProps) {
  const actions: Record<(typeof items)[number]['id'], () => void> = {
    overview: onOverview,
    files: onFiles,
  };

  return (
    <div className={`project-navigation-shell-v16 ${showProjectHeading ? 'project-navigation-shell-v16--project' : 'project-navigation-shell-v16--inline'}`}>
      {showProjectHeading && project ? (
        <header className="project-workspace-heading-v16">
          <div>
            <span className="eyebrow">PROJECT</span>
            <h1>{project.name}</h1>
            <p>{project.subtitle || 'A project space for conversations, files, notes, and working context.'}</p>
          </div>
          {onNewConversation ? (
            <div className="project-workspace-heading-v16__actions">
              <button type="button" className="project-workspace-heading-v16__primary" onClick={onNewConversation}>
                <Plus size={15} /> New conversation
              </button>
            </div>
          ) : null}
        </header>
      ) : null}
      <nav className="project-navigation-v16" aria-label="Project navigation">
        {items.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            className={active === id ? 'is-active' : ''}
            aria-current={active === id ? 'page' : undefined}
            onClick={actions[id]}
          >
            <Icon size={14} /> {label}
          </button>
        ))}
      </nav>
    </div>
  );
}
