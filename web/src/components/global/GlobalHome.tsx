import { ArrowRight, FileText, FolderKanban, MessageSquareText, Paperclip, Workflow, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import type { ChatThreadRecord, ProjectRecord } from '../../data/workspaceData';
import type { ExecutionConstraints, ModelCatalog, ReasoningSelection } from '../../types';
import { friendlyModelName } from '../../lib/modelName';
import { CustomSelect, type CustomSelectOption } from '../ui/CustomSelect';

import { ExecutionLimits } from '../chat/ExecutionLimits';

interface HomeContextFile {
  id: string;
  name: string;
}

export interface HomeConversation {
  thread: ChatThreadRecord;
  project: ProjectRecord;
}

const EMPTY_MODEL_CATALOG: ModelCatalog = { providers: [] };

interface GlobalHomeProps {
  projects: ProjectRecord[];
  conversations: HomeConversation[];
  defaultProjectId: string | null;
  modelCatalog?: ModelCatalog;
  noteCount?: number;
  automationCount?: number;
  onStartConversation: (projectId: string, prompt: string, constraints?: ExecutionConstraints, contextFileContentIds?: string[], modelOverride?: string | null, reasoningOverride?: ReasoningSelection | null) => void;
  onImportContextFiles: (files: File[], projectId: string) => Promise<HomeContextFile[]>;
  onOpenConversation: (projectId: string, threadId: string) => void;
  onOpenProjectConversations?: (projectId: string) => void;
  onOpenConversations: () => void;
  onOpenProjects: () => void;
  onConnectProvider?: () => void;
}

function conversationActivity(thread: ChatThreadRecord) {
  const lastMessage = [...thread.messages].reverse().find((message) => message.role === 'assistant' || message.role === 'user');
  const text = lastMessage?.content.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 84) + (text.length > 84 ? '…' : '') : thread.title;
}

