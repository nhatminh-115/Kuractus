import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { ArrowLeft, Copy, Download, Eye, FileCode2, Pencil, Plus, Trash2, Upload, X } from 'lucide-react';
import { parseSkillMarkdownClient, serializeSkillMarkdown, type SkillFormFields } from '../../lib/skillMarkdown';
import { ApiError, api } from '../../services/api';
import type { SkillCapabilityOption, SkillRecord } from '../../types';

interface SkillsManagerProps {
  onBack: () => void;
  onSkillsUpdated?: (skills: SkillRecord[]) => void;
}

type EditorTab = 'form' | 'raw';

interface EditorState {
  mode: 'create' | 'edit' | 'import';
  targetName?: string;
  tab: EditorTab;
  fields: SkillFormFields;
  rawText: string;
}

const DEFAULT_NEW_SKILL: SkillFormFields = {
  name: '',
  description: '',
  capabilities: [],
  body: '## Workflow\n\n1. Inspect the relevant workspace state.\n2. Carry out the task cleanly and verify results.',
  enabled: true,
};

const DEFAULT_IMPORT_TEMPLATE = `---
name: my_custom_skill
description: Activate when handling specialized workflows for this domain.
capabilities: []
enabled: true
---

## Instructions

1. Follow the domain workflow carefully.
2. Verify all outputs before responding.
`;

function extractErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message || fallback;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function SkillsManager({ onBack, onSkillsUpdated }: SkillsManagerProps) {
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  const [capabilities, setCapabilities] = useState<SkillCapabilityOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busySkill, setBusySkill] = useState<string | null>(null);
  const [confirmDeleteName, setConfirmDeleteName] = useState<string | null>(null);
  const [viewingSkill, setViewingSkill] = useState<SkillRecord | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [editorError, setEditorError] = useState('');
  const [saving, setSaving] = useState(false);
  const importFileRef = useRef<HTMLInputElement>(null);
  const onSkillsUpdatedRef = useRef(onSkillsUpdated);
  onSkillsUpdatedRef.current = onSkillsUpdated;

  const loadSkills = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await api.fetchSkills();
      setSkills(response.skills);
      setCapabilities(response.available_capabilities);
    } catch (err) {
      setError(extractErrorMessage(err, 'Could not load Agent Skills.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSkills();
  }, [loadSkills]);

  useEffect(() => {
    if (!loading) {
      onSkillsUpdatedRef.current?.(skills);
    }
  }, [skills, loading]);

  useEffect(() => {
    if (!viewingSkill && !editor) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (viewingSkill) setViewingSkill(null);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [viewingSkill, editor]);

  const applySkillUpdate = (updated: SkillRecord) => {
    setSkills((prev) => {
      const exists = prev.some((item) => item.name === updated.name);
      const next = exists
        ? prev.map((item) => (item.name === updated.name ? updated : item))
        : [...prev, updated];
      next.sort((a, b) => a.name.localeCompare(b.name));
      return next;
    });
  };

  const openNewSkillEditor = () => {
    setEditorError('');
    setConfirmDeleteName(null);
    setEditor({
      mode: 'create',
      tab: 'form',
      fields: { ...DEFAULT_NEW_SKILL, capabilities: [] },
      rawText: serializeSkillMarkdown({ ...DEFAULT_NEW_SKILL, name: 'my_custom_skill' }),
    });
  };

  const openImportEditor = () => {
    setEditorError('');
    setConfirmDeleteName(null);
    const parsed = parseSkillMarkdownClient(DEFAULT_IMPORT_TEMPLATE);
    setEditor({
      mode: 'import',
      tab: 'raw',
      fields: parsed.fields ?? { ...DEFAULT_NEW_SKILL },
      rawText: DEFAULT_IMPORT_TEMPLATE,
    });
  };

  const openEditEditor = (skill: SkillRecord) => {
    setEditorError('');
    setConfirmDeleteName(null);
    const fields: SkillFormFields = {
      name: skill.name,
      description: skill.description,
      capabilities: [...skill.capabilities],
      body: skill.body,
      enabled: skill.enabled,
    };
    setEditor({
      mode: 'edit',
      targetName: skill.name,
      tab: 'form',
      fields,
      rawText: skill.raw_markdown || serializeSkillMarkdown(fields),
    });
  };

  const switchEditorTab = (nextTab: EditorTab) => {
    if (!editor || editor.tab === nextTab) return;
    setEditorError('');
    if (nextTab === 'raw') {
      const nextRaw = serializeSkillMarkdown(editor.fields);
      setEditor({ ...editor, tab: 'raw', rawText: nextRaw });
      return;
    }
    const parsed = parseSkillMarkdownClient(editor.rawText);
    if (!parsed.fields) {
      setEditorError(parsed.error ?? 'Could not parse YAML frontmatter.');
      return;
    }
    const preservedName = editor.mode === 'edit' && editor.targetName ? editor.targetName : parsed.fields.name;
    if (editor.mode === 'edit' && editor.targetName && parsed.fields.name !== editor.targetName) {
      setEditorError(`Frontmatter name '${parsed.fields.name}' must match '${editor.targetName}' before switching to Form view.`);
      return;
    }
    setEditor({
      ...editor,
      tab: 'form',
      fields: { ...parsed.fields, name: preservedName },
    });
  };

  const toggleCapability = (capabilityId: string) => {
    if (!editor) return;
    const current = editor.fields.capabilities;
    const next = current.includes(capabilityId)
      ? current.filter((item) => item !== capabilityId)
      : [...current, capabilityId];
    setEditor({
      ...editor,
      fields: { ...editor.fields, capabilities: next },
    });
  };

  const handleFileUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !editor) return;
    try {
      const content = await file.text();
      const parsed = parseSkillMarkdownClient(content);
      setEditor({
        ...editor,
        rawText: content,
        ...(parsed.fields ? {
          fields: editor.mode === 'edit' && editor.targetName
            ? { ...parsed.fields, name: editor.targetName }
            : parsed.fields,
        } : {}),
      });
      setEditorError(parsed.error ?? '');
    } catch {
      setEditorError('Failed to read the selected Markdown file.');
    }
  };

  const handleSaveEditor = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editor) return;
    setEditorError('');
    setSaving(true);
    try {
      let saved: SkillRecord;
      if (editor.tab === 'raw') {
        if (editor.mode === 'edit' && editor.targetName) {
          saved = await api.updateSkill(editor.targetName, { raw_markdown: editor.rawText });
        } else {
          saved = await api.createSkill({ raw_markdown: editor.rawText });
        }
      } else if (editor.mode === 'edit' && editor.targetName) {
        saved = await api.updateSkill(editor.targetName, {
          description: editor.fields.description,
          capabilities: editor.fields.capabilities,
          body: editor.fields.body,
          enabled: editor.fields.enabled,
        });
      } else {
        saved = await api.createSkill({
          name: editor.fields.name.trim(),
          description: editor.fields.description,
          capabilities: editor.fields.capabilities,
          body: editor.fields.body,
          enabled: editor.fields.enabled,
        });
      }
      applySkillUpdate(saved);
      setEditor(null);
    } catch (err) {
      setEditorError(extractErrorMessage(err, 'Could not save skill.'));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (skill: SkillRecord) => {
    setBusySkill(skill.name);
    setError('');
    try {
      const updated = await api.setSkillEnabled(skill.name, !skill.enabled);
      applySkillUpdate(updated);
    } catch (err) {
      setError(extractErrorMessage(err, `Could not update '${skill.name}'.`));
    } finally {
      setBusySkill(null);
    }
  };

  const handleDuplicate = async (skill: SkillRecord) => {
    setBusySkill(skill.name);
    setError('');
    try {
      const copy = await api.duplicateSkill(skill.name);
      applySkillUpdate(copy);
      setViewingSkill(null);
    } catch (err) {
      setError(extractErrorMessage(err, `Could not duplicate '${skill.name}'.`));
    } finally {
      setBusySkill(null);
    }
  };

  const handleDelete = async (skill: SkillRecord) => {
    setBusySkill(skill.name);
    setError('');
    try {
      await api.deleteSkill(skill.name);
      setSkills((prev) => prev.filter((item) => item.name !== skill.name));
      setConfirmDeleteName(null);
    } catch (err) {
      setError(extractErrorMessage(err, `Could not delete '${skill.name}'.`));
    } finally {
      setBusySkill(null);
    }
  };

  const handleExport = (skill: SkillRecord) => {
    const content = skill.raw_markdown;
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${skill.name}.SKILL.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const customSkills = skills.filter((item) => item.source === 'custom');
  const builtinSkills = skills.filter((item) => item.source === 'builtin');

  if (editor) {
    return (
      <section className="preferences-v16 skills-v16" aria-labelledby="skills-editor-title">
        <div className="skills-v16__topbar">
          <button
            type="button"
            className="soft-pill"
            onClick={() => { setEditor(null); setEditorError(''); }}
          >
            <ArrowLeft size={14} /> Back to skills
          </button>
          <div className="skills-v16__tabs" role="tablist" aria-label="Skill editor mode">
            <button
              type="button"
              role="tab"
              aria-selected={editor.tab === 'form'}
              className={`soft-pill ${editor.tab === 'form' ? 'is-active' : ''}`}
              onClick={() => switchEditorTab('form')}
            >
              Form
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={editor.tab === 'raw'}
              className={`soft-pill ${editor.tab === 'raw' ? 'is-active' : ''}`}
              onClick={() => switchEditorTab('raw')}
            >
              <FileCode2 size={13} /> Raw SKILL.md
            </button>
          </div>
        </div>

        <header className="skills-v16__editor-head">
          <span className="eyebrow">
            {editor.mode === 'edit' ? 'EDIT CUSTOM SKILL' : editor.mode === 'import' ? 'IMPORT SKILL.MD' : 'NEW GLOBAL SKILL'}
          </span>
          <h1 id="skills-editor-title">
            {editor.mode === 'edit' ? editor.targetName : editor.mode === 'import' ? 'Import SKILL.md' : 'Create skill'}
          </h1>
        </header>

        <form className="skills-v16__form" onSubmit={handleSaveEditor}>
          {editorError ? (
            <div className="skills-v16__error" role="alert">{editorError}</div>
          ) : null}

          {editor.tab === 'form' ? (
            <>
              <div className="skills-v16__field">
                <label htmlFor="skill-name">Name (slug)</label>
                <input
                  id="skill-name"
                  type="text"
                  value={editor.fields.name}
                  disabled={editor.mode === 'edit'}
                  placeholder="e.g. code_review"
                  onChange={(e) => setEditor({ ...editor, fields: { ...editor.fields, name: e.target.value } })}
                />
                <small>Lowercase letters, digits, underscores, or hyphens (`^[a-z0-9][a-z0-9_-]{'{0,63}'}$`).</small>
              </div>

              <div className="skills-v16__field">
                <label htmlFor="skill-description">Description</label>
                <textarea
                  id="skill-description"
                  rows={2}
                  value={editor.fields.description}
                  placeholder="Describe what this skill handles and when it should activate."
                  onChange={(e) => setEditor({ ...editor, fields: { ...editor.fields, description: e.target.value } })}
                />
                <small>Explain when Kuractus should automatically activate this skill.</small>
              </div>

              <div className="skills-v16__field">
                <span className="skills-v16__field-label">Capabilities / Tools</span>
                <small>Optional — leave all unchecked to create an instruction-only skill with no extra tools.</small>
                <div className="skills-v16__cap-grid">
                  {capabilities.map((cap) => {
                    const checked = editor.fields.capabilities.includes(cap.capability);
                    return (
                      <label key={cap.capability} className={`skills-v16__cap-option ${checked ? 'is-selected' : ''}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleCapability(cap.capability)}
                        />
                        <div>
                          <strong>{cap.capability}</strong>
                          <small>{cap.tools.join(', ')}</small>
                          <span className="skills-v16__cap-provider">{cap.provider_name}</span>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="skills-v16__field">
                <label htmlFor="skill-body">Instructions (Markdown)</label>
                <textarea
                  id="skill-body"
                  className="skills-v16__mono"
                  rows={12}
                  value={editor.fields.body}
                  placeholder="Write step-by-step instructions, verification checks, and output rules..."
                  onChange={(e) => setEditor({ ...editor, fields: { ...editor.fields, body: e.target.value } })}
                />
              </div>

              <label className="skills-v16__checkbox-inline">
                <input
                  type="checkbox"
                  checked={editor.fields.enabled}
                  onChange={(e) => setEditor({ ...editor, fields: { ...editor.fields, enabled: e.target.checked } })}
                />
                <span>Enable this skill immediately for all conversations</span>
              </label>
            </>
          ) : (
            <div className="skills-v16__field">
              <div className="skills-v16__raw-bar">
                <label htmlFor="skill-raw-markdown">SKILL.md (YAML frontmatter + Markdown)</label>
                <div>
                  <input
                    ref={importFileRef}
                    type="file"
                    accept=".md,.markdown,text/markdown"
                    hidden
                    onChange={handleFileUpload}
                  />
                  <button
                    type="button"
                    className="soft-pill"
                    onClick={() => importFileRef.current?.click()}
                  >
                    <Upload size={13} /> Load .md file
                  </button>
                </div>
              </div>
              <textarea
                id="skill-raw-markdown"
                aria-label="Raw SKILL.md editor"
                className="skills-v16__mono skills-v16__raw-textarea"
                rows={18}
                value={editor.rawText}
                onChange={(e) => setEditor({ ...editor, rawText: e.target.value })}
              />
              <small>Supports standard Agent Skills YAML frontmatter (`name`, `description`, `capabilities` or `allowed-tools`, `enabled`).</small>
            </div>
          )}

          <div className="skills-v16__form-actions">
            <button type="button" className="soft-pill" onClick={() => { setEditor(null); setEditorError(''); }}>
              Cancel
            </button>
            <button type="submit" className="soft-pill is-active" disabled={saving}>
              {saving ? 'Saving…' : editor.mode === 'edit' ? 'Save changes' : 'Create skill'}
            </button>
          </div>
        </form>
      </section>
    );
  }

  const renderSkillCard = (skill: SkillRecord) => (
    <article key={skill.name} className={`skills-v16__card ${skill.enabled ? '' : 'is-disabled'}`}>
      <div className="skills-v16__card-main">
        <div className="skills-v16__card-head">
          <div className="skills-v16__card-title">
            <strong>{skill.name}</strong>
            <span className={`skills-v16__source-badge ${skill.source === 'custom' ? 'is-custom' : ''}`}>
              {skill.source === 'custom' ? 'Custom' : 'Built-in'}
            </span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={skill.enabled}
            aria-label={`Toggle ${skill.name} skill`}
            disabled={busySkill === skill.name}
            className={`skills-v16__switch ${skill.enabled ? 'is-on' : ''}`}
            onClick={() => void handleToggleEnabled(skill)}
          >
            <span className="skills-v16__switch-thumb" />
          </button>
        </div>
        <p>{skill.description}</p>
        <div className="skills-v16__caps">
          {skill.capabilities.length > 0 ? (
            skill.capabilities.map((cap) => (
              <span key={cap} className="skills-v16__cap-pill">{cap}</span>
            ))
          ) : (
            <span className="skills-v16__cap-pill is-empty">Instructions only</span>
          )}
        </div>
      </div>

      <div className="skills-v16__card-actions">
        {skill.source === 'builtin' ? (
          <>
            <button type="button" className="soft-pill" onClick={() => setViewingSkill(skill)}>
              <Eye size={13} /> View
            </button>
            <button
              type="button"
              className="soft-pill"
              disabled={busySkill === skill.name}
              onClick={() => void handleDuplicate(skill)}
            >
              <Copy size={13} /> Duplicate
            </button>
          </>
        ) : (
          <>
            <button type="button" className="soft-pill" onClick={() => openEditEditor(skill)}>
              <Pencil size={13} /> Edit
            </button>
            <button type="button" className="soft-pill" onClick={() => handleExport(skill)}>
              <Download size={13} /> Export .md
            </button>
            {confirmDeleteName === skill.name ? (
              <div className="skills-v16__confirm-delete">
                <button
                  type="button"
                  className="soft-pill skills-v16__danger"
                  disabled={busySkill === skill.name}
                  onClick={() => void handleDelete(skill)}
                >
                  Confirm delete
                </button>
                <button
                  type="button"
                  className="soft-pill"
                  onClick={() => setConfirmDeleteName(null)}
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="soft-pill"
                onClick={() => setConfirmDeleteName(skill.name)}
              >
                <Trash2 size={13} /> Delete
              </button>
            )}
          </>
        )}
      </div>
    </article>
  );

  return (
    <section className="preferences-v16 skills-v16" aria-labelledby="skills-manager-title">
      <div className="skills-v16__topbar">
        <button type="button" className="soft-pill" onClick={onBack}>
          <ArrowLeft size={14} /> Back to Preferences
        </button>
        <div className="skills-v16__header-actions">
          <button type="button" className="soft-pill" onClick={openImportEditor}>
            <Upload size={14} /> Import SKILL.md
          </button>
          <button type="button" className="soft-pill is-active" onClick={openNewSkillEditor}>
            <Plus size={14} /> New skill
          </button>
        </div>
      </div>

      <header className="preferences-v16__intro">
        <span className="eyebrow">GLOBAL AGENT SKILLS</span>
        <h1 id="skills-manager-title">Agent Skills</h1>
        <p>
          Manage built-in `SKILL.md` workflows or author custom global skills with progressive disclosure and scoped capabilities.
        </p>
      </header>

      {error ? (
        <div className="skills-v16__error" role="alert">
          <span>{error}</span>
          <button type="button" className="soft-pill" onClick={() => void loadSkills()}>Retry</button>
        </div>
      ) : null}

      {loading ? (
        <p className="skills-v16__status">Loading Agent Skills…</p>
      ) : (
        <div className="skills-v16__sections">
          <section className="skills-v16__section" aria-labelledby="skills-custom-heading">
            <h2 id="skills-custom-heading">Custom skills ({customSkills.length})</h2>
            {customSkills.length === 0 ? (
              <div className="skills-v16__empty">
                No custom skills yet. Create one from scratch, import a `SKILL.md` file, or duplicate a built-in workflow.
              </div>
            ) : (
              <div className="skills-v16__list">
                {customSkills.map(renderSkillCard)}
              </div>
            )}
          </section>

          <section className="skills-v16__section" aria-labelledby="skills-builtin-heading">
            <h2 id="skills-builtin-heading">Built-in skills ({builtinSkills.length})</h2>
            <div className="skills-v16__list">
              {builtinSkills.map(renderSkillCard)}
            </div>
          </section>
        </div>
      )}

      {viewingSkill ? (
        <div
          className="modal-scrim"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setViewingSkill(null);
          }}
        >
          <section className="skills-v16__viewer-modal" role="dialog" aria-modal="true" aria-labelledby="skill-viewer-title">
            <div className="modal-head">
              <div>
                <strong>Built-in SKILL.md (read-only)</strong>
                <h2 id="skill-viewer-title">{viewingSkill.name}</h2>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close skill viewer"
                onClick={() => setViewingSkill(null)}
              >
                <X size={16} />
              </button>
            </div>
            <pre className="skills-v16__viewer-pre">{viewingSkill.raw_markdown}</pre>
            <div className="skills-v16__form-actions">
              <button
                type="button"
                className="soft-pill"
                disabled={busySkill === viewingSkill.name}
                onClick={() => void handleDuplicate(viewingSkill)}
              >
                <Copy size={13} /> Duplicate as custom
              </button>
              <button type="button" className="soft-pill is-active" onClick={() => setViewingSkill(null)}>
                Close
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </section>
  );
}
