import {
  Box,
  Braces,
  Database,
  Network,
  NotebookPen,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type {
  AuraFlowNode,
  MemoryItem,
  ResearchInspectorData,
  RunDetail,
  RunRoutingDecision,
  CompiledContextManifest,
  ContextIncludedItem,
  CapabilityProviderMetadata,
} from '../../types';
import { api } from '../../services/api';
import { mapRunEventsToExecutionSteps } from '../../lib/executionEvents';

export interface InspectorPanelProps {
  selectedNode?: AuraFlowNode;
  projectName?: string | null;
  runDetail?: RunDetail | null;
  focusRunId?: string | null;
  focusContextRunId?: string | null;
  routingData?: RunRoutingDecision[] | null;
  researchData?: ResearchInspectorData | null;
  memories?: MemoryItem[];
  profileMemories?: MemoryItem[] | null;
  memoryNextCursor?: string | null;
  memoryPageLoading?: boolean;
  memoryPageError?: string | null;
  onLoadMoreMemories?: () => Promise<void>;
  profileMemoryNextCursor?: string | null;
  profileMemoryLoading?: boolean;
  profileMemoryError?: string | null;
  onLoadProfileMemories?: () => Promise<void>;
  onLoadMoreProfileMemories?: () => Promise<void>;
  onSetMemoryActive?: (memory: MemoryItem, isActive: boolean) => Promise<void>;
  onEditProjectMemory?: (memory: MemoryItem, content: string) => Promise<MemoryItem>;
  onOpenSourceChat?: (sessionId: string) => void;
  onOpenSourceRun?: (runId: string) => void;
  onClose: () => void;
  onContextSelect?: (nodeId: string) => void;
}

export type InspectorTab = 'execution' | 'research' | 'memory' | 'context' | 'capabilities' | 'object';

const tabs: { id: InspectorTab; label: string; icon: any }[] = [
  { id: 'execution', label: 'Execution', icon: Braces },
  { id: 'research', label: 'Research', icon: Search },
  { id: 'memory', label: 'Memory', icon: Database },
  { id: 'context', label: 'Context', icon: Network },
  { id: 'capabilities', label: 'Capabilities', icon: Network },
  { id: 'object', label: 'Object', icon: Box },
];

const memoryMetadataStringList = (value: unknown): string[] => (
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : []
);

const executionEventLabels: Record<string, string> = {
  routing_profile_resolved: 'Model settings applied',
  model_selected: 'Model selected',
  reasoning_effort_selected: 'Reasoning selected',
  fallback_considered: 'Checking another available model',
  fallback_blocked: 'Model needs your approval',
  model_called: 'Model response requested',
  model_response_received: 'Model response received',
  model_invocation: 'Provider diagnostics',
};
const modelDecisionEvents = new Set(Object.keys(executionEventLabels));

type MemoryTier = 'profile' | 'project' | 'semantic' | 'episode';

const memoryIdsForTier = (payload: Record<string, unknown> | undefined, tier: MemoryTier): string[] => {
  const raw = payload?.[`${tier}_memory_ids`];
  if (tier === 'profile' && raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return [...new Set(Object.values(raw).filter((value): value is string => typeof value === 'string' && value.length > 0))];
  }
  if (tier === 'semantic' && Array.isArray(raw)) {
    return [...new Set(raw.flatMap((group) => Array.isArray(group) ? group : [group]).filter((value): value is string => typeof value === 'string' && value.length > 0))];
  }
  return Array.isArray(raw)
    ? [...new Set(raw.filter((value): value is string => typeof value === 'string' && value.length > 0))]
    : [];
};

function MemoryProvenance({ memory, onOpenSourceChat, onOpenSourceRun }: { memory: MemoryItem; onOpenSourceChat?: (sessionId: string) => void; onOpenSourceRun?: (runId: string) => void }) {
  const metadata = memory.metadata_json ?? {};
  const claims = memoryMetadataStringList(metadata.claim_ids);
  const evidence = memoryMetadataStringList(metadata.evidence_ids);
  const sources = memoryMetadataStringList(metadata.source_references);
  const origin = metadata.created_by === 'research_specialist'
    ? 'Research Specialist finding'
    : metadata.edited_by === 'user'
      ? 'User correction'
    : metadata.explicit === true
      ? 'Explicit remember request'
      : metadata.source_run_id || metadata.source_session_id
        ? 'Saved from a conversation'
        : 'Stored memory';

  return (
    <div id={`memory-provenance-${memory.id}`} className="inspector-event-item" style={{ marginTop: 8 }}>
      <div className="inspector-row"><span>Origin</span><strong>{origin}</strong></div>
      {metadata.privacy_policy ? <div className="inspector-row"><span>Privacy</span><strong>{String(metadata.privacy_policy)}</strong></div> : null}
      {typeof metadata.source_session_id === 'string' ? <div className="inspector-row"><span>Source chat</span><code>{metadata.source_session_id}</code></div> : null}
      {typeof metadata.source_session_id === 'string' && onOpenSourceChat ? (
        <button className="secondary-button" type="button" onClick={() => onOpenSourceChat(metadata.source_session_id)} style={{ marginTop: 6, fontSize: 10 }}>
          Open source chat
        </button>
      ) : null}
      {typeof metadata.source_run_id === 'string' ? <div className="inspector-row"><span>Source run</span><code>{metadata.source_run_id}</code></div> : null}
      {typeof metadata.source_run_id === 'string' && onOpenSourceRun ? (
        <button className="secondary-button" type="button" onClick={() => onOpenSourceRun(metadata.source_run_id)} style={{ marginTop: 6, fontSize: 10 }}>
          Open source run
        </button>
      ) : null}
      {claims.length ? <div className="inspector-row"><span>Validated claims</span><strong>{claims.join(', ')}</strong></div> : null}
      {evidence.length ? <div className="inspector-row"><span>Evidence records</span><strong>{evidence.join(', ')}</strong></div> : null}
      {sources.length ? <div className="inspector-row"><span>Sources</span><strong>{sources.join(', ')}</strong></div> : null}
      {memory.supersedes_id ? <div className="inspector-row"><span>Supersedes</span><code>{memory.supersedes_id}</code></div> : null}
      {memory.superseded_by_id ? <div className="inspector-row"><span>Replaced by</span><code>{memory.superseded_by_id}</code></div> : null}
    </div>
  );
}

export function InspectorPanel({
  selectedNode,
  projectName,
  runDetail,
  focusRunId,
  focusContextRunId,
  routingData,
  researchData,
  memories = [],
  profileMemories,
  memoryNextCursor,
  memoryPageLoading = false,
  memoryPageError,
  onLoadMoreMemories,
  profileMemoryNextCursor,
  profileMemoryLoading = false,
  profileMemoryError,
  onLoadProfileMemories,
  onLoadMoreProfileMemories,
  onSetMemoryActive,
  onEditProjectMemory,
  onOpenSourceChat,
  onOpenSourceRun,
  onClose,
  onContextSelect,
}: InspectorPanelProps) {
  const [tab, setTab] = useState<InspectorTab>('execution');
  const [memoryScope, setMemoryScope] = useState<'project' | 'profile'>('project');
  const [expandedEvents, setExpandedEvents] = useState<Record<string, boolean>>({});
  const [expandedEvidence, setExpandedEvidence] = useState<Record<string, boolean>>({});
  const [expandedMemoryProvenance, setExpandedMemoryProvenance] = useState<Record<string, boolean>>({});
  const [capabilityProviders, setCapabilityProviders] = useState<CapabilityProviderMetadata[]>([]);
  const [capabilityState, setCapabilityState] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle');
  const [capabilityError, setCapabilityError] = useState<string | null>(null);
  const [capabilityRefreshError, setCapabilityRefreshError] = useState<string | null>(null);
  const [refreshingCapabilityId, setRefreshingCapabilityId] = useState<string | null>(null);
  const [updatingMemoryId, setUpdatingMemoryId] = useState<string | null>(null);
  const [editingMemoryId, setEditingMemoryId] = useState<string | null>(null);
  const [memoryDraftContent, setMemoryDraftContent] = useState('');
  const [memoryActionError, setMemoryActionError] = useState<string | null>(null);
  const [memoryReviewError, setMemoryReviewError] = useState<string | null>(null);
  const [loadingReviewMemoryId, setLoadingReviewMemoryId] = useState<string | null>(null);
  const [reviewedMemories, setReviewedMemories] = useState<MemoryItem[]>([]);

  useEffect(() => {
    if (focusRunId && runDetail?.id === focusRunId) setTab('execution');
  }, [focusRunId, runDetail?.id]);

  useEffect(() => {
    if (focusContextRunId && runDetail?.id === focusContextRunId) setTab('context');
  }, [focusContextRunId, runDetail?.id]);

  const updateMemoryStatus = async (memory: MemoryItem, isActive: boolean) => {
    if (!onSetMemoryActive) return;
    setUpdatingMemoryId(memory.id);
    setMemoryActionError(null);
    try {
      await onSetMemoryActive(memory, isActive);
    } catch (error) {
      setMemoryActionError(error instanceof Error ? error.message : 'Could not update this memory.');
    } finally {
      setUpdatingMemoryId(null);
    }
  };

  const saveProjectMemoryEdit = async (memory: MemoryItem) => {
    if (!onEditProjectMemory) return;
    setUpdatingMemoryId(memory.id);
    setMemoryActionError(null);
    try {
      await onEditProjectMemory(memory, memoryDraftContent);
      setEditingMemoryId(null);
      setMemoryDraftContent('');
    } catch (error) {
      setMemoryActionError(error instanceof Error ? error.message : 'Could not save this memory correction.');
    } finally {
      setUpdatingMemoryId(null);
    }
  };

  const toggleEvent = (id: string) => {
    setExpandedEvents((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const toggleMemoryProvenance = (id: string) => {
    setExpandedMemoryProvenance((previous) => ({ ...previous, [id]: !previous[id] }));
  };

  const reviewUsedMemory = async (id: string, tier: MemoryTier) => {
    let memory = availableMemoriesById.get(id);
    if (!memory) {
      setLoadingReviewMemoryId(id);
      setMemoryReviewError(null);
      try {
        memory = tier === 'profile'
          ? await api.fetchProfileMemoryById(id)
          : await api.fetchMemoryById(id, projectName ?? undefined, runDetail?.session_id);
        setReviewedMemories((current) => current.some((item) => item.id === memory?.id) ? current : [...current, memory!]);
      } catch (error) {
        setMemoryReviewError(error instanceof Error ? error.message : 'Could not load this saved memory.');
        setLoadingReviewMemoryId(null);
        setTab('memory');
        return;
      }
      setLoadingReviewMemoryId(null);
    }
    const targetScope = memory.memory_type === 'profile' || tier === 'profile' ? 'profile' : 'project';
    setMemoryScope(targetScope);
    setExpandedMemoryProvenance((previous) => ({ ...previous, [id]: true }));
    if (targetScope === 'profile' && profileMemories == null) void onLoadProfileMemories?.();
    setTab('memory');
  };

  const loadCapabilityProviders = async () => {
    setCapabilityState('loading');
    setCapabilityError(null);
    try {
      const inventory = await api.fetchCapabilityProviders();
      setCapabilityProviders(inventory.providers);
      setCapabilityState('loaded');
    } catch {
      setCapabilityError('Provider inventory is unavailable. Check the Kuractus connection and retry.');
      setCapabilityState('error');
    }
  };

  const refreshCapabilityProvider = async (providerId: string) => {
    setRefreshingCapabilityId(providerId);
    setCapabilityRefreshError(null);
    try {
      const updated = await api.refreshCapabilityProvider(providerId);
      setCapabilityProviders((current) => current.map((provider) => (
        provider.provider_id === updated.provider_id ? updated : provider
      )));
    } catch {
      setCapabilityRefreshError('Could not refresh this provider. Check the Kuractus connection and retry.');
    } finally {
      setRefreshingCapabilityId(null);
    }
  };

  const toggleEvidence = (id: string) => {
    setExpandedEvidence((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const detailContextEvent = runDetail?.events?.filter((event) => event.event_type === 'context_package_compiled').at(-1)
    ?? runDetail?.events?.filter((event) => event.event_type === 'context_compiled').at(-1);
  const modelResponseEvents = runDetail?.events?.filter((event) => event.event_type === 'model_response_received') ?? [];
  const providerPromptTokens = modelResponseEvents.reduce((sum, event) => sum + (typeof event.payload.prompt_tokens === 'number' ? event.payload.prompt_tokens : 0), 0);
  const providerCompletionTokens = modelResponseEvents.reduce((sum, event) => sum + (typeof event.payload.completion_tokens === 'number' ? event.payload.completion_tokens : 0), 0);
  const providerTotalTokens = modelResponseEvents.reduce((sum, event) => sum + (typeof event.payload.total_tokens === 'number' ? event.payload.total_tokens : 0), 0);
  const modelDurationMs = modelResponseEvents.reduce((sum, event) => sum + (typeof event.payload.duration_ms === 'number' ? event.payload.duration_ms : 0), 0);
  const estimatedPromptTokens = runDetail?.events?.filter((event) => event.event_type === 'model_called').reduce((sum, event) => sum + (typeof event.payload.estimated_input_tokens === 'number' ? event.payload.estimated_input_tokens : 0), 0) ?? 0;
  const runStartedAt = runDetail ? Date.parse(runDetail.created_at) : Number.NaN;
  const runEndedAt = runDetail ? Date.parse(runDetail.status === 'running' ? new Date().toISOString() : runDetail.updated_at) : Number.NaN;
  const runDurationMs = Number.isFinite(runStartedAt) && Number.isFinite(runEndedAt) ? Math.max(0, runEndedAt - runStartedAt) : null;
  const formatDuration = (duration: number | null) => duration == null ? 'Not reported' : duration < 1000 ? `${duration} ms` : `${(duration / 1000).toFixed(1)} s`;
  const detailContextManifest = detailContextEvent?.payload as CompiledContextManifest | undefined;
  const detailContextLoadedEvent = runDetail?.events?.filter((event) => event.event_type === 'context_loaded').at(-1);
  const detailContextLoaded = detailContextLoadedEvent?.payload;
  const memoryTiers: MemoryTier[] = ['profile', 'project', 'semantic', 'episode'];
  const usedMemoryRuns = routingData?.length
    ? routingData.map((decision) => {
      const tierPayload = Object.fromEntries(memoryTiers.map((tier) => [
        `${tier}_memory_ids`, decision.memory_ids_by_tier?.[tier] ?? [],
      ]));
      const payload = decision.run_id === runDetail?.id && detailContextLoaded
        ? { ...tierPayload, ...detailContextLoaded }
        : tierPayload;
      const groups = memoryTiers
        .map((tier) => ({ tier, ids: memoryIdsForTier(payload, tier) }))
        .filter((group) => group.ids.length > 0);
      const privacyById = new Map<string, string>((decision.memory_privacy_sources ?? []).map((source) => [source.memory_id, source.privacy_policy]));
      if (decision.run_id === runDetail?.id && Array.isArray(detailContextLoaded?.memory_privacy_sources)) {
        for (const source of detailContextLoaded.memory_privacy_sources) {
          if (source && typeof source === 'object') {
            const value = source as Record<string, unknown>;
            if (typeof value.memory_id === 'string' && typeof value.privacy_policy === 'string') privacyById.set(value.memory_id, value.privacy_policy);
          }
        }
      }
      return {
        runId: decision.run_id,
        role: String(decision.snapshot.role ?? decision.model_selection?.agent_role ?? 'Run'),
        groups,
        privacyById,
      };
    }).filter((run) => run.groups.length > 0)
    : runDetail ? [{
      runId: runDetail.id,
      role: 'Run',
      groups: memoryTiers.map((tier) => ({ tier, ids: memoryIdsForTier(detailContextLoaded, tier) })).filter((group) => group.ids.length > 0),
      privacyById: new Map<string, string>(),
    }].filter((run) => run.groups.length > 0) : [];
  const availableMemories = [...memories, ...(profileMemories ?? [])];
  const availableMemoriesById = new Map([...availableMemories, ...reviewedMemories].map((memory) => [memory.id, memory]));
  const visibleMemories = [...new Map([
    ...(memoryScope === 'project' ? memories : profileMemories ?? []),
    ...reviewedMemories.filter((memory) => memory.memory_type === 'profile' ? memoryScope === 'profile' : memoryScope === 'project'),
  ].map((memory) => [memory.id, memory])).values()];
  const contextManifestEntries = routingData?.flatMap((decision) => decision.context_manifest ? [{
    runId: decision.run_id,
    role: String(decision.snapshot.role ?? decision.model_selection?.agent_role ?? 'Run'),
    manifest: decision.context_manifest,
  }] : []) ?? [];
  if (!contextManifestEntries.length && detailContextManifest && runDetail) {
    contextManifestEntries.push({ runId: runDetail.id, role: 'Run', manifest: detailContextManifest });
  }
  const contextObjectCount = contextManifestEntries.reduce((count, entry) => count + (
    Array.isArray(entry.manifest.included_objects)
      ? entry.manifest.included_objects.length
      : Array.isArray(entry.manifest.objects)
        ? entry.manifest.objects.filter((item) => typeof item.object_id === 'string' && typeof item.object_type === 'string').length
        : 0
  ), 0);

  return (
    <aside className="inspector-panel" data-testid="inspector-panel">
      <div className="inspector-panel__header">
        <div>
          <span className="eyebrow">INSPECTOR</span>
          <strong>{selectedNode?.data.title ?? runDetail?.session_id ?? 'Live Workspace'}</strong>
        </div>
        <button className="icon-button" type="button" onClick={onClose} aria-label="Close inspector">
          <X size={16} />
        </button>
      </div>

      <div className="inspector-tabs">
        {tabs.map(({ id, label, icon: Icon }) => (
          <button
            className={tab === id ? 'is-active' : ''}
            type="button"
            key={id}
            data-testid={`inspector-tab-${id}`}
            onClick={() => {
              setTab(id);
              if (id === 'memory' && memoryScope === 'profile') void onLoadProfileMemories?.();
              if (id === 'capabilities' && (capabilityState === 'idle' || capabilityState === 'error')) void loadCapabilityProviders();
            }}
          >
            <Icon size={13} />
            <span>{label}</span>
          </button>
        ))}
      </div>

      <div className="inspector-content">
        {tab === 'execution' ? (
          <div data-testid="inspector-execution">
            {runDetail ? (
              <>
                <div className="inspector-kpi">
                  <span>Run ID: {runDetail.id.slice(0, 12)}…</span>
                  <strong>Status: {runDetail.status}</strong>
                  <small>Real Execution Trace · No Chain-of-Thought Exposed</small>
                </div>
                <div style={{ marginTop: 12 }}>
                  <div className="context-blocks__head" style={{ marginBottom: 8 }}>
                    <span>Persisted Events ({runDetail.events?.length ?? 0})</span>
                  </div>
                  {runDetail.events && runDetail.events.length > 0 ? (
                    runDetail.events.map((ev, idx) => {
                      const evKey = ev.id || `event-${idx}`;
                      const isExpanded = Boolean(expandedEvents[evKey]);
                      const sanitizedModelDecision = modelDecisionEvents.has(ev.event_type);
                      const invocation = ev.event_type === 'model_invocation' ? mapRunEventsToExecutionSteps([ev])[0]?.details : null;
                      return (
                        <div key={evKey} className="inspector-event-item" data-testid="run-event-item">
                          <div className="inspector-event-header">
                            <span className="inspector-event-type">{executionEventLabels[ev.event_type] ?? ev.event_type.replace(/_/g, ' ')}</span>
                            <span className="inspector-event-time">
                              {ev.created_at ? new Date(ev.created_at).toLocaleTimeString() : ''}
                            </span>
                          </div>
                          {invocation?.length ? (
                            <details>
                              <summary className="inspector-payload-toggle">View provider details</summary>
                              <dl className="inspector-provider-details">
                                {invocation.map((item) => <div className="inspector-row" key={item.label}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}
                              </dl>
                            </details>
                          ) : null}
                          {ev.payload && Object.keys(ev.payload).length > 0 && !sanitizedModelDecision ? (
                            <>
                              <button
                                type="button"
                                className="inspector-payload-toggle"
                                onClick={() => toggleEvent(evKey)}
                              >
                                {isExpanded ? '▾ Hide details' : '▸ View operational details'}
                              </button>
                              {isExpanded ? (
                                <pre className="inspector-event-payload">
                                  {JSON.stringify(ev.payload, null, 2)}
                                </pre>
                              ) : null}
                            </>
                          ) : null}
                        </div>
                      );
                    })
                  ) : (
                    <div style={{ color: '#85827c', fontSize: 11 }}>No events recorded for this run.</div>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="inspector-kpi">
                  <span>Last execution</span>
                  <strong>{selectedNode?.data.chip ?? 'Research · 8 sources'}</strong>
                  <small>No hidden chain-of-thought is displayed.</small>
                </div>
                <InspectorGroup
                  title="Operational trace"
                  rows={[
                    ['Router', 'done'],
                    ['GitNexus', 'done'],
                    ['Files read', '3'],
                    ['pytest', '42 passed'],
                  ]}
                />
              </>
            )}
          </div>
        ) : null}

        {tab === 'research' ? (
          <div data-testid="inspector-research">
            {researchData ? (
              <>
                <div className="inspector-kpi">
                  <span>Research Specialist</span>
                  <strong>Status: {researchData.status}</strong>
                  {researchData.child_run_id ? (
                    <small>Child Run: {researchData.child_run_id.slice(0, 10)}…</small>
                  ) : null}
                </div>

                {researchData.goal ? (
                  <InspectorGroup
                    title="Goal"
                    rows={[
                      ['Query', researchData.goal.user_query || '—'],
                      ['Project', researchData.goal.project_name || '—'],
                    ]}
                  />
                ) : null}

                <div style={{ marginTop: 12 }}>
                  <div className="context-blocks__head" style={{ marginBottom: 6 }}>
                    <span>Queries ({researchData.queries?.length ?? 0})</span>
                  </div>
                  {researchData.queries?.map((q, idx) => (
                    <div key={q.query_id || idx} className="inspector-event-item">
                      <div className="inspector-event-header">
                        <span className="inspector-event-type">{q.query_text}</span>
                        <span className="inspector-event-time">
                          {q.results_count !== undefined ? `${q.results_count} results` : ''}
                        </span>
                      </div>
                      <small style={{ color: '#85827c', fontSize: 10 }}>
                        type: {q.search_type || 'default'} · iter: {q.iteration ?? 1}
                      </small>
                    </div>
                  ))}
                </div>

                <div style={{ marginTop: 12 }}>
                  <div className="context-blocks__head" style={{ marginBottom: 6 }}>
                    <span>Sources ({researchData.sources?.length ?? 0})</span>
                  </div>
                  {researchData.sources?.map((s, idx) => (
                    <div key={s.source_id || idx} className="inspector-event-item">
                      <div className="inspector-event-header">
                        <strong style={{ fontSize: 11, color: '#d0ccc3' }}>{s.title}</strong>
                        <span className="inspector-event-time">{s.year || ''}</span>
                      </div>
                      <small style={{ color: '#85827c', fontSize: 10 }}>
                        {s.canonical_id} {s.authors ? `· ${s.authors.join(', ')}` : ''}
                      </small>
                    </div>
                  ))}
                </div>

                <div style={{ marginTop: 12 }}>
                  <div className="context-blocks__head" style={{ marginBottom: 6 }}>
                    <span>Evidence ({researchData.evidence?.length ?? 0})</span>
                  </div>
                  {researchData.evidence?.map((ev, idx) => {
                    const isExp = Boolean(expandedEvidence[ev.evidence_id || String(idx)]);
                    return (
                      <div key={ev.evidence_id || idx} className="inspector-event-item">
                        <div className="inspector-event-header">
                          <span style={{ fontSize: 11, color: '#b1aea7' }}>
                            {ev.source_title || 'Evidence snippet'}
                          </span>
                          {ev.confidence !== undefined ? (
                            <span className="inspector-event-time">
                              {(ev.confidence * 100).toFixed(0)}% conf
                            </span>
                          ) : null}
                        </div>
                        <p style={{ margin: '4px 0', fontSize: 11, color: '#d0ccc3' }}>
                          {isExp
                            ? ev.extracted_text
                            : ev.extracted_text.length > 90
                            ? `${ev.extracted_text.slice(0, 90)}…`
                            : ev.extracted_text}
                        </p>
                        {ev.extracted_text.length > 90 ? (
                          <button
                            type="button"
                            className="inspector-payload-toggle"
                            onClick={() => toggleEvidence(ev.evidence_id || String(idx))}
                          >
                            {isExp ? 'Show less' : 'Show full snippet'}
                          </button>
                        ) : null}
                      </div>
                    );
                  })}
                </div>

                <div style={{ marginTop: 12 }}>
                  <div className="context-blocks__head" style={{ marginBottom: 6 }}>
                    <span>Claims ({researchData.claims?.length ?? 0})</span>
                  </div>
                  {researchData.claims?.map((cl, idx) => (
                    <div key={cl.claim_id || idx} className="inspector-event-item">
                      <div className="inspector-event-header">
                        <span style={{ fontSize: 11, fontWeight: 600, color: '#f2f0eb' }}>
                          {cl.claim_type}
                        </span>
                        <span className="inspector-event-time">
                          {cl.evidence_ids?.length ?? 0} citations
                        </span>
                      </div>
                      <p style={{ margin: '3px 0 0', fontSize: 11, color: '#b1aea7' }}>
                        {cl.claim_text}
                      </p>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div style={{ color: '#85827c', fontSize: 11.5, padding: 12 }}>
                No active Research Specialist execution data for this session.
              </div>
            )}
          </div>
        ) : null}

        {tab === 'memory' ? (
          <div data-testid="inspector-memory">
            <div className="inspector-kpi">
              <span>{memoryScope === 'project' ? 'Project Memory' : 'Personal Profile Memory'}</span>
              <strong>Showing {visibleMemories.length} item{visibleMemories.length === 1 ? '' : 's'}</strong>
              <small>{memoryScope === 'project' ? 'Used inside this project' : 'Used across projects'} · persisted memory</small>
            </div>
            {memoryReviewError ? <div role="alert" style={{ color: '#c88b7f', fontSize: 10, padding: '4px 12px' }}>{memoryReviewError}</div> : null}
            <div className="inspector-tabs" style={{ marginTop: 10 }} role="group" aria-label="Memory scope">
              <button type="button" className={memoryScope === 'project' ? 'is-active' : ''} onClick={() => setMemoryScope('project')}>Project</button>
              <button type="button" className={memoryScope === 'profile' ? 'is-active' : ''} onClick={() => {
                setMemoryScope('profile');
                void onLoadProfileMemories?.();
            }}>Personal profile</button>
            </div>
            <div style={{ marginTop: 12 }}>
              {visibleMemories.length > 0 ? (
                visibleMemories.map((m) => (
                  <div key={m.id} className="inspector-event-item" data-testid="memory-item">
                    <div className="inspector-event-header">
                      <strong style={{ fontSize: 11.5, color: '#d0ccc3' }}>{m.key}</strong>
                      <span className={`risk-badge ${m.is_active ? 'risk-low' : ''}`} style={{ fontSize: 9 }}>
                        {m.memory_type}{m.is_active ? '' : ' · archived'}
                      </span>
                    </div>
                    <p style={{ margin: '4px 0 0', fontSize: 11, color: '#d0ccc3' }}>{m.content}</p>
                    {editingMemoryId === m.id ? (
                      <div style={{ marginTop: 8 }}>
                        <label htmlFor={`memory-edit-${m.id}`} style={{ display: 'block', fontSize: 10, marginBottom: 4 }}>Correct this project memory</label>
                        <textarea
                          id={`memory-edit-${m.id}`}
                          value={memoryDraftContent}
                          maxLength={12_000}
                          onChange={(event) => setMemoryDraftContent(event.target.value)}
                          rows={4}
                          style={{ width: '100%', resize: 'vertical' }}
                        />
                        <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                          <button
                            className="secondary-button"
                            type="button"
                            disabled={!memoryDraftContent.trim() || memoryDraftContent === m.content || updatingMemoryId === m.id}
                            onClick={() => { void saveProjectMemoryEdit(m); }}
                          >
                            {updatingMemoryId === m.id ? 'Saving…' : 'Save correction'}
                          </button>
                          <button className="secondary-button" type="button" onClick={() => { setEditingMemoryId(null); setMemoryDraftContent(''); }}>Cancel</button>
                        </div>
                      </div>
                    ) : null}
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 4 }}>
                      <small style={{ color: '#85827c', fontSize: 10 }}>
                        Confidence: {(m.confidence * 100).toFixed(0)}%
                      </small>
                      <small style={{ color: '#85827c', fontSize: 10 }}>
                        {m.created_at ? new Date(m.created_at).toLocaleDateString() : ''}
                      </small>
                    </div>
                    <button
                      className="secondary-button"
                      type="button"
                      aria-expanded={Boolean(expandedMemoryProvenance[m.id])}
                      aria-controls={`memory-provenance-${m.id}`}
                      onClick={() => toggleMemoryProvenance(m.id)}
                      style={{ marginTop: 8, fontSize: 10 }}
                    >
                      {expandedMemoryProvenance[m.id] ? 'Hide provenance' : 'Why Kuractus remembers this'}
                    </button>
                    {expandedMemoryProvenance[m.id] ? <MemoryProvenance memory={m} onOpenSourceChat={onOpenSourceChat} onOpenSourceRun={onOpenSourceRun} /> : null}
                    {memoryScope === 'project' && m.memory_type === 'project' && m.is_active && onEditProjectMemory ? (
                      <button
                        className="secondary-button"
                        type="button"
                        disabled={updatingMemoryId === m.id}
                        onClick={() => { setEditingMemoryId(m.id); setMemoryDraftContent(m.content); setMemoryActionError(null); }}
                        style={{ marginTop: 8, fontSize: 10 }}
                      >
                        Edit memory
                      </button>
                    ) : null}
                    {(m.memory_type === 'project' || m.memory_type === 'profile') && onSetMemoryActive ? (
                      <button
                        className="secondary-button"
                        type="button"
                        disabled={updatingMemoryId === m.id}
                        onClick={() => { void updateMemoryStatus(m, !m.is_active); }}
                        style={{ marginTop: 8, fontSize: 10 }}
                      >
                        {updatingMemoryId === m.id ? 'Saving…' : m.is_active ? 'Deactivate memory' : 'Restore memory'}
                      </button>
                    ) : null}
                  </div>
                ))
              ) : (
                <div style={{ color: '#85827c', fontSize: 11.5, padding: 12 }}>
                  {memoryScope === 'project'
                    ? memoryPageLoading ? 'Loading project memories…' : 'No memories stored for this project yet.'
                    : profileMemoryError ? 'Could not load personal memories.'
                      : profileMemories == null || profileMemoryLoading ? 'Loading personal memories…' : 'No personal profile memories saved yet.'}
                </div>
              )}
              {memoryScope === 'project' && memoryPageError ? <div role="alert" style={{ color: '#c88b7f', fontSize: 10, padding: '4px 12px' }}>{memoryPageError}</div> : null}
              {memoryScope === 'profile' && profileMemoryError ? <div role="alert" style={{ color: '#c88b7f', fontSize: 10, padding: '4px 12px' }}>{profileMemoryError}</div> : null}
              {memoryActionError ? <div role="alert" style={{ color: '#c88b7f', fontSize: 10, padding: '4px 12px' }}>{memoryActionError}</div> : null}
              {(memoryScope === 'project' ? memoryNextCursor || memoryPageError : profileMemoryNextCursor || profileMemoryError) ? (
                <button
                  className="secondary-button"
                  type="button"
                  disabled={memoryScope === 'project' ? memoryPageLoading : profileMemoryLoading}
                  onClick={() => { void (memoryScope === 'project' ? onLoadMoreMemories?.() : onLoadMoreProfileMemories?.()); }}
                  style={{ margin: '8px 12px', fontSize: 10 }}
                >
                  {memoryScope === 'project'
                    ? memoryPageLoading ? 'Loading…' : memoryPageError ? (memoryNextCursor ? 'Retry loading older memories' : 'Retry loading memories') : 'Load older memories'
                    : profileMemoryLoading ? 'Loading…' : profileMemoryError ? (profileMemoryNextCursor ? 'Retry loading older memories' : 'Retry loading memories') : 'Load older memories'}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {tab === 'context' ? (
          <>
            <div className="inspector-run-metrics" aria-label="Run metrics">
              <div><span>Elapsed run time</span><strong>{formatDuration(runDurationMs)}</strong><small>Includes queue and approval wait time</small></div>
              <div><span>Model call time</span><strong>{formatDuration(modelResponseEvents.length ? modelDurationMs : null)}</strong><small>Sum of recorded provider calls</small></div>
              <div><span>Provider tokens</span><strong>{providerTotalTokens ? `${providerTotalTokens.toLocaleString()} total` : 'Not reported'}</strong><small>{providerTotalTokens ? `${providerPromptTokens.toLocaleString()} input · ${providerCompletionTokens.toLocaleString()} output` : 'This provider did not report usage'}</small></div>
              <div><span>Estimated input</span><strong>{estimatedPromptTokens ? `${estimatedPromptTokens.toLocaleString()} tokens` : 'Not reported'}</strong><small>Pre-call context estimate</small></div>
            </div>
            <div className="inspector-kpi inspector-kpi--context">
              <span>Context budget</span>
              <strong>{contextManifestEntries.length ? `${contextObjectCount} included item${contextObjectCount === 1 ? '' : 's'}` : 'Not recorded'}</strong>
              <small>{contextObjectCount} included item{contextObjectCount === 1 ? '' : 's'} across the run tree</small>
              <small>{contextManifestEntries.length} compiled manifests</small>
              <small>{contextObjectCount} compiled objects across the run tree</small>
            </div>
            <section className="inspector-group" data-testid="run-memory-provenance">
              <h4>Saved memories used</h4>
              {usedMemoryRuns.length ? usedMemoryRuns.map(({ runId, role, groups, privacyById }) => (
                <div className="inspector-group" key={`memories-${runId}`}>
                  <h4>{role} · {runId.slice(0, 12)}</h4>
                  {groups.map(({ tier, ids }) => (
                    <div className="context-blocks" key={`${runId}-${tier}`}>
                      <div className="context-blocks__head"><span>{tier[0].toUpperCase() + tier.slice(1)} memory</span><small>{ids.length}</small></div>
                      {ids.map((id) => {
                        const memory = availableMemoriesById.get(id);
                        const privacy = privacyById.get(id);
                        return <button
                          className="context-block"
                          type="button"
                          key={`${tier}-${id}`}
                          disabled={(!memory && tier !== 'profile' && !projectName && !runDetail?.session_id) || loadingReviewMemoryId === id}
                          onClick={() => { void reviewUsedMemory(id, tier); }}
                          aria-label={`${loadingReviewMemoryId === id ? 'Loading memory' : 'Review memory'} ${memory?.key ?? id}`}
                        >
                          <span className="context-block__copy">
                            <strong>{memory?.key ?? id}</strong>
                            <small>{memory ? `${memory.memory_type.replace(/_/g, ' ')} · ${id}` : loadingReviewMemoryId === id ? 'Loading saved memory…' : id}{privacy ? ` · ${privacy.replace(/_/g, ' ')}` : ''}</small>
                          </span>
                        </button>;
                      })}
                    </div>
                  ))}
                </div>
              )) : <div className="inspector-empty">No saved memory IDs were recorded for this run tree.</div>}
              {memoryReviewError ? <div role="alert" style={{ color: '#c88b7f', fontSize: 10, padding: '4px 0' }}>{memoryReviewError}</div> : null}
            </section>
            {contextManifestEntries.length ? contextManifestEntries.map(({ runId, role, manifest }) => {
              const objects = Array.isArray(manifest.objects)
                ? manifest.objects.filter((item) => typeof item.object_id === 'string' && typeof item.object_type === 'string')
                : [];
              const includedItems: ContextIncludedItem[] = Array.isArray(manifest.included_objects)
                ? manifest.included_objects
                : objects.map((item) => ({
                  item_id: item.object_id,
                  source_type: item.object_type,
                  object_id: item.object_id,
                  source_object_ids: item.source_object_ids,
                  selected_by_user: item.selected_by_user,
                  priority_class: item.selected_by_user ? 'explicit_selection' : 'project_memory',
                }));
              const budget = manifest.budget;
              const requirements = [
                ...(Array.isArray(manifest.required_capabilities) ? manifest.required_capabilities : []),
                ...Object.entries(manifest.capability_requirements ?? {})
                  .filter(([, required]) => required === true)
                  .map(([key]) => key.replace(/^requires_/, '').replace(/_/g, ' ')),
              ];
              return <section className="inspector-group" key={runId}>
                <h4>{role} · {runId.slice(0, 12)}</h4>
                <div className="inspector-row"><span>Context used</span><strong>{typeof budget?.estimated_context_tokens === 'number' ? `${budget.estimated_context_tokens.toLocaleString()} / ${(budget.available_context_tokens ?? 0).toLocaleString()} tokens` : typeof manifest.estimated_tokens === 'number' ? `${manifest.estimated_tokens.toLocaleString()} tokens` : 'Unknown'}</strong></div>
                {budget ? <div className="inspector-row"><span>Model window</span><strong>{budget.model_context_window != null ? `${budget.model_context_window.toLocaleString()} tokens` : `Unknown · using ${budget.effective_context_window?.toLocaleString() ?? 'conservative'} token cap`}</strong></div> : null}
                {typeof manifest.candidate_count === 'number' ? <div className="inspector-row"><span>Selection</span><strong>{manifest.included_item_count ?? includedItems.length} included · {manifest.excluded_item_count ?? manifest.exclusions?.length ?? 0} excluded · {manifest.candidate_count} candidates</strong></div> : null}
                <div className="inspector-row"><span>Privacy</span><strong>{manifest.privacy_requirement ?? 'Unclassified'}</strong></div>
                {manifest.privacy_sources?.length ? <div className="inspector-row"><span>Privacy sources</span><strong>{manifest.privacy_sources.map((source) => `${source.object_id} · ${source.privacy_policy}`).join(' | ')}</strong></div> : null}
                {typeof manifest.character_count === 'number' ? <div className="inspector-row"><span>Compiled size</span><strong>{manifest.character_count.toLocaleString()} characters</strong></div> : null}
                {requirements.length ? <div className="inspector-row"><span>Requirements</span><strong>{[...new Set(requirements)].join(' · ')}</strong></div> : null}
                {budget ? <details className="inspector-context-details">
                  <summary>Budget reservations · {budget.tokenizer ?? 'token estimator'}</summary>
                  <div className="inspector-row"><span>System / tools</span><strong>{(budget.system_tokens ?? 0).toLocaleString()} / {(budget.tool_tokens ?? 0).toLocaleString()}</strong></div>
                  <div className="inspector-row"><span>User / conversation</span><strong>{(budget.user_tokens ?? 0).toLocaleString()} / {(budget.conversation_tokens ?? 0).toLocaleString()}</strong></div>
                  <div className="inspector-row"><span>Output / safety</span><strong>{(budget.reserved_output_tokens ?? 0).toLocaleString()} / {(budget.safety_margin_tokens ?? 0).toLocaleString()}</strong></div>
                  <div className="inspector-row"><span>Remaining context</span><strong>{(budget.remaining_context_tokens ?? 0).toLocaleString()} tokens</strong></div>
                </details> : null}
                <div className="context-blocks">
                  <div className="context-blocks__head">
                    <span>Included context</span>
                    <small>source · priority · size</small>
                  </div>
                  {includedItems.map((item) => <button
                    className="context-block"
                    type="button"
                    key={item.item_id}
                    disabled={!item.object_id || !onContextSelect}
                    onClick={() => item.object_id && onContextSelect?.(item.object_id)}
                  >
                    <span className="context-block__icon"><NotebookPen size={14} /></span>
                    <span className="context-block__copy">
                      <span className="context-block__meta">
                        <small>{item.source_type.replace(/_/g, ' ')}</small>
                        <em>{item.priority_class?.replace(/_/g, ' ') ?? 'included'}</em>
                      </span>
                      <strong>{item.object_id ?? item.source_id ?? item.item_id}</strong>
                      <small>{(item.estimated_tokens ?? 0).toLocaleString()} tokens · score {manifest.scores?.[item.item_id]?.weighted_total?.toFixed(2) ?? '—'}</small>
                      {item.source_object_ids?.length ? <small>Provenance links: {item.source_object_ids.join(', ')}</small> : null}
                      {item.selected_sections || objects.find((object) => object.object_id === item.object_id)?.selected_sections ? <small>Bridge sections: {Object.entries(item.selected_sections ?? objects.find((object) => object.object_id === item.object_id)?.selected_sections ?? {}).filter(([, selected]) => selected === true).map(([section]) => section).join(', ') || 'none selected'}</small> : null}
                    </span>
                  </button>)}
                  {!includedItems.length ? <div className="inspector-empty">No context items were included for this model call.</div> : null}
                </div>
                {manifest.exclusions?.length ? <div className="context-blocks">
                  <div className="context-blocks__head"><span>Excluded candidates</span><small>{manifest.exclusions.length}</small></div>
                  {manifest.exclusions.map((item) => <div className="context-block" key={`${item.item_id}-${item.reason}`}>
                    <span className="context-block__copy"><strong>{item.item_id}</strong><small>{item.reason.replace(/_/g, ' ')}</small></span>
                  </div>)}
                </div> : null}
                {manifest.transformations?.length ? <div className="context-blocks">
                  <div className="context-blocks__head"><span>Transformations</span><small>{manifest.transformations.length}</small></div>
                  {manifest.transformations.map((item) => <div className="context-block" key={`${item.item_id}-${item.transformation}`}>
                    <span className="context-block__copy"><strong>{item.transformation.replace(/_/g, ' ')}</strong><small>{item.item_id} · {item.original_tokens} → {item.final_tokens} tokens</small></span>
                  </div>)}
                </div> : null}
              </section>;
            }) : <div className="inspector-empty">No compiled context manifest is recorded for this run.</div>}
          </>
        ) : null}

        {tab === 'capabilities' ? (
          <div data-testid="inspector-capabilities">
            <div className="inspector-kpi">
              <span>Capability providers</span>
              <strong>{capabilityProviders.length} registered</strong>
              <small>Sanitized runtime inventory · refresh checks tool discovery only</small>
            </div>
            {capabilityState === 'loading' ? <div className="inspector-empty">Loading provider inventory…</div> : null}
            {capabilityError ? <div className="inspector-empty" role="alert">{capabilityError}<button type="button" onClick={() => void loadCapabilityProviders()}>Retry</button></div> : null}
            {capabilityRefreshError ? <div className="inspector-empty" role="alert">{capabilityRefreshError}</div> : null}
            {capabilityState === 'loaded' && capabilityProviders.length === 0 ? <div className="inspector-empty">No capability providers are registered.</div> : null}
            {capabilityProviders.map((provider) => (
              <section className="inspector-group" key={provider.provider_id}>
                <h4>{provider.name}</h4>
                {provider.provider_id.startsWith('mcp.') && provider.enabled ? (
                  <button
                    type="button"
                    onClick={() => void refreshCapabilityProvider(provider.provider_id)}
                    disabled={refreshingCapabilityId !== null}
                    aria-label={`Refresh health for ${provider.name}`}
                  >
                    <RefreshCw size={12} /> {refreshingCapabilityId === provider.provider_id ? 'Checking…' : 'Refresh health'}
                  </button>
                ) : null}
                <div className="inspector-row"><span>Provider ID</span><strong>{provider.provider_id}</strong></div>
                <div className="inspector-row"><span>Version</span><strong>{provider.version ?? 'Unknown'}</strong></div>
                <div className="inspector-row"><span>Health</span><strong>{provider.health === 'unknown' ? 'Unknown' : formatProviderValue(provider.health)}</strong></div>
                <div className="inspector-row"><span>Enabled</span><strong>{provider.enabled ? 'Yes' : 'No'}</strong></div>
                <div className="inspector-row"><span>Privacy boundary</span><strong>{formatProviderValue(provider.privacy_boundary)}</strong></div>
                <div className="inspector-row"><span>Network</span><strong>{formatProviderValue(provider.network_requirement)}</strong></div>
                <div className="inspector-row"><span>Data touched</span><strong>{formatProviderList(provider.data_touched)}</strong></div>
                <div className="inspector-row"><span>Permissions</span><strong>{formatProviderList(provider.permissions)}</strong></div>
                <div className="inspector-row"><span>Approval</span><strong>{formatProviderValue(provider.approval_requirement)}</strong></div>
                <div className="inspector-row"><span>Health checked</span><strong>{provider.health_checked_at ?? 'Not checked'}</strong></div>
                <div className="inspector-row"><span>Capabilities</span><strong>{formatProviderList(provider.capabilities)}</strong></div>
                <div className="inspector-capability-bindings" aria-label="Configured capability to Kuractus tool mappings">
                  <strong>Configured capability → Kuractus tools</strong>
                  {Object.entries(provider.declared_capability_tools ?? {}).length ? Object.entries(provider.declared_capability_tools).map(([capability, tools]) => (
                    <div className="inspector-capability-binding" key={capability}><span>{capability}</span><strong>{tools.length ? tools.join(' · ') : 'No tools declared'}</strong></div>
                  )) : <span>No capability mappings declared</span>}
                </div>
                <div className="inspector-capability-bindings" aria-label="Verified available capability to Kuractus tool bindings">
                  <strong>Verified available capability → Kuractus tools</strong>
                  {Object.entries(provider.capability_tools ?? {}).length ? Object.entries(provider.capability_tools).map(([capability, tools]) => (
                    <div className="inspector-capability-binding" key={capability}><span>{capability}</span><strong>{tools.length ? tools.join(' · ') : 'No tools available'}</strong></div>
                  )) : <span>No tools verified available</span>}
                </div>
              </section>
            ))}
          </div>
        ) : null}

        {tab === 'object' ? (
          <InspectorGroup
            title="Metadata"
            rows={[
              ['Type', selectedNode?.data.kind ?? 'workspace'],
              ['Branch', selectedNode?.data.branch ?? '—'],
              ['Layer', selectedNode?.data.layer ?? '—'],
              ['Density', selectedNode?.data.density ?? '—'],
            ]}
          />
        ) : null}
      </div>
    </aside>
  );
}

function InspectorGroup({ title, rows }: { title: string; rows: [string, string][] }) {
  return (
    <section className="inspector-group">
      <h4>{title}</h4>
      {rows.map(([label, value]) => (
        <div className="inspector-row" key={label}>
          <span>{label}</span>
          <strong>{value}</strong>
        </div>
      ))}
    </section>
  );
}


function formatProviderValue(value: string | null | undefined): string {
  if (!value || value === 'unknown') return 'Unknown';
  return value.split('_').map((part) => part[0]?.toUpperCase() + part.slice(1)).join(' ');
}

function formatProviderList(values: string[] | null | undefined): string {
  if (values == null) return 'Unknown';
  return values.length ? values.join(' · ') : 'None declared';
}
