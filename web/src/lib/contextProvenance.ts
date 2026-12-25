import type {
  AIProvenanceItem,
  ProjectMemoryType,
  ProjectMemoryUpdateEvent,
  RunEvent,
  UserMemoryType,
  UserMemoryUpdateEvent,
} from '../types';

export interface RoutingProvenanceSummary {
  routeLabel?: string;
  reasoningLabel?: string;
  cachedPromptTokens?: number;
  cacheCreationTokens?: number;
  cacheHitPct?: number;
}

const OBJECT_LABELS: Record<string, string> = {
  context_bridge: 'Context Bridge',
  context_set: 'Context Set',
  conversation_branch: 'Conversation branch',
  manual_note: 'Manual note',
  research_source: 'Research source',
  research_evidence: 'Research evidence',
  research_claim: 'Research claim',
};

export function contextProvenanceFromRunEvents(events: RunEvent[]): AIProvenanceItem[] {
  const manifest = [...events].reverse().find((event) => event.event_type === 'context_compiled')?.payload;
  return contextProvenanceFromManifest(manifest);
}

export function contextProvenanceFromManifest(manifest: Record<string, any> | undefined): AIProvenanceItem[] {
  const objects = manifest?.objects;
  if (!Array.isArray(objects)) return [];

  return objects.flatMap((value, index) => {
    if (!value || typeof value !== 'object') return [];
    const item = value as Record<string, unknown>;
    if (typeof item.object_id !== 'string' || typeof item.object_type !== 'string') return [];

    const objectType = item.object_type;
    const label = OBJECT_LABELS[objectType]
      ?? (objectType.split('_').filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join(' ')
        || 'Workspace object');
    const kind: AIProvenanceItem['kind'] = objectType === 'research_source'
      ? 'source'
      : /artifact|code|execution_result/.test(objectType) ? 'artifact' : 'context';

    return [{
      id: `context-${item.object_id}-${index}`,
      label,
      detail: `${item.selected_by_user === true ? 'Selected' : 'Included through selected context'} · ${item.object_id}`,
      kind,
      nodeId: item.object_id,
    }];
  });
}

export function compiledContextTokenCount(events: RunEvent[]): number | undefined {
  const manifest = [...events].reverse().find((event) => event.event_type === 'context_compiled')?.payload;
  return compiledContextTokenCountFromManifest(manifest);
}

export function compiledContextTokenCountFromManifest(manifest: Record<string, any> | undefined): number | undefined {
  return typeof manifest?.estimated_tokens === 'number' && Number.isFinite(manifest.estimated_tokens)
    ? manifest.estimated_tokens
    : undefined;
}

export function routingSummaryFromRunEvents(events: RunEvent[]): RoutingProvenanceSummary {
  const modelSelection = [...events].reverse().find((event) => event.event_type === 'model_selected')?.payload;
  const reasoningSelection = [...events].reverse().find((event) => event.event_type === 'reasoning_effort_selected')?.payload;
  let promptTokens = 0;
  let cachedPromptTokens = 0;
  let cacheCreationTokens = 0;
  for (const event of events) {
    if (event.event_type !== 'model_response_received') continue;
    const payload = event.payload;
    if (typeof payload?.prompt_tokens === 'number' && Number.isFinite(payload.prompt_tokens) && payload.prompt_tokens > 0) {
      promptTokens += payload.prompt_tokens;
    }
    if (typeof payload?.cached_prompt_tokens === 'number' && Number.isFinite(payload.cached_prompt_tokens) && payload.cached_prompt_tokens > 0) {
      cachedPromptTokens += payload.cached_prompt_tokens;
    }
    if (typeof payload?.cache_creation_tokens === 'number' && Number.isFinite(payload.cache_creation_tokens) && payload.cache_creation_tokens > 0) {
      cacheCreationTokens += payload.cache_creation_tokens;
    }
  }
  return routingSummaryFromProvenance({
    provider: modelSelection?.provider,
    model: modelSelection?.model,
    reasoning_effort: reasoningSelection?.selected_effort,
    ...(promptTokens > 0 ? { prompt_tokens: promptTokens } : {}),
    ...(cachedPromptTokens > 0 ? { cached_prompt_tokens: cachedPromptTokens } : {}),
    ...(cacheCreationTokens > 0 ? { cache_creation_tokens: cacheCreationTokens } : {}),
  });
}

