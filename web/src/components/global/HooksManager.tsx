import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, FlaskConical, Pencil, Plus, ShieldCheck, Trash2, X } from 'lucide-react';
import { ApiError, api } from '../../services/api';
import type {
  HookCustomKind,
  HookEvent,
  HookRecord,
  HookTestResult,
} from '../../types';

interface HooksManagerProps {
  onBack: () => void;
  onHooksUpdated?: (hooks: HookRecord[]) => void;
}

interface HookFormState {
  mode: 'create' | 'edit';
  targetId?: string;
  name: string;
  description: string;
  event: HookEvent;
  kind: HookCustomKind;
  tool_matcher: string;
  path_glob: string;
  argument_regex: string;
  block_message: string;
  command: string;
  timeout_seconds: number;
  enabled: boolean;
}

interface DryRunState {
  hook: HookRecord;
  toolName: string;
  path: string;
  argumentsJson: string;
  output: string;
  running: boolean;
  error: string;
  result: HookTestResult | null;
}

const MATCHER_PRESETS = ['*', 'write_workspace_file', 'sandbox_shell_execute'];

const DEFAULT_FORM: HookFormState = {
  mode: 'create',
  name: '',
  description: '',
  event: 'PreToolUse',
  kind: 'pattern_block',
  tool_matcher: '*',
  path_glob: '',
  argument_regex: '',
  block_message: '',
  command: '',
  timeout_seconds: 15,
  enabled: true,
};

function extractErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message || fallback;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function eventBadgeLabel(event: HookEvent): string {
  return event;
}

function kindBadgeLabel(kind: HookRecord['kind']): string {
  if (kind === 'pattern_block') return 'Pattern rule';
  if (kind === 'command') return 'Command';
  return 'Built-in';
}