export function GlobalHome({
  projects,
  conversations,
  defaultProjectId,
  modelCatalog = EMPTY_MODEL_CATALOG,
  noteCount = 0,
  automationCount = 0,
  onStartConversation,
  onImportContextFiles,
  onOpenConversation,
  onOpenProjectConversations,
  onOpenConversations,
  onOpenProjects,
  onConnectProvider,
}: GlobalHomeProps) {
  const [projectId, setProjectId] = useState(defaultProjectId ?? projects[0]?.id ?? '');
  const [prompt, setPrompt] = useState('');
  const [constraints, setConstraints] = useState<ExecutionConstraints>({});
  const [model, setModel] = useState('');
  const [reasoning, setReasoning] = useState<ReasoningSelection>('auto');
  const [contextFiles, setContextFiles] = useState<HomeContextFile[]>([]);
  const [contextError, setContextError] = useState('');
  const [importingContext, setImportingContext] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const openProjectConversations = (targetProjectId: string) => {
    if (onOpenProjectConversations) onOpenProjectConversations(targetProjectId);
    else onOpenConversations();
  };

  useEffect(() => {
    if (projects.some((project) => project.id === projectId)) return;
    setProjectId(defaultProjectId && projects.some((project) => project.id === defaultProjectId)
      ? defaultProjectId
      : projects[0]?.id ?? '');
  }, [defaultProjectId, projectId, projects]);

  const modelOptions = useMemo<CustomSelectOption[]>(() => [
    { value: '', label: 'Automatic', description: 'Let Kuractus choose a model for this conversation' },
    ...modelCatalog.providers.flatMap((provider) => provider.available
      ? provider.models.map((item) => ({
        value: `${provider.id}:${item.id}`,
        label: `${provider.label} · ${friendlyModelName(item.label || item.id)}`,
        description: item.context_window ? `${item.context_window.toLocaleString()} token context` : provider.privacy_status,
      }))
      : []),
  ], [modelCatalog]);
  const selectedModelInfo = useMemo(() => {
    const [providerId, ...modelParts] = model.split(':');
    const modelId = modelParts.join(':');
    return modelCatalog.providers.find((provider) => provider.id === providerId)?.models.find((item) => item.id === modelId);
  }, [model, modelCatalog]);
  const reasoningCeiling = selectedModelInfo?.reasoning_support;
  const reasoningUnavailable = !selectedModelInfo || reasoningCeiling === 'fixed_by_model' || reasoningCeiling === 'unsupported' || reasoningCeiling === 'unknown';
  const efforts = ['low', 'medium', 'high', 'max'] as const;
  const supportedEfforts = reasoningCeiling && efforts.includes(reasoningCeiling as typeof efforts[number])
    ? efforts.slice(0, efforts.indexOf(reasoningCeiling as typeof efforts[number]) + 1)
    : [];
  const reasoningOptions: CustomSelectOption[] = [
    { value: 'auto', label: 'Automatic', description: model ? 'Use the selected model default' : 'Use the routing default' },
    ...supportedEfforts.map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1), description: `${value[0].toUpperCase()}${value.slice(1)} reasoning effort` })),
  ];

  const conversationsByProject = useMemo(() => projects.map((project) => ({
    project,
    count: conversations.filter((item) => item.project.id === project.id).length,
  })), [conversations, projects]);
  const recentConversations = useMemo(() => [...conversations].sort((a, b) => {
    const aTimestamp = Date.parse(a.thread.updatedAt ?? '') || Math.max(0, ...a.thread.messages.map((message) => Date.parse(message.created_at ?? '') || 0));
    const bTimestamp = Date.parse(b.thread.updatedAt ?? '') || Math.max(0, ...b.thread.messages.map((message) => Date.parse(message.created_at ?? '') || 0));
    return bTimestamp - aTimestamp;
  }).slice(0, 4), [conversations]);
  const latestActivity = recentConversations;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = prompt.trim();
    if (!projectId || !text) return;
    if (constraints.no_files && contextFiles.length) {
      setContextError('Remove the selected files to send this request with file access blocked.');
      return;
    }
    onStartConversation(projectId, text, Object.keys(constraints).length ? constraints : undefined, contextFiles.map((file) => file.id), model || null, reasoning === 'auto' ? null : reasoning);
    setPrompt('');
    setContextFiles([]);
    setContextError('');
  };

  const addContextFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    setContextError('');
    const availableSlots = Math.max(0, 5 - contextFiles.length);
    const files = selected.slice(0, availableSlots);
    if (files.length < selected.length) setContextError('Choose up to five files for one conversation.');
    if (!projectId || !files.length) return;

    setImportingContext(true);
    try {
      const imported = await onImportContextFiles(files, projectId);
      setContextFiles((current) => [...current, ...imported.filter((file) => !current.some((item) => item.id === file.id))].slice(0, 5));
    } catch (error) {
      setContextError(error instanceof Error ? error.message : 'Could not add those files to the Library.');
    } finally {
      setImportingContext(false);
    }
  };

  return (
    <section className="global-home-dashboard" aria-labelledby="home-v16-title">
      <div className="global-home-dashboard__main">
        <section className="home-overview-card" aria-labelledby="home-v16-title">
          <header className="home-overview-card__heading">
            <div><span className="eyebrow">YOUR SPACE · AT A GLANCE</span><h1 id="home-v16-title">Workspace overview</h1><p>A quiet view of the work, ideas and conversations taking shape.</p></div>
            <span className="home-snapshot"><i /> WORKSPACE SNAPSHOT</span>
          </header>
          <div className="home-stat-grid">
            <div className="home-stat-card home-stat-card--warm"><FolderKanban size={15} /><span>Workspace</span><strong>{String(projects.length).padStart(2, '0')}</strong><small>Projects</small></div>
            <div className="home-stat-card home-stat-card--green"><MessageSquareText size={15} /><span>Across projects</span><strong>{String(conversations.length).padStart(2, '0')}</strong><small>Conversations</small></div>
            <div className="home-stat-card home-stat-card--blue"><FileText size={15} /><span>Knowledge</span><strong>{String(noteCount).padStart(2, '0')}</strong><small>Notes</small></div>
            <div className="home-stat-card home-stat-card--purple"><Workflow size={15} /><span>Background work</span><strong>{String(automationCount).padStart(2, '0')}</strong><small>Automations</small></div>
          </div>
          <div className="home-overview-columns">
            <section className="home-overview-section" aria-labelledby="home-project-conversations">
              <header><h2 id="home-project-conversations"><i /> Conversations by project</h2><span>{conversations.length} total</span></header>
              {conversationsByProject.length ? <div className="home-project-bars">{conversationsByProject.map(({ project, count }) => (
                <button type="button" key={project.id} onClick={() => openProjectConversations(project.id)} aria-label={`Open conversations for ${project.name}: ${count} conversations`}>
                  <span><strong>{project.name}</strong><small>{String(count).padStart(2, '0')}</small></span><i><b style={{ width: `${conversations.length ? Math.max(count / Math.max(...conversationsByProject.map((item) => item.count), 1) * 100, count ? 8 : 0) : 0}%` }} /></i>
                </button>
              ))}</div> : <p className="home-empty-copy">Projects and conversations will appear here as you use Kuractus.</p>}
            </section>
            <section className="home-overview-section" aria-labelledby="home-projects-motion">
              <header><h2 id="home-projects-motion"><i /> Projects in motion</h2><span>{String(projects.length).padStart(2, '0')} total</span></header>
              {projects.length ? <div className="home-project-motion">{projects.slice(0, 5).map((project) => (
                <button type="button" key={project.id} onClick={() => openProjectConversations(project.id)}><span className={`home-project-mark home-project-mark--${project.accent}`}>{project.name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase()}</span><strong>{project.name}</strong><small className={`home-project-state home-project-state--${project.status}`}><i />{project.status === 'active' ? 'Active' : project.status === 'warning' ? 'Attention' : 'Quiet'}</small></button>
              ))}</div> : <p className="home-empty-copy">Create a project to give your work a dedicated space.</p>}
            </section>
          </div>
          <div className="home-overview-columns home-overview-columns--recent">
            <section className="home-overview-section home-recent-section" aria-labelledby="home-recent-activity">
              <header><h2 id="home-recent-activity"><FileText size={13} /> Recent activity</h2><span>Latest updates</span></header>
              {latestActivity.length ? <div className="home-recent-list">{latestActivity.map(({ thread, project }) => <button type="button" key={`activity-${thread.id}`} onClick={() => onOpenConversation(project.id, thread.id)}><span className="home-recent-icon"><FileText size={12} /></span><span><strong>{conversationActivity(thread)}</strong><small>{project.name} · {thread.title}</small></span><time>{thread.updated}</time></button>)}</div> : <p className="home-empty-copy">Recent project activity will appear here.</p>}
            </section>
            <section className="home-overview-section home-recent-section" aria-labelledby="home-recent-conversations">
              <header><h2 id="home-recent-conversations"><MessageSquareText size={13} /> Recent conversations</h2><button type="button" onClick={onOpenConversations}>Pick up again</button></header>
              {recentConversations.length ? <div className="home-recent-list">{recentConversations.map(({ thread, project }) => <button type="button" key={`recent-${thread.id}`} onClick={() => onOpenConversation(project.id, thread.id)}><span className="home-recent-icon"><MessageSquareText size={12} /></span><span><strong>{thread.title}</strong><small>{project.name}</small></span><time>{thread.updated}</time></button>)}</div> : <p className="home-empty-copy">Start a conversation to see it here.</p>}
            </section>
          </div>
        </section>
      </div>

      <aside className="global-home-dashboard__side">
        <section className="home-welcome-card"><span className="eyebrow">A QUIET PLACE TO LAND</span><h2>A little room<br />to think.</h2><p>Everything you are working on, gathered in one calm place. Pick up a thread or make space for something new.</p><button type="button" onClick={onOpenProjects}> <ArrowRight size={14} /> Browse your projects</button></section>
        <form className="home-composer-v16" onSubmit={submit}>
          <div className="home-composer-v16__heading"><span className="home-composer-v16__icon"><MessageSquareText size={15} /></span><div><h2>Start a conversation</h2><p>Ask something, explore an idea, or continue a project.</p></div></div>
          <label className="home-composer-v16__prompt"><span className="sr-only">Start a conversation</span><textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} placeholder="What would you like to work through?" rows={5} disabled={!projects.length} /></label>
          <input ref={fileInputRef} className="sr-only" type="file" multiple disabled={constraints.no_files || !projectId || importingContext || contextFiles.length >= 5} onChange={addContextFiles} />
          <div className="home-composer-v16__attachment-row">
            <button type="button" aria-label="Attach context files" title="Attach context files" disabled={constraints.no_files || !projectId || importingContext || contextFiles.length >= 5} onClick={() => fileInputRef.current?.click()}><Paperclip size={14} /></button>
            {contextFiles.length ? <div className="home-composer-v16__context-list" aria-label="Selected context files">{contextFiles.map((file) => <span className="home-composer-v16__context-file" key={file.id}>{file.name}<button type="button" aria-label={`Remove ${file.name} from context`} onClick={() => setContextFiles((current) => current.filter((item) => item.id !== file.id))}><X size={12} /></button></span>)}</div> : null}
          </div>
          {contextError ? <p className="home-composer-v16__error" role="status">{contextError}</p> : null}
          <div className="home-composer-v16__controls-row">
            <CustomSelect ariaLabel="Project for new conversation" value={projectId} options={projects.map((project) => ({ value: project.id, label: project.name }))} onChange={(value) => { setProjectId(value); setContextFiles([]); setContextError(''); }} disabled={!projects.length} label="Project" className="home-composer-v16__select" />
            <ExecutionLimits value={constraints} onChange={setConstraints} />
            {!modelCatalog.providers.some((provider) => provider.available && provider.models.length > 0) && onConnectProvider ? <button className="home-composer-v16__provider" type="button" onClick={onConnectProvider}>Connect a model provider</button> : null}
            <div className="home-composer-v16__model-row">
              <CustomSelect ariaLabel="Conversation model" value={model} options={modelOptions} onChange={(value) => { setModel(value); setReasoning('auto'); }} label="Model" className="home-composer-v16__select" />
              <CustomSelect ariaLabel="Conversation reasoning" value={reasoning} options={reasoningOptions} onChange={(value) => setReasoning(value as ReasoningSelection)} label="Reasoning" title={reasoningUnavailable ? 'Choose a model with reasoning controls to set an effort.' : 'Choose reasoning effort'} className="home-composer-v16__select" />
            </div>
            <button className="home-composer-v16__submit" type="submit" disabled={!projectId || !prompt.trim()}>Start <ArrowRight size={15} /></button>
          </div>
        </form>
      </aside>
    </section>
  );
}