export function routingSummaryFromProvenance(provenance: Record<string, any> | undefined): RoutingProvenanceSummary {
  const provider = typeof provenance?.provider === 'string' ? provenance.provider : null;
  const model = typeof provenance?.model === 'string' ? provenance.model : null;
  const effort = typeof provenance?.reasoning_effort === 'string' ? provenance.reasoning_effort : null;
  const promptTokens = typeof provenance?.prompt_tokens === 'number' && Number.isFinite(provenance.prompt_tokens) && provenance.prompt_tokens > 0
    ? provenance.prompt_tokens
    : 0;
  const cachedPromptTokens = typeof provenance?.cached_prompt_tokens === 'number' && Number.isFinite(provenance.cached_prompt_tokens) && provenance.cached_prompt_tokens > 0
    ? provenance.cached_prompt_tokens
    : undefined;
  const cacheCreationTokens = typeof provenance?.cache_creation_tokens === 'number' && Number.isFinite(provenance.cache_creation_tokens) && provenance.cache_creation_tokens > 0
    ? provenance.cache_creation_tokens
    : undefined;
  const cacheHitPct = cachedPromptTokens && promptTokens > 0
    ? Math.min(100, Math.round((cachedPromptTokens / promptTokens) * 100))
    : undefined;
  const routeLabel = provider && model ? `${provider}:${model}` : null;
  const reasoningLabel = !effort || effort === 'unknown'
    ? null
    : effort === 'fixed_by_model' ? 'Fixed by model'
      : effort === 'unsupported' ? 'Reasoning control unsupported'
        : `Reasoning · ${effort[0].toUpperCase()}${effort.slice(1)}`;
  return {
    routeLabel: routeLabel ?? undefined,
    reasoningLabel: reasoningLabel ?? undefined,
    cachedPromptTokens,
    cacheCreationTokens,
    cacheHitPct,
  };
}

export function userMemoryUpdatesFromRunEvents(events: RunEvent[]): UserMemoryUpdateEvent[] {
  if (!Array.isArray(events) || events.length === 0) return [];
  const updates: UserMemoryUpdateEvent[] = [];
  for (const event of events) {
    if (event.event_type !== 'user_memory_updated') continue;
    const payload = event.payload;
    if (!payload || typeof payload !== 'object') continue;
    const action = payload.action;
    const name = payload.name;
    if ((action !== 'created' && action !== 'updated' && action !== 'deleted') || typeof name !== 'string' || !name.trim()) {
      continue;
    }
    const rawType = payload.memory_type;
    const memory_type: UserMemoryType | undefined = rawType === 'user' || rawType === 'feedback' || rawType === 'reference'
      ? rawType
      : undefined;
    const description = typeof payload.description === 'string' && payload.description.trim()
      ? payload.description.trim()
      : undefined;
    updates.push({
      action,
      name: name.trim(),
      ...(memory_type ? { memory_type } : {}),
      ...(description ? { description } : {}),
    });
  }
  return updates;
}

export function projectMemoryUpdatesFromRunEvents(events: RunEvent[]): ProjectMemoryUpdateEvent[] {
  if (!Array.isArray(events) || events.length === 0) return [];
  const updates: ProjectMemoryUpdateEvent[] = [];
  for (const event of events) {
    if (event.event_type !== 'project_memory_updated') continue;
    const payload = event.payload;
    if (!payload || typeof payload !== 'object') continue;
    const action = payload.action;
    const name = payload.name;
    if ((action !== 'created' && action !== 'updated' && action !== 'deleted') || typeof name !== 'string' || !name.trim()) {
      continue;
    }
    const rawType = payload.memory_type;
    const memory_type: ProjectMemoryType | undefined =
      rawType === 'architecture' || rawType === 'decision' || rawType === 'convention' || rawType === 'status'
        ? rawType
        : undefined;
    const project_name = typeof payload.project_name === 'string' && payload.project_name.trim()
      ? payload.project_name.trim()
      : undefined;
    const description = typeof payload.description === 'string' && payload.description.trim()
      ? payload.description.trim()
      : undefined;
    updates.push({
      action,
      name: name.trim(),
      ...(project_name ? { project_name } : {}),
      ...(memory_type ? { memory_type } : {}),
      ...(description ? { description } : {}),
    });
  }
  return updates;
}