export function HooksManager({ onBack, onHooksUpdated }: HooksManagerProps) {
  const [hooks, setHooks] = useState<HookRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busyHookId, setBusyHookId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [form, setForm] = useState<HookFormState | null>(null);
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [dryRun, setDryRun] = useState<DryRunState | null>(null);
  const onHooksUpdatedRef = useRef(onHooksUpdated);
  onHooksUpdatedRef.current = onHooksUpdated;

  const loadHooks = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await api.fetchHooks();
      setHooks(response.hooks);
    } catch (err) {
      setError(extractErrorMessage(err, 'Could not load governance hooks.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHooks();
  }, [loadHooks]);

  useEffect(() => {
    if (!loading) {
      onHooksUpdatedRef.current?.(hooks);
    }
  }, [hooks, loading]);

  const applyHookUpdate = (updated: HookRecord) => {
    setHooks((prev) => {
      const exists = prev.some((item) => item.id === updated.id);
      return exists
        ? prev.map((item) => (item.id === updated.id ? updated : item))
        : [...prev, updated];
    });
  };

  const openCreateForm = () => {
    setFormError('');
    setConfirmDeleteId(null);
    setDryRun(null);
    setForm({ ...DEFAULT_FORM });
  };

  const openEditForm = (hook: HookRecord) => {
    setFormError('');
    setConfirmDeleteId(null);
    setDryRun(null);
    setForm({
      mode: 'edit',
      targetId: hook.id,
      name: hook.name,
      description: hook.description || '',
      event: hook.event,
      kind: hook.kind === 'command' ? 'command' : 'pattern_block',
      tool_matcher: hook.tool_matcher || '*',
      path_glob: hook.path_glob || '',
      argument_regex: hook.argument_regex || '',
      block_message: hook.block_message || '',
      command: hook.command || '',
      timeout_seconds: hook.timeout_seconds || 15,
      enabled: hook.enabled,
    });
  };

  const openDryRun = (hook: HookRecord) => {
    const defaultTool = hook.tool_matcher && hook.tool_matcher !== '*'
      ? hook.tool_matcher.split('|')[0]
      : hook.event === 'PreStop' ? '' : 'write_workspace_file';
    setDryRun({
      hook,
      toolName: defaultTool,
      path: hook.path_glob || (hook.id === 'sensitive_file_and_command_guard' ? '.env' : 'app/example.py'),
      argumentsJson: '{}',
      output: hook.id === 'outbound_secret_scrubber' ? 'token=sk-1234567890abcdefghijklmnop' : '',
      running: false,
      error: '',
      result: null,
    });
  };

  const handleToggleEnabled = async (hook: HookRecord) => {
    setBusyHookId(hook.id);
    setError('');
    try {
      const updated = await api.setHookEnabled(hook.id, !hook.enabled);
      applyHookUpdate(updated);
    } catch (err) {
      setError(extractErrorMessage(err, `Could not update '${hook.name}'.`));
    } finally {
      setBusyHookId(null);
    }
  };

  const handleDelete = async (hook: HookRecord) => {
    setBusyHookId(hook.id);
    setError('');
    try {
      await api.deleteHook(hook.id);
      setHooks((prev) => prev.filter((item) => item.id !== hook.id));
      setConfirmDeleteId(null);
      if (dryRun?.hook.id === hook.id) setDryRun(null);
    } catch (err) {
      setError(extractErrorMessage(err, `Could not delete '${hook.name}'.`));
    } finally {
      setBusyHookId(null);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!form) return;
    setFormError('');

    const trimmedName = form.name.trim();
    if (!trimmedName) {
      setFormError('Hook name is required.');
      return;
    }
    if (form.kind === 'pattern_block') {
      if (form.event !== 'PreToolUse') {
        setFormError('Pattern block rules only support PreToolUse.');
        return;
      }
      if (!form.path_glob.trim() && !form.argument_regex.trim()) {
        setFormError('Provide a path glob or an argument/content regex.');
        return;
      }
    } else if (!form.command.trim()) {
      setFormError('Command string is required for command hooks.');
      return;
    }

    setSaving(true);
    try {
      const payload = {
        name: trimmedName,
        description: form.description.trim(),
        event: form.event,
        kind: form.kind,
        tool_matcher: form.tool_matcher.trim() || '*',
        path_glob: form.path_glob.trim() || null,
        argument_regex: form.kind === 'pattern_block' ? (form.argument_regex.trim() || null) : null,
        block_message: form.kind === 'pattern_block' ? (form.block_message.trim() || null) : null,
        command: form.kind === 'command' ? form.command.trim() : null,
        timeout_seconds: form.kind === 'command' ? Number(form.timeout_seconds) || 15 : 15,
        enabled: form.enabled,
      };
      const saved = form.mode === 'edit' && form.targetId
        ? await api.updateHook(form.targetId, {
            ...payload,
            path_glob: form.path_glob.trim(),
            argument_regex: form.kind === 'pattern_block' ? form.argument_regex.trim() : '',
            block_message: form.kind === 'pattern_block' ? form.block_message.trim() : '',
          })
        : await api.createHook(payload);
      applyHookUpdate(saved);
      setForm(null);
    } catch (err) {
      setFormError(extractErrorMessage(err, 'Could not save hook.'));
    } finally {
      setSaving(false);
    }
  };

  const handleRunDryRun = async (event: FormEvent) => {
    event.preventDefault();
    if (!dryRun) return;
    let parsedArgs: Record<string, any> = {};
    if (dryRun.argumentsJson.trim()) {
      try {
        const candidate = JSON.parse(dryRun.argumentsJson);
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
          setDryRun((prev) => prev ? { ...prev, error: 'Arguments JSON must be an object.' } : prev);
          return;
        }
        parsedArgs = candidate;
      } catch {
        setDryRun((prev) => prev ? { ...prev, error: 'Invalid JSON in sample arguments.' } : prev);
        return;
      }
    }

    setDryRun((prev) => prev ? { ...prev, running: true, error: '', result: null } : prev);
    try {
      const result = await api.testHook(dryRun.hook.id, {
        tool_name: dryRun.toolName.trim(),
        path: dryRun.path.trim() || null,
        arguments: parsedArgs,
        output: dryRun.output || null,
        result_success: true,
        autonomous_task: dryRun.hook.event === 'PreStop',
        task_assessment: dryRun.hook.event === 'PreStop'
          ? { steps: [{ action: 'Sample pending check', status: 'pending' }] }
          : {},
      });
      setDryRun((prev) => prev ? { ...prev, running: false, result } : prev);
    } catch (err) {
      setDryRun((prev) => prev ? {
        ...prev,
        running: false,
        error: extractErrorMessage(err, 'Dry-run test failed.'),
      } : prev);
    }
  };

  const builtinHooks = hooks.filter((item) => item.source === 'builtin');
  const customHooks = hooks.filter((item) => item.source === 'custom');

  return (
    <section className="skills-v16 hooks-v16" aria-labelledby="hooks-v16-title">
      <div className="skills-v16__topbar">
        <button type="button" className="skills-v16__back" onClick={onBack}>
          <ArrowLeft size={14} /> Back to Preferences
        </button>
        {!form ? (
          <div className="skills-v16__top-actions">
            <button type="button" className="skills-v16__btn skills-v16__btn--primary" onClick={openCreateForm}>
              <Plus size={14} /> New custom hook
            </button>
          </div>
        ) : null}
      </div>

      <header className="skills-v16__intro">
        <span className="eyebrow">GOVERNANCE</span>
        <h1 id="hooks-v16-title">Hooks &amp; Guardrails</h1>
        <p>
          Configure deterministic safety rules, instant syntax checks, secret scrubbing, and custom
          PreToolUse / PostToolUse / PreStop lifecycle hooks. Changes apply immediately on the next run.
        </p>
      </header>

      {error ? (
        <div className="skills-v16__error" role="alert">
          <span>{error}</span>
          <button type="button" className="skills-v16__btn" onClick={() => void loadHooks()}>Retry</button>
        </div>
      ) : null}

      {dryRun ? (
        <form className="skills-v16__form hooks-v16__dryrun" onSubmit={handleRunDryRun} aria-label={`Test hook ${dryRun.hook.name}`}>
          <div className="skills-v16__editor-head">
            <div className="hooks-v16__dryrun-title">
              <FlaskConical size={15} />
              <strong>Dry-run test: {dryRun.hook.name}</strong>
              <span className={`hooks-v16__event-badge is-${dryRun.hook.event.toLowerCase()}`}>
                {eventBadgeLabel(dryRun.hook.event)}
              </span>
            </div>
            <button type="button" className="skills-v16__btn" onClick={() => setDryRun(null)} aria-label="Close test panel">
              <X size={14} /> Close
            </button>
          </div>

          <div className="hooks-v16__grid-2">
            <div className="skills-v16__field">
              <label htmlFor="hook-test-tool">Sample tool name</label>
              <input
                id="hook-test-tool"
                type="text"
                className="skills-v16__mono"
                value={dryRun.toolName}
                onChange={(e) => setDryRun((prev) => prev ? { ...prev, toolName: e.target.value } : prev)}
                placeholder="write_workspace_file"
              />
            </div>
            <div className="skills-v16__field">
              <label htmlFor="hook-test-path">Sample file path</label>
              <input
                id="hook-test-path"
                type="text"
                className="skills-v16__mono"
                value={dryRun.path}
                onChange={(e) => setDryRun((prev) => prev ? { ...prev, path: e.target.value } : prev)}
                placeholder=".env or src/app.py"
              />
            </div>
          </div>

          <div className="hooks-v16__grid-2">
            <div className="skills-v16__field">
              <label htmlFor="hook-test-args">Sample arguments (JSON)</label>
              <textarea
                id="hook-test-args"
                rows={3}
                className="skills-v16__mono"
                value={dryRun.argumentsJson}
                onChange={(e) => setDryRun((prev) => prev ? { ...prev, argumentsJson: e.target.value } : prev)}
              />
            </div>
            <div className="skills-v16__field">
              <label htmlFor="hook-test-output">Sample tool output</label>
              <textarea
                id="hook-test-output"
                rows={3}
                className="skills-v16__mono"
                value={dryRun.output}
                onChange={(e) => setDryRun((prev) => prev ? { ...prev, output: e.target.value } : prev)}
                placeholder="Optional text output for PostToolUse checks"
              />
            </div>
          </div>

          {dryRun.error ? <div className="skills-v16__error" role="alert">{dryRun.error}</div> : null}

          {dryRun.result ? (
            <div
              className={`hooks-v16__test-result ${dryRun.result.decision === 'block' ? 'is-blocked' : 'is-allowed'}`}
              role="status"
            >
              <div className="hooks-v16__test-result-head">
                <strong>{dryRun.result.decision === 'block' ? 'Blocked' : 'Allowed'}</strong>
                <span>{dryRun.result.action} · {dryRun.result.duration_ms} ms</span>
              </div>
              {dryRun.result.message ? <p>{dryRun.result.message}</p> : <p>No message emitted.</p>}
              {dryRun.result.modified_output ? (
                <pre className="skills-v16__viewer-pre">{dryRun.result.modified_output}</pre>
              ) : null}
            </div>
          ) : null}

          <div className="skills-v16__editor-actions">
            <button type="submit" className="skills-v16__btn skills-v16__btn--primary" disabled={dryRun.running}>
              {dryRun.running ? 'Running test…' : 'Run test'}
            </button>
          </div>
        </form>
      ) : null}

      {form ? (
        <form className="skills-v16__form" onSubmit={handleSubmit} aria-label={form.mode === 'edit' ? 'Edit custom hook' : 'Create custom hook'}>
          <div className="skills-v16__editor-head">
            <strong>{form.mode === 'edit' ? 'Edit custom hook' : 'New custom hook'}</strong>
            <button type="button" className="skills-v16__btn" onClick={() => setForm(null)}>
              <X size={14} /> Cancel
            </button>
          </div>

          <div className="hooks-v16__grid-2">
            <div className="skills-v16__field">
              <label htmlFor="hook-name">Name</label>
              <input
                id="hook-name"
                type="text"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="Block lockfile edits"
                required
              />
            </div>

            <div className="skills-v16__field">
              <label htmlFor="hook-event">Event</label>
              <select
                id="hook-event"
                className="hooks-v16__select"
                value={form.event}
                onChange={(e) => {
                  const nextEvent = e.target.value as HookEvent;
                  setForm({
                    ...form,
                    event: nextEvent,
                    kind: nextEvent !== 'PreToolUse' ? 'command' : form.kind,
                  });
                }}
              >
                <option value="PreToolUse">PreToolUse</option>
                <option value="PostToolUse">PostToolUse</option>
                <option value="PreStop">PreStop</option>
              </select>
            </div>
          </div>

          <div className="hooks-v16__grid-2">
            <div className="skills-v16__field">
              <label htmlFor="hook-kind">Type</label>
              <select
                id="hook-kind"
                className="hooks-v16__select"
                value={form.kind}
                onChange={(e) => setForm({ ...form, kind: e.target.value as HookCustomKind })}
              >
                <option value="pattern_block" disabled={form.event !== 'PreToolUse'}>
                  Pattern block rule (no-code)
                </option>
                <option value="command">Command hook (JSON stdin)</option>
              </select>
              {form.event !== 'PreToolUse' ? (
                <small>Pattern block rules currently apply to PreToolUse only.</small>
              ) : null}
            </div>

            <div className="skills-v16__field">
              <label htmlFor="hook-matcher">Tool matcher</label>
              <input
                id="hook-matcher"
                type="text"
                className="skills-v16__mono"
                value={form.tool_matcher}
                onChange={(e) => setForm({ ...form, tool_matcher: e.target.value })}
                placeholder="* or write_workspace_file|sandbox_shell_execute"
              />
              <div className="hooks-v16__presets">
                {MATCHER_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`hooks-v16__preset-btn ${form.tool_matcher === preset ? 'is-active' : ''}`}
                    onClick={() => setForm({ ...form, tool_matcher: preset })}
                  >
                    {preset}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="skills-v16__field">
            <label htmlFor="hook-path-glob">Path glob (optional)</label>
            <input
              id="hook-path-glob"
              type="text"
              className="skills-v16__mono"
              value={form.path_glob}
              onChange={(e) => setForm({ ...form, path_glob: e.target.value })}
              placeholder="*.py, .env*, package-lock.json"
            />
          </div>

          {form.kind === 'pattern_block' ? (
            <>
              <div className="skills-v16__field">
                <label htmlFor="hook-regex">Argument / content regex</label>
                <input
                  id="hook-regex"
                  type="text"
                  className="skills-v16__mono"
                  value={form.argument_regex}
                  onChange={(e) => setForm({ ...form, argument_regex: e.target.value })}
                  placeholder="DROP\\s+TABLE|sudo\\s+"
                />
              </div>
              <div className="skills-v16__field">
                <label htmlFor="hook-block-message">Block message</label>
                <input
                  id="hook-block-message"
                  type="text"
                  value={form.block_message}
                  onChange={(e) => setForm({ ...form, block_message: e.target.value })}
                  placeholder="Explain why this action is blocked and what the agent should do instead."
                />
              </div>
            </>
          ) : (
            <>
              <div className="hooks-v16__grid-2">
                <div className="skills-v16__field">
                  <label htmlFor="hook-command">Command</label>
                  <input
                    id="hook-command"
                    type="text"
                    className="skills-v16__mono"
                    value={form.command}
                    onChange={(e) => setForm({ ...form, command: e.target.value })}
                    placeholder="python scripts/check_hook.py"
                    required
                  />
                </div>
                <div className="skills-v16__field">
                  <label htmlFor="hook-timeout">Timeout (seconds)</label>
                  <input
                    id="hook-timeout"
                    type="number"
                    min={1}
                    max={60}
                    className="hooks-v16__number"
                    value={form.timeout_seconds}
                    onChange={(e) => setForm({ ...form, timeout_seconds: Number(e.target.value) })}
                  />
                </div>
              </div>
              <small className="hooks-v16__hint">
                Receives JSON payload on <code>stdin</code> (<code>event</code>, <code>tool_name</code>,{' '}
                <code>arguments</code>, <code>path</code>, <code>result_success</code>). Exit <code>0</code> allows
                (stdout added as feedback); exit <code>2</code> blocks (stderr/stdout shown as block reason); any other
                code or timeout fails open.
              </small>
            </>
          )}

          <div className="skills-v16__field">
            <label htmlFor="hook-description">Description (optional)</label>
            <input
              id="hook-description"
              type="text"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="Short explanation shown in the hooks list."
            />
          </div>

          <label className="skills-v16__checkbox-inline">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
            />
            Enabled immediately after saving
          </label>

          {formError ? <div className="skills-v16__error" role="alert">{formError}</div> : null}

          <div className="skills-v16__editor-actions">
            <button type="button" className="skills-v16__btn" onClick={() => setForm(null)}>Cancel</button>
            <button type="submit" className="skills-v16__btn skills-v16__btn--primary" disabled={saving}>
              {saving ? 'Saving…' : form.mode === 'edit' ? 'Save changes' : 'Create hook'}
            </button>
          </div>
        </form>
      ) : null}

      {loading ? (
        <div className="skills-v16__empty">Loading governance hooks…</div>
      ) : (
        <div className="skills-v16__sections">
          <div className="skills-v16__section">
            <h2>Custom Hooks ({customHooks.length})</h2>
            {customHooks.length === 0 ? (
              <div className="skills-v16__empty">
                No custom hooks yet. Create a no-code pattern rule or a command hook to enforce workspace policies.
              </div>
            ) : (
              <div className="skills-v16__list">
                {customHooks.map((hook) => (
                  <article
                    key={hook.id}
                    className={`skills-v16__card ${hook.enabled ? '' : 'is-disabled'}`}
                    data-hook-id={hook.id}
                  >
                    <div className="skills-v16__card-main">
                      <div className="skills-v16__card-head">
                        <div className="skills-v16__card-title">
                          <strong>{hook.name}</strong>
                          <span className={`hooks-v16__event-badge is-${hook.event.toLowerCase()}`}>
                            {eventBadgeLabel(hook.event)}
                          </span>
                          <span className="skills-v16__source-badge is-custom">
                            {kindBadgeLabel(hook.kind)}
                          </span>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={hook.enabled}
                          aria-label={`Toggle ${hook.name}`}
                          className={`skills-v16__switch ${hook.enabled ? 'is-on' : ''}`}
                          disabled={busyHookId === hook.id}
                          onClick={() => void handleToggleEnabled(hook)}
                        >
                          <span className="skills-v16__switch-thumb" />
                        </button>
                      </div>
                      {hook.description ? <p>{hook.description}</p> : null}
                      <div className="skills-v16__caps">
                        <span className="skills-v16__cap-pill">tool: {hook.tool_matcher}</span>
                        {hook.path_glob ? <span className="skills-v16__cap-pill">path: {hook.path_glob}</span> : null}
                        {hook.argument_regex ? <span className="skills-v16__cap-pill">regex: {hook.argument_regex}</span> : null}
                        {hook.command ? <span className="skills-v16__cap-pill">cmd: {hook.command}</span> : null}
                      </div>
                    </div>

                    <div className="skills-v16__card-actions">
                      <button type="button" className="skills-v16__btn" onClick={() => openDryRun(hook)}>
                        <FlaskConical size={13} /> Test
                      </button>
                      <button type="button" className="skills-v16__btn" onClick={() => openEditForm(hook)}>
                        <Pencil size={13} /> Edit
                      </button>
                      {confirmDeleteId === hook.id ? (
                        <>
                          <button
                            type="button"
                            className="skills-v16__btn skills-v16__danger"
                            disabled={busyHookId === hook.id}
                            onClick={() => void handleDelete(hook)}
                          >
                            Confirm delete
                          </button>
                          <button type="button" className="skills-v16__btn" onClick={() => setConfirmDeleteId(null)}>
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="skills-v16__btn"
                          onClick={() => setConfirmDeleteId(hook.id)}
                        >
                          <Trash2 size={13} /> Delete
                        </button>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>

          <div className="skills-v16__section">
            <h2>Built-in Guardrails ({builtinHooks.length})</h2>
            <div className="skills-v16__list">
              {builtinHooks.map((hook) => (
                <article
                  key={hook.id}
                  className={`skills-v16__card ${hook.enabled ? '' : 'is-disabled'}`}
                  data-hook-id={hook.id}
                >
                  <div className="skills-v16__card-main">
                    <div className="skills-v16__card-head">
                      <div className="skills-v16__card-title">
                        <ShieldCheck size={14} className="hooks-v16__shield-icon" />
                        <strong>{hook.name}</strong>
                        <span className={`hooks-v16__event-badge is-${hook.event.toLowerCase()}`}>
                          {eventBadgeLabel(hook.event)}
                        </span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={hook.enabled}
                        aria-label={`Toggle ${hook.name}`}
                        className={`skills-v16__switch ${hook.enabled ? 'is-on' : ''}`}
                        disabled={busyHookId === hook.id}
                        onClick={() => void handleToggleEnabled(hook)}
                      >
                        <span className="skills-v16__switch-thumb" />
                      </button>
                    </div>
                    <p>{hook.description}</p>
                    <div className="skills-v16__caps">
                      <span className="skills-v16__cap-pill">tool: {hook.tool_matcher}</span>
                      <span className="skills-v16__source-badge">Built-in</span>
                    </div>
                  </div>
                  <div className="skills-v16__card-actions">
                    <button type="button" className="skills-v16__btn" onClick={() => openDryRun(hook)}>
                      <FlaskConical size={13} /> Test
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
