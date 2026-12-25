import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Brain, FileText, Pencil, Plus, Trash2, X } from 'lucide-react';
import { ApiError, api } from '../../services/api';
import type { ProjectMemoryRecord, ProjectMemoryType } from '../../types';

interface ProjectMemoryManagerProps {
  projectName: string;
  onMemoriesUpdated?: (memories: ProjectMemoryRecord[]) => void;
}

type FilterTab = 'all' | ProjectMemoryType;

interface MemoryFormState {
  mode: 'create' | 'edit';
  targetName?: string;
  name: string;
  memory_type: ProjectMemoryType;
  description: string;
  content: string;
}

const MAX_DESCRIPTION_CHARS = 140;
const MAX_CONTENT_CHARS = 2_000;

const TYPE_LABELS: Record<ProjectMemoryType, string> = {
  architecture: 'Architecture',
  decision: 'Decision',
  convention: 'Convention',
  status: 'Status',
};

const TYPE_PLACEHOLDERS: Record<ProjectMemoryType, string> = {
  architecture: 'Summarize stack, module boundaries, data flow, and runtime topology.',
  decision: '**Decision:** What was chosen.\n**Rationale:** Why over alternatives.\n**Impact:** Affected modules or constraints.',
  convention: 'List build/test commands, coding conventions, and repo-specific gotchas.',
  status: 'Record active milestones, known bugs, blockers, and immediate next steps.',
};

const DEFAULT_FORM: MemoryFormState = {
  mode: 'create',
  name: '',
  memory_type: 'architecture',
  description: '',
  content: '',
};

function extractErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message || fallback;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function ProjectMemoryManager({ projectName, onMemoriesUpdated }: ProjectMemoryManagerProps) {
  const [memories, setMemories] = useState<ProjectMemoryRecord[]>([]);
  const [indexMarkdown, setIndexMarkdown] = useState('');
  const [maxFiles, setMaxFiles] = useState(50);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filterTab, setFilterTab] = useState<FilterTab>('all');
  const [showIndex, setShowIndex] = useState(false);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [confirmDeleteName, setConfirmDeleteName] = useState<string | null>(null);
  const [form, setForm] = useState<MemoryFormState | null>(null);
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const requestSeqRef = useRef(0);
  const onMemoriesUpdatedRef = useRef(onMemoriesUpdated);
  onMemoriesUpdatedRef.current = onMemoriesUpdated;

  const loadMemories = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const response = await api.fetchProjectMemories(projectName);
      if (seq !== requestSeqRef.current) return;
      setMemories(Array.isArray(response?.memories) ? response.memories : []);
      setIndexMarkdown(typeof response?.index_markdown === 'string' ? response.index_markdown : '');
      setMaxFiles(typeof response?.max_files === 'number' && response.max_files > 0 ? response.max_files : 50);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setError(extractErrorMessage(err, `Could not load memory for '${projectName}'.`));
    } finally {
      if (seq === requestSeqRef.current) setLoading(false);
    }
  }, [projectName]);

  useEffect(() => {
    setForm(null);
    setFormError('');
    setConfirmDeleteName(null);
    setShowIndex(false);
    setFilterTab('all');
    setMemories([]);
    setIndexMarkdown('');
    void loadMemories();
  }, [projectName, loadMemories]);

  useEffect(() => {
    if (!loading) {
      onMemoriesUpdatedRef.current?.(memories);
    }
  }, [memories, loading]);

  const openCreateForm = () => {
    setFormError('');
    setConfirmDeleteName(null);
    setForm({
      ...DEFAULT_FORM,
      memory_type: filterTab === 'all' ? 'architecture' : filterTab,
    });
  };

  const openEditForm = (record: ProjectMemoryRecord) => {
    setFormError('');
    setConfirmDeleteName(null);
    setForm({
      mode: 'edit',
      targetName: record.name,
      name: record.name,
      memory_type: record.memory_type,
      description: record.description,
      content: record.content,
    });
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!form) return;
    setFormError('');

    const slug = form.name.trim();
    const description = form.description.trim();
    const content = form.content.trim();
    if (!slug) {
      setFormError('Memory name (slug) is required.');
      return;
    }
    if (!description) {
      setFormError('Description is required.');
      return;
    }
    if (!content) {
      setFormError('Content is required.');
      return;
    }

    setSaving(true);
    try {
      if (form.mode === 'edit' && form.targetName) {
        await api.updateProjectMemory(projectName, form.targetName, {
          memory_type: form.memory_type,
          description,
          content,
        });
      } else {
        await api.upsertProjectMemory(projectName, {
          name: slug,
          memory_type: form.memory_type,
          description,
          content,
        });
      }
      setForm(null);
      await loadMemories();
    } catch (err) {
      setFormError(extractErrorMessage(err, 'Could not save project memory.'));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (record: ProjectMemoryRecord) => {
    setBusyName(record.name);
    setError('');
    try {
      await api.deleteProjectMemory(projectName, record.name);
      setConfirmDeleteName(null);
      await loadMemories();
    } catch (err) {
      setError(extractErrorMessage(err, `Could not delete '${record.name}'.`));
    } finally {
      setBusyName(null);
    }
  };

  const visibleMemories = filterTab === 'all'
    ? memories
    : memories.filter((item) => item.memory_type === filterTab);

  const countByType = {
    all: memories.length,
    architecture: memories.filter((m) => m.memory_type === 'architecture').length,
    decision: memories.filter((m) => m.memory_type === 'decision').length,
    convention: memories.filter((m) => m.memory_type === 'convention').length,
    status: memories.filter((m) => m.memory_type === 'status').length,
  };

  return (
    <section className="preferences-v16 skills-v16 memory-v16 project-memory-v16" aria-labelledby="project-memory-v16-title">
      <div className="skills-v16__topbar">
        <div className="project-memory-v16__meta">
          <span className="eyebrow">PROJECT MEMORY</span>
          <h2 id="project-memory-v16-title">Project Memory</h2>
          <p>
            Isolated file-backed memory for <strong>{projectName}</strong> ({memories.length}/{maxFiles} topics).
            Stored as Markdown with an auto-rebuilt <code>PROJECT_MEMORY.md</code> index snapshotted at run start.
          </p>
        </div>
        <div className="skills-v16__header-actions">
          <button
            type="button"
            className={`soft-pill ${showIndex ? 'is-active' : ''}`}
            onClick={() => setShowIndex((prev) => !prev)}
          >
            <FileText size={14} /> {showIndex ? 'Hide PROJECT_MEMORY.md' : 'View PROJECT_MEMORY.md'}
          </button>
          {!form ? (
            <button type="button" className="soft-pill is-active" onClick={openCreateForm}>
              <Plus size={14} /> New memory
            </button>
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="skills-v16__error" role="alert">
          <span>{error}</span>
          <button type="button" className="soft-pill" onClick={() => void loadMemories()}>Retry</button>
        </div>
      ) : null}

      {showIndex ? (
        <div className="skills-v16__form memory-v16__index-panel" aria-label="PROJECT_MEMORY.md index">
          <div className="hooks-v16__panel-head">
            <strong>PROJECT_MEMORY.md (read-only auto-rebuilt index)</strong>
            <button type="button" className="soft-pill" onClick={() => setShowIndex(false)}>
              <X size={14} /> Close
            </button>
          </div>
          <pre className="skills-v16__viewer-pre">
            {indexMarkdown || `# Project Memory Index: ${projectName}\n\n_No project memories saved yet._`}
          </pre>
        </div>
      ) : null}

      {form ? (
        <form
          className="skills-v16__form"
          onSubmit={handleSubmit}
          aria-label={form.mode === 'edit' ? `Edit project memory ${form.targetName}` : 'Create project memory'}
        >
          <div className="hooks-v16__panel-head">
            <strong>{form.mode === 'edit' ? `Edit memory: ${form.targetName}` : 'New project memory topic'}</strong>
            <button type="button" className="soft-pill" onClick={() => setForm(null)}>
              <X size={14} /> Cancel
            </button>
          </div>

          <div className="hooks-v16__grid-2">
            <div className="skills-v16__field">
              <label htmlFor="project-memory-name">Name (slug)</label>
              <input
                id="project-memory-name"
                type="text"
                className="skills-v16__mono"
                value={form.name}
                disabled={form.mode === 'edit'}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="architecture_stack"
                required
              />
              <small>Lowercase letters, digits, <code>_</code> or <code>-</code> (1–64 chars).</small>
            </div>

            <div className="skills-v16__field">
              <label htmlFor="project-memory-type">Type</label>
              <select
                id="project-memory-type"
                className="hooks-v16__select"
                value={form.memory_type}
                onChange={(e) => setForm({ ...form, memory_type: e.target.value as ProjectMemoryType })}
              >
                <option value="architecture">Architecture (architecture)</option>
                <option value="decision">Decision (decision)</option>
                <option value="convention">Convention (convention)</option>
                <option value="status">Status (status)</option>
              </select>
            </div>
          </div>

          <div className="skills-v16__field">
            <div className="memory-v16__label-row">
              <label htmlFor="project-memory-description">Description</label>
              <small className={form.description.length > MAX_DESCRIPTION_CHARS ? 'is-over' : ''}>
                {form.description.length}/{MAX_DESCRIPTION_CHARS}
              </small>
            </div>
            <input
              id="project-memory-description"
              type="text"
              maxLength={MAX_DESCRIPTION_CHARS}
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="Concise 1-line summary shown in PROJECT_MEMORY.md"
              required
            />
          </div>

          <div className="skills-v16__field">
            <div className="memory-v16__label-row">
              <label htmlFor="project-memory-content">Content (Markdown)</label>
              <small className={form.content.length > MAX_CONTENT_CHARS ? 'is-over' : ''}>
                {form.content.length}/{MAX_CONTENT_CHARS}
              </small>
            </div>
            <textarea
              id="project-memory-content"
              rows={7}
              maxLength={MAX_CONTENT_CHARS}
              className="skills-v16__mono"
              value={form.content}
              onChange={(e) => setForm({ ...form, content: e.target.value })}
              placeholder={TYPE_PLACEHOLDERS[form.memory_type]}
              required
            />
          </div>

          {formError ? <div className="skills-v16__error" role="alert">{formError}</div> : null}

          <div className="skills-v16__form-actions">
            <button type="button" className="soft-pill" onClick={() => setForm(null)}>Cancel</button>
            <button type="submit" className="soft-pill is-active" disabled={saving}>
              {saving ? 'Saving…' : form.mode === 'edit' ? 'Save changes' : 'Save memory'}
            </button>
          </div>
        </form>
      ) : null}

      <div className="memory-v16__tabs" role="tablist" aria-label="Filter project memories">
        {([
          ['all', `All (${countByType.all})`],
          ['architecture', `Architecture (${countByType.architecture})`],
          ['decision', `Decisions (${countByType.decision})`],
          ['convention', `Conventions (${countByType.convention})`],
          ['status', `Status (${countByType.status})`],
        ] as [FilterTab, string][]).map(([tabKey, label]) => (
          <button
            key={tabKey}
            type="button"
            role="tab"
            aria-selected={filterTab === tabKey}
            className={`memory-v16__tab ${filterTab === tabKey ? 'is-active' : ''}`}
            onClick={() => setFilterTab(tabKey)}
          >
            {label}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="skills-v16__empty">Loading project memory…</div>
      ) : visibleMemories.length === 0 ? (
        <div className="skills-v16__empty memory-v16__empty-state">
          <div className="memory-v16__empty-body">
            <span className="preferences-card-v16__icon"><Brain size={16} /></span>
            <div>
              <strong>{memories.length === 0 ? 'No project memories saved yet' : 'No memories match this filter'}</strong>
              <p>
                {memories.length === 0
                  ? `Kuractus will save architecture notes, decisions, conventions, and active status for ${projectName} here.`
                  : 'Try switching back to All or create a new memory in this category.'}
              </p>
            </div>
          </div>
          {!form ? (
            <button type="button" className="soft-pill is-active" onClick={openCreateForm}>
              <Plus size={14} /> Add memory
            </button>
          ) : null}
        </div>
      ) : (
        <div className="skills-v16__list">
          {visibleMemories.map((record) => (
            <article key={record.name} className="skills-v16__card" data-project-memory-name={record.name}>
              <div className="skills-v16__card-main">
                <div className="skills-v16__card-head">
                  <div className="skills-v16__card-title">
                    <Brain size={14} className="hooks-v16__shield-icon" />
                    <strong>{record.name}</strong>
                    <span className={`memory-v16__type-badge is-${record.memory_type}`}>
                      {TYPE_LABELS[record.memory_type]}
                    </span>
                  </div>
                  <small className="memory-v16__updated">{record.updated_at.slice(0, 10)}</small>
                </div>
                <p>{record.description}</p>
                <div className="memory-v16__excerpt">{record.content}</div>
              </div>
              <div className="skills-v16__card-actions">
                <button type="button" className="soft-pill" onClick={() => openEditForm(record)}>
                  <Pencil size={13} /> Edit
                </button>
                {confirmDeleteName === record.name ? (
                  <div className="skills-v16__confirm-delete">
                    <button
                      type="button"
                      className="soft-pill skills-v16__danger"
                      disabled={busyName === record.name}
                      onClick={() => void handleDelete(record)}
                    >
                      Confirm delete
                    </button>
                    <button type="button" className="soft-pill" onClick={() => setConfirmDeleteName(null)}>
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button type="button" className="soft-pill" onClick={() => setConfirmDeleteName(record.name)}>
                    <Trash2 size={13} /> Delete
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
