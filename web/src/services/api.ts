import {
  ApprovalDecisionResponse,
  ApprovalDetail,
  ArtifactRecord,
  RoutingConfirmationDetail,
  RoutingConfirmationDecisionResponse,
  ChatResponse,
  ChatContextAttachment,
  ConversationContextStatus,
  ExecutionConstraints,
  MemoryItem,
  ModelCatalog,
  ModelProbeResponse,
  ResearchInspectorData,
  RunDetail,
  SessionDetail,
  SessionExecutionState,
  SessionSummary,
  EffectiveRouting,
  RoutingDecision,
  RoutingProfile,
  RoutingProfileValidation,
  RunRoutingDecision,
  ReasoningEffort,
  ReasoningSelection,
  WorkspaceEdge,
  WorkspaceGraph,
  WorkspaceExecutionHistory,
  CapabilityProviderMetadata,
  CapabilityProvidersResponse,
  WorkspaceLayout,
  WorkspaceNoteRecord,
  WorkspaceObject,
  StudySessionRecord,
  StudyCardRecord,
  StudyCardRating,
  WorkspaceLibraryReferenceRecord,
  WorkspaceProjectRecord,
  WorkspaceSearchResult,
  WorkspaceContextPreview,
  AutomationRecordResponse,
  AutomationExecutionRecord,
  AutomationRunResponse,
  SkillCreatePayload,
  SkillRecord,
  SkillsListResponse,
  SkillUpdatePayload,
  HookCreatePayload,
  HookRecord,
  HooksListResponse,
  HookTestPayload,
  HookTestResult,
  HookUpdatePayload,
  UserMemoryListResponse,
  UserMemoryType,
  UserMemoryUpdatePayload,
  UserMemoryWritePayload,
  UserMemoryWriteResponse,
  ProjectMemoryListResponse,
  ProjectMemoryType,
  ProjectMemoryUpdatePayload,
  ProjectMemoryWritePayload,
  ProjectMemoryWriteResponse,
} from '../types';
import { isTauri } from '@tauri-apps/api/core';

export class ApiError extends Error {
  status: number;
  code?: string;
  details?: any;

  constructor(status: number, message: string, code?: string, details?: any) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class ChatConnectionError extends Error {
  constructor() {
    super('Kuractus could not confirm this turn. Reconnect to check the same turn.');
  }
}

interface ChatRecoveryOptions {
  onReconnect?: () => void;
  maySubmit?: () => boolean;
  reconnect?: boolean;
}

export function isChatTransportError(error: unknown): boolean {
  if (error instanceof ApiError) {
    // Provider and routing errors carry a domain code and belong to the
    // run. Retrying them here could conceal a bad key or configuration.
    return !error.code && [408, 502, 503, 504].includes(error.status);
  }
  return error instanceof TypeError || (
    error instanceof DOMException && ['TimeoutError', 'AbortError', 'NetworkError'].includes(error.name)
  );
}

export function chatRecoveryDelay(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 4000) + Math.floor(Math.random() * 200);
}

const DESKTOP_API_BASE_URL = 'http://127.0.0.1:17890';

export function resolveApiBaseUrl(mode: string, configuredBaseUrl?: string): string {
  const configured = configuredBaseUrl?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  return mode === 'desktop' ? DESKTOP_API_BASE_URL : '';
}

const BASE_URL = resolveApiBaseUrl(import.meta.env.MODE, import.meta.env.VITE_AURA_API_BASE_URL);
const API_TOKEN_SESSION_KEY = 'aura-api-token';
export const API_AUTH_REQUIRED_EVENT = 'aura:api-auth-required';
let desktopApiToken: string | null = null;

export function getApiToken(): string | null {
  if (isTauri()) return desktopApiToken;
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage.getItem(API_TOKEN_SESSION_KEY);
  } catch {
    return null;
  }
}

export function setApiToken(token: string | null): boolean {
  if (isTauri()) {
    desktopApiToken = token || null;
    return true;
  }
  if (typeof window === 'undefined') return false;
  try {
    if (token) window.sessionStorage.setItem(API_TOKEN_SESSION_KEY, token);
    else window.sessionStorage.removeItem(API_TOKEN_SESSION_KEY);
    return true;
  } catch {
    return false;
  }
}

function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const token = getApiToken();
  if (!token) return init === undefined ? fetch(input) : fetch(input, init);
  const headers = new Headers(init?.headers);
  headers.set('Authorization', 'Bearer ' + token);
  return fetch(input, { ...init, headers });
}

export function createClientTurnId(): string {
  return globalThis.crypto?.randomUUID?.()
    ?? `turn-${Date.now()}-${Math.random().toString(36).slice(2, 14)}`;
}

async function handleResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const text = await res.text();
    try {
      const errJson = JSON.parse(text);
      const detail = errJson.detail;
      if ((errJson.code === 'api_auth_required' || detail?.code === 'api_auth_required') && typeof window !== 'undefined') {
        window.dispatchEvent(new Event(API_AUTH_REQUIRED_EVENT));
      }
      throw new ApiError(
        res.status,
        errJson.message || (typeof detail === 'string' ? detail : detail?.message) || `Request failed with status ${res.status}`,
        errJson.error || errJson.code || detail?.code,
        errJson.details || errJson
      );
    } catch (e: any) {
      if (e instanceof ApiError) throw e;
      throw new ApiError(res.status, `Request failed with status ${res.status}: ${text}`);
    }
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

async function handleConversationContext(res: Response): Promise<ConversationContextStatus> {
  const context = await handleResponse<ConversationContextStatus>(res);
  if (!context || typeof context.estimated_tokens !== 'number' || typeof context.availability !== 'string') {
    throw new Error('This runtime did not return conversation context.');
  }
  return context;
}

async function fetchAllCursorPages<T>(path: string, pageSize = 100): Promise<T[]> {
  const items: T[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams();
    if (cursor) {
      params.set('page_size', String(pageSize));
      params.set('cursor', cursor);
    }
    const query = params.toString();
    const separator = path.includes('?') ? '&' : '?';
    const response = await apiFetch(`${BASE_URL}${path}${query ? `${separator}${query}` : ''}`);
    items.push(...await handleResponse<T[]>(response));
    cursor = response.headers?.get('X-Next-Cursor') ?? null;
    if (cursor && seenCursors.has(cursor)) throw new Error('The server returned a repeated page.');
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  return items;
}

export const api = {
  async fetchCapabilityProviders(): Promise<CapabilityProvidersResponse> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/capabilities/providers`));
  },

  async refreshCapabilityProvider(providerId: string): Promise<CapabilityProviderMetadata> {
    return handleResponse(await apiFetch(
      `${BASE_URL}/v1/capabilities/providers/${encodeURIComponent(providerId)}/refresh`,
      { method: 'POST' },
    ));
  },

  async fetchModels(): Promise<ModelCatalog> {
    const res = await apiFetch(`${BASE_URL}/v1/models`);
    return handleResponse<ModelCatalog>(res);
  },

  async refreshModels(): Promise<ModelCatalog> {
    const res = await apiFetch(`${BASE_URL}/v1/models/refresh`, { method: 'POST' });
    return handleResponse<ModelCatalog>(res);
  },

  async probeModel(providerId: string, modelId: string): Promise<ModelProbeResponse> {
    const res = await apiFetch(`${BASE_URL}/v1/models/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider_id: providerId, model_id: modelId }),
    });
    return handleResponse<ModelProbeResponse>(res);
  },

  async fetchRoutingProfiles(): Promise<RoutingProfile[]> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/routing/profiles`));
  },

  async fetchRoutingProfile(id: string): Promise<RoutingProfile> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/routing/profiles/${encodeURIComponent(id)}`));
  },

  async saveRoutingProfile(profile: RoutingProfile): Promise<RoutingProfile> {
    const update = Boolean(profile.id && profile.id !== 'system-balanced');
    const res = await apiFetch(`${BASE_URL}/v1/routing/profiles${update ? `/${encodeURIComponent(profile.id!)}` : ''}`, {
      method: update ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profile),
    });
    return handleResponse<RoutingProfile>(res);
  },

  async duplicateRoutingProfile(id: string): Promise<RoutingProfile> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/routing/profiles/${encodeURIComponent(id)}/duplicate`, { method: 'POST' }));
  },

  async validateRoutingProfile(id: string): Promise<RoutingProfileValidation> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/routing/profiles/${encodeURIComponent(id)}/validate`, { method: 'POST' }));
  },

  async setDefaultRoutingProfile(profileId: string | null): Promise<void> {
    await handleResponse(await apiFetch(`${BASE_URL}/v1/routing/default`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile_id: profileId }),
    }));
  },

  async deleteRoutingProfile(id: string, expectedVersion: number): Promise<void> {
    const params = new URLSearchParams({ expected_version: String(expectedVersion) });
    await handleResponse(await apiFetch(`${BASE_URL}/v1/routing/profiles/${encodeURIComponent(id)}?${params}`, { method: 'DELETE' }));
  },

  async fetchEffectiveRouting(projectName?: string, sessionId?: string): Promise<EffectiveRouting> {
    const params = new URLSearchParams();
    if (projectName) params.set('project_name', projectName);
    if (sessionId) params.set('session_id', sessionId);
    return handleResponse(await apiFetch(`${BASE_URL}/v1/routing/effective${params.size ? `?${params}` : ''}`));
  },

  async assignProjectRouting(projectName: string, profileId: string, expectedRevision: number): Promise<{ revision: number }> {
    const params = new URLSearchParams({ profile_id: profileId, expected_revision: String(expectedRevision) });
    return handleResponse(await apiFetch(`${BASE_URL}/v1/routing/assignments/${encodeURIComponent(projectName)}?${params}`, { method: 'POST' }));
  },

  async fetchProjectRouting(projectName: string): Promise<{ project_name: string; routing_profile_id: string | null; revision: number }> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/routing/assignments/${encodeURIComponent(projectName)}`));
  },

  async assignSessionRouting(sessionId: string, profileId: string | null, expectedRevision: number): Promise<{ revision: number }> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/routing/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile_id: profileId, expected_revision: expectedRevision }),
    }));
  },

  async fetchSessionRouting(sessionId: string): Promise<{ session_id: string; routing_profile_id: string | null; revision: number }> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/routing/sessions/${encodeURIComponent(sessionId)}`));
  },

  async fetchRoutingPreview(input: {
    role: string;
    context?: Record<string, any>;
    message_override?: string | null;
    reasoning_override?: ReasoningEffort | null;
    profile_draft?: RoutingProfile;
    project_name?: string;
    session_id?: string;
  }): Promise<RoutingDecision> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/routing/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }));
  },

  async fetchSessions(projectName?: string, cursor?: string | null, pageSize = 25): Promise<{ items: SessionSummary[]; nextCursor: string | null }> {
    const params = new URLSearchParams({ page_size: String(pageSize) });
    if (projectName) params.set('project_name', projectName);
    if (cursor) params.set('cursor', cursor);
    const res = await apiFetch(`${BASE_URL}/v1/sessions?${params.toString()}`);
    const items = await handleResponse<SessionSummary[]>(res);
    return { items, nextCursor: res.headers?.get('X-Next-Cursor') ?? null };
  },

  async fetchAllSessions(): Promise<SessionSummary[]> {
    const sessions = new Map<string, SessionSummary>();
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = await api.fetchSessions(undefined, cursor, 100);
      for (const session of page.items) sessions.set(session.id, session);
      cursor = page.nextCursor;
      if (cursor && seenCursors.has(cursor)) throw new Error('The conversation list returned a repeated page.');
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    return [...sessions.values()];
  },

  async createSession(title: string, projectName?: string): Promise<SessionSummary> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/sessions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, project_name: projectName ?? null }),
    }));
  },

  async fetchArtifact(sessionId: string, artifactId: string, signal?: AbortSignal): Promise<ArtifactRecord> {
    const res = await apiFetch(`${BASE_URL}/v1/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}`, { signal });
    return handleResponse<ArtifactRecord>(res);
  },

  async fetchSession(sessionId: string, cursor?: string | null): Promise<SessionDetail> {
    const params = new URLSearchParams();
    if (cursor) params.set('cursor', cursor);
    const query = params.size ? `?${params.toString()}` : '';
    const res = await apiFetch(`${BASE_URL}/v1/sessions/${encodeURIComponent(sessionId)}${query}`);
    return handleResponse<SessionDetail>(res);
  },

  async renameSession(sessionId: string, title: string): Promise<SessionSummary> {
    return handleResponse<SessionSummary>(await apiFetch(`${BASE_URL}/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
    }));
  },

  async deleteSession(sessionId: string): Promise<void> {
    await handleResponse(await apiFetch(`${BASE_URL}/v1/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }));
  },

  async branchConversation(sessionId: string, messageId: string): Promise<SessionSummary> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/sessions/${encodeURIComponent(sessionId)}/branches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message_id: messageId }),
    }));
  },

  async fetchSessionExecutionState(sessionId: string, clientTurnId?: string | null): Promise<SessionExecutionState> {
    const query = clientTurnId ? `?client_turn_id=${encodeURIComponent(clientTurnId)}` : '';
    return handleResponse<SessionExecutionState>(await apiFetch(
      `${BASE_URL}/v1/sessions/${encodeURIComponent(sessionId)}/state${query}`,
      { signal: AbortSignal.timeout(5_000), cache: 'no-store' },
    ));
  },

  async fetchConversationContext(sessionId: string, signal?: AbortSignal): Promise<ConversationContextStatus> {
    return handleConversationContext(await apiFetch(`${BASE_URL}/v1/sessions/${encodeURIComponent(sessionId)}/context`, { signal }));
  },

  async compactConversationContext(sessionId: string): Promise<ConversationContextStatus> {
    return handleConversationContext(await apiFetch(`${BASE_URL}/v1/sessions/${encodeURIComponent(sessionId)}/context/compact`, {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
    }));
  },

  async previewWorkspaceContext(projectName: string, selectedObjectIds: string[]): Promise<WorkspaceContextPreview> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/context/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_object_ids: [...new Set(selectedObjectIds)] }),
    }));
  },

  async fetchWorkspaceExecutionHistory(projectName: string, executionCursor?: string | null): Promise<WorkspaceExecutionHistory> {
    const params = new URLSearchParams();
    if (executionCursor) params.set('execution_cursor', executionCursor);
    const query = params.size ? `?${params.toString()}` : '';
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/execution${query}`));
  },

  async fetchWorkspaceGraph(projectName: string, executionCursor?: string | null): Promise<WorkspaceGraph> {
    const pageSize = 250;
    const firstParams = new URLSearchParams();
    if (executionCursor) firstParams.set('execution_cursor', executionCursor);
    const firstQueryString = firstParams.toString();
    const firstQuery = firstQueryString ? `?${firstQueryString}` : '';
    const firstPage = await handleResponse<WorkspaceGraph>(await apiFetch(
      `${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/graph${firstQuery}`,
    ));
    const objects = [...firstPage.objects];
    const edges = [...firstPage.edges];
    let objectCursor = firstPage.objects_next_cursor ?? null;
    let edgeCursor = firstPage.edges_next_cursor ?? null;
    let objectsExhausted = !objectCursor;
    let edgesExhausted = !edgeCursor;

    while (!objectsExhausted || !edgesExhausted) {
      const params = new URLSearchParams();
      params.set('object_page_size', String(pageSize));
      params.set('edge_page_size', String(pageSize));
      if (objectCursor) params.set('object_cursor', objectCursor);
      if (objectsExhausted) params.set('objects_exhausted', 'true');
      if (edgeCursor) params.set('edge_cursor', edgeCursor);
      if (edgesExhausted) params.set('edges_exhausted', 'true');
      params.set('include_project_state', 'false');
      if (executionCursor) params.set('execution_cursor', executionCursor);
      const queryString = params.toString();
      const page = await handleResponse<WorkspaceGraph>(await apiFetch(
        `${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/graph?${queryString}`,
      ));
      objects.push(...page.objects);
      edges.push(...page.edges);
      objectCursor = page.objects_next_cursor ?? null;
      edgeCursor = page.edges_next_cursor ?? null;
      objectsExhausted = !objectCursor;
      edgesExhausted = !edgeCursor;
    }

    return { ...firstPage, objects, edges, objects_next_cursor: null };
  },

  async fetchWorkspaceGraphPage(projectName: string, cursors?: {
    object?: string | null;
    edge?: string | null;
  }): Promise<WorkspaceGraph> {
    const params = new URLSearchParams({
      object_page_size: '50',
      edge_page_size: '250',
      newest_first: 'true',
      include_project_state: cursors ? 'false' : 'true',
    });
    if (cursors?.object) params.set('object_cursor', cursors.object);
    else if (cursors) params.set('objects_exhausted', 'true');
    if (cursors?.edge) params.set('edge_cursor', cursors.edge);
    else if (cursors) params.set('edges_exhausted', 'true');
    const graph = await handleResponse<WorkspaceGraph>(await apiFetch(
      `${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/graph?${params.toString()}`,
    ));
    if (!cursors) return graph;
    const layout = await api.fetchWorkspaceLayout(projectName);
    return { ...graph, layout };
  },

  async fetchWorkspaceResearchPage(projectName: string, cursors?: {
    object?: string | null;
    edge?: string | null;
  }): Promise<WorkspaceGraph> {
    const params = new URLSearchParams({
      object_page_size: '50',
      edge_page_size: '250',
      newest_first: 'true',
      include_project_state: 'false',
    });
    for (const objectType of ['research_source', 'research_evidence', 'research_claim']) {
      params.append('object_types', objectType);
    }
    params.append('edge_families', 'provenance');
    if (cursors?.object) params.set('object_cursor', cursors.object);
    else if (cursors) params.set('objects_exhausted', 'true');
    if (cursors?.edge) params.set('edge_cursor', cursors.edge);
    else if (cursors) params.set('edges_exhausted', 'true');
    return handleResponse(await apiFetch(
      `${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/graph?${params.toString()}`,
    ));
  },

  async fetchWorkspaceObjectPage(projectName: string, cursor?: string | null, pageSize = 50): Promise<{
    objects: WorkspaceGraph['objects'];
    nextCursor: string | null;
  }> {
    const params = new URLSearchParams({
      object_page_size: String(pageSize),
      newest_first: 'true',
      edges_exhausted: 'true',
      include_project_state: 'false',
    });
    if (cursor) params.set('object_cursor', cursor);
    const graph = await handleResponse<WorkspaceGraph>(await apiFetch(
      `${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/graph?${params.toString()}`,
    ));
    return { objects: graph.objects, nextCursor: graph.objects_next_cursor ?? null };
  },

  async fetchWorkspaceNotes(): Promise<WorkspaceNoteRecord[]> {
    return fetchAllCursorPages<WorkspaceNoteRecord>('/v1/workspace/notes');
  },

  async fetchWorkspaceNotesPage(cursor?: string | null, pageSize = 50): Promise<{ items: WorkspaceNoteRecord[]; nextCursor: string | null }> {
    const params = new URLSearchParams({ page_size: String(pageSize) });
    if (cursor) params.set('cursor', cursor);
    const response = await apiFetch(`${BASE_URL}/v1/workspace/notes?${params.toString()}`);
    return {
      items: await handleResponse<WorkspaceNoteRecord[]>(response),
      nextCursor: response.headers?.get('X-Next-Cursor') ?? null,
    };
  },

  async createWorkspaceNote(input: Omit<WorkspaceNoteRecord, 'id' | 'created_at' | 'updated_at' | 'revision'> & { id?: string }): Promise<WorkspaceNoteRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/notes`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }));
  },

  async updateWorkspaceNote(id: string, input: Omit<WorkspaceNoteRecord, 'id' | 'created_at' | 'updated_at' | 'revision'> & { expected_revision: number }): Promise<WorkspaceNoteRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/notes/${encodeURIComponent(id)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }));
  },

  async deleteWorkspaceNote(id: string, expectedRevision: number): Promise<void> {
    const params = new URLSearchParams({ expected_revision: String(expectedRevision) });
    await handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/notes/${encodeURIComponent(id)}?${params.toString()}`, { method: 'DELETE' }));
  },

  async fetchStudySessions(): Promise<StudySessionRecord[]> {
    return fetchAllCursorPages<StudySessionRecord>('/v1/study/sessions');
  },

  async fetchStudySessionsPage(cursor?: string | null): Promise<{ items: StudySessionRecord[]; nextCursor: string | null }> {
    const params = new URLSearchParams({ page_size: '100' });
    if (cursor) params.set('cursor', cursor);
    const response = await apiFetch(`${BASE_URL}/v1/study/sessions?${params.toString()}`);
    const items = await handleResponse<StudySessionRecord[]>(response);
    return { items, nextCursor: response.headers?.get('X-Next-Cursor') ?? null };
  },

  async startStudySession(trackId: string, trackTitle: string, materialId?: string, materialProjectName?: string): Promise<StudySessionRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/study/sessions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        track_id: trackId,
        track_title: trackTitle,
        ...(materialId ? { material_id: materialId } : {}),
        ...(materialProjectName ? { material_project_name: materialProjectName } : {}),
      }),
    }));
  },

  async updateStudySessionReflection(sessionId: string, reflection: string, expectedRevision: number): Promise<StudySessionRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/study/sessions/${encodeURIComponent(sessionId)}/reflection`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reflection, expected_revision: expectedRevision }),
    }));
  },

  async fetchStudyCards(): Promise<StudyCardRecord[]> {
    return fetchAllCursorPages<StudyCardRecord>('/v1/study/cards');
  },

  async fetchStudyCardsPage(cursor?: string | null): Promise<{ items: StudyCardRecord[]; nextCursor: string | null }> {
    const params = new URLSearchParams({ page_size: '100' });
    if (cursor) params.set('cursor', cursor);
    const response = await apiFetch(`${BASE_URL}/v1/study/cards?${params.toString()}`);
    const items = await handleResponse<StudyCardRecord[]>(response);
    return { items, nextCursor: response.headers?.get('X-Next-Cursor') ?? null };
  },

  async fetchStudyReviewQueuePage(cursor?: string | null): Promise<{ items: StudyCardRecord[]; nextCursor: string | null }> {
    const params = new URLSearchParams({ page_size: '50' });
    if (cursor) params.set('cursor', cursor);
    const response = await apiFetch(`${BASE_URL}/v1/study/review-queue?${params.toString()}`);
    const items = await handleResponse<StudyCardRecord[]>(response);
    return { items, nextCursor: response.headers?.get('X-Next-Cursor') ?? null };
  },

  async createStudyCard(sessionId: string, question: string, answer: string): Promise<StudyCardRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/study/sessions/${encodeURIComponent(sessionId)}/cards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, answer }),
    }));
  },

  async updateStudyCard(cardId: string, sessionId: string, question: string, answer: string, expectedRevision: number): Promise<StudyCardRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/study/sessions/${encodeURIComponent(sessionId)}/cards/${encodeURIComponent(cardId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, answer, expected_revision: expectedRevision }),
    }));
  },

  async reviewStudyCard(cardId: string, sessionId: string, rating: StudyCardRating, expectedRevision: number): Promise<StudyCardRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/study/sessions/${encodeURIComponent(sessionId)}/cards/${encodeURIComponent(cardId)}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rating, expected_revision: expectedRevision }),
    }));
  },

  async deleteStudyCard(cardId: string, sessionId: string, expectedRevision: number): Promise<void> {
    await handleResponse(await apiFetch(`${BASE_URL}/v1/study/sessions/${encodeURIComponent(sessionId)}/cards/${encodeURIComponent(cardId)}?expected_revision=${expectedRevision}`, {
      method: 'DELETE',
    }));
  },

  async completeStudySession(sessionId: string): Promise<StudySessionRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/study/sessions/${encodeURIComponent(sessionId)}/complete`, {
      method: 'POST',
    }));
  },

  async fetchWorkspaceLibrary(): Promise<WorkspaceLibraryReferenceRecord[]> {
    return fetchAllCursorPages<WorkspaceLibraryReferenceRecord>('/v1/workspace/library');
  },

  async fetchWorkspaceLibraryPage(cursor?: string | null, pageSize = 50, query?: string, projectName?: string, unlinkedProjectName?: string): Promise<{ items: WorkspaceLibraryReferenceRecord[]; nextCursor: string | null }> {
    const params = new URLSearchParams({ page_size: String(pageSize) });
    if (cursor) params.set('cursor', cursor);
    if (query?.trim()) params.set('q', query.trim());
    if (projectName?.trim()) params.set('project_name', projectName.trim());
    if (unlinkedProjectName?.trim()) params.set('unlinked_project_name', unlinkedProjectName.trim());
    const response = await apiFetch(`${BASE_URL}/v1/workspace/library?${params.toString()}`);
    return {
      items: await handleResponse<WorkspaceLibraryReferenceRecord[]>(response),
      nextCursor: response.headers?.get('X-Next-Cursor') ?? null,
    };
  },

  async fetchWorkspaceSummary(projectName?: string): Promise<{
    note_count: number;
    library_count: number;
    linked_library_count: number;
    project_name: string | null;
    project_note_count: number;
    project_library_count: number;
  }> {
    const params = new URLSearchParams();
    if (projectName) params.set('project_name', projectName);
    const query = params.size ? `?${params.toString()}` : '';
    const summary = await handleResponse<Partial<{
      note_count: number;
      library_count: number;
      linked_library_count: number;
      project_name: string | null;
      project_note_count: number;
      project_library_count: number;
    }>>(await apiFetch(`${BASE_URL}/v1/workspace/summary${query}`));
    const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
    return {
      note_count: count(summary.note_count),
      library_count: count(summary.library_count),
      linked_library_count: count(summary.linked_library_count),
      project_name: typeof summary.project_name === 'string' ? summary.project_name : projectName ?? null,
      project_note_count: count(summary.project_note_count),
      project_library_count: count(summary.project_library_count),
    };
  },

  async fetchWorkspaceProjects(includeArchived = false): Promise<WorkspaceProjectRecord[]> {
    return fetchAllCursorPages<WorkspaceProjectRecord>(`/v1/workspace/projects${includeArchived ? '?include_archived=true' : ''}`);
  },

  async searchWorkspace(query: string, projectName?: string, cursor?: string | null, limit = 25): Promise<{ items: WorkspaceSearchResult[]; nextCursor: string | null }> {
    const params = new URLSearchParams({ query, limit: String(limit) });
    if (projectName) params.set('project_name', projectName);
    if (cursor) params.set('cursor', cursor);
    const response = await apiFetch(`${BASE_URL}/v1/workspace/search?${params.toString()}`);
    return {
      items: await handleResponse<WorkspaceSearchResult[]>(response),
      nextCursor: response.headers?.get('X-Next-Cursor') ?? null,
    };
  },

  async fetchWorkspaceNote(id: string): Promise<WorkspaceNoteRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/notes/${encodeURIComponent(id)}`));
  },

  async createWorkspaceProject(input: { id: string; name: string; subtitle: string }): Promise<WorkspaceProjectRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }));
  },

  async setWorkspaceProjectArchived(id: string, archived: boolean, expectedRevision: number): Promise<WorkspaceProjectRecord> {
    const action = archived ? 'archive' : 'restore';
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/projects/${encodeURIComponent(id)}/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected_revision: expectedRevision }),
    }));
  },

  async fetchAutomations(cursor?: string | null, pageSize = 50, includeArchived = false): Promise<{
    automations: AutomationRecordResponse[];
    nextCursor: string | null;
  }> {
    const params = new URLSearchParams({ page_size: String(pageSize) });
    if (cursor) params.set('cursor', cursor);
    if (includeArchived) params.set('include_archived', 'true');
    const response = await apiFetch(`${BASE_URL}/v1/automations?${params.toString()}`);
    return {
      automations: await handleResponse<AutomationRecordResponse[]>(response),
      nextCursor: response.headers?.get('X-Next-Cursor') ?? null,
    };
  },

  async fetchAutomationStatuses(ids: string[]): Promise<AutomationRecordResponse[]> {
    if (ids.length === 0) return [];
    const params = new URLSearchParams();
    ids.forEach((id) => params.append('automation_ids', id));
    return handleResponse(await apiFetch(`${BASE_URL}/v1/automations/status?${params.toString()}`));
  },

  async fetchAutomationSummary(): Promise<{ total: number; enabled: number }> {
    const summary = await handleResponse<Partial<{ total: number; enabled: number }>>(
      await apiFetch(`${BASE_URL}/v1/automations/summary`),
    );
    const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
    return { total: count(summary.total), enabled: count(summary.enabled) };
  },

  async fetchAutomationRuns(id: string, pageSize = 10, cursor?: string | null): Promise<{
    runs: AutomationExecutionRecord[];
    nextCursor: string | null;
  }> {
    const params = new URLSearchParams({ page_size: String(pageSize) });
    if (cursor) params.set('cursor', cursor);
    const response = await apiFetch(`${BASE_URL}/v1/automations/${encodeURIComponent(id)}/runs?${params.toString()}`);
    return {
      runs: await handleResponse<AutomationExecutionRecord[]>(response),
      nextCursor: response.headers?.get('X-Next-Cursor') ?? null,
    };
  },

  async createAutomation(input: {
    name: string;
    description: string;
    instruction: string;
    scope: 'global' | 'project';
    project_name?: string;
    interval_seconds: number;
    schedule: { mode: 'interval' | 'daily' | 'weekly'; local_time: string | null; weekdays: number[]; timezone: string };
    webhook_enabled?: boolean;
  }): Promise<AutomationRecordResponse> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/automations`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }));
  },

  async updateAutomation(id: string, input: {
    name: string;
    description: string;
    instruction: string;
    interval_seconds: number;
    schedule: { mode: 'interval' | 'daily' | 'weekly'; local_time: string | null; weekdays: number[]; timezone: string };
    webhook_enabled?: boolean;
    expected_revision: number;
  }): Promise<AutomationRecordResponse> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/automations/${encodeURIComponent(id)}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }));
  },

  async setAutomationArchived(id: string, archived: boolean, expectedRevision: number): Promise<AutomationRecordResponse> {
    const action = archived ? 'archive' : 'restore';
    return handleResponse(await apiFetch(`${BASE_URL}/v1/automations/${encodeURIComponent(id)}/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expected_revision: expectedRevision }),
    }));
  },

  async duplicateAutomation(id: string): Promise<AutomationRecordResponse> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/automations/${encodeURIComponent(id)}/duplicate`, { method: 'POST' }));
  },

  async setAutomationEnabled(id: string, enabled: boolean, expectedRevision: number): Promise<AutomationRecordResponse> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/automations/${encodeURIComponent(id)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled, expected_revision: expectedRevision }),
    }));
  },

  async runAutomation(id: string): Promise<AutomationRunResponse> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/automations/${encodeURIComponent(id)}/run`, { method: 'POST' }));
  },

  async cancelAutomationRun(automationId: string, eventId: string): Promise<AutomationExecutionRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/automations/${encodeURIComponent(automationId)}/runs/${encodeURIComponent(eventId)}/cancel`, { method: 'POST' }));
  },

  async retryAutomationRun(automationId: string, eventId: string): Promise<AutomationExecutionRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/automations/${encodeURIComponent(automationId)}/runs/${encodeURIComponent(eventId)}/retry`, { method: 'POST' }));
  },

  async createWorkspaceLibraryReference(input: Omit<WorkspaceLibraryReferenceRecord, 'created_at' | 'updated_at' | 'revision'>): Promise<WorkspaceLibraryReferenceRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/library`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }));
  },

  async updateWorkspaceLibraryReference(id: string, input: Omit<WorkspaceLibraryReferenceRecord, 'id' | 'created_at' | 'updated_at' | 'revision'>, expectedRevision: number): Promise<WorkspaceLibraryReferenceRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/library/${encodeURIComponent(id)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...input, expected_revision: expectedRevision }),
    }));
  },

  async deleteWorkspaceLibraryReference(id: string, expectedRevision: number): Promise<void> {
    const params = new URLSearchParams({ expected_revision: String(expectedRevision) });
    await handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/library/${encodeURIComponent(id)}?${params.toString()}`, { method: 'DELETE' }));
  },

  async attachWorkspaceSession(projectName: string, sessionId: string): Promise<{ session_id: string; project_name: string }> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/sessions/${encodeURIComponent(sessionId)}`, { method: 'POST' }));
  },

  async createWorkspaceObject(projectName: string, input: {
    id?: string;
    object_type: 'manual_note' | 'context_bridge' | 'context_set' | 'conversation_branch';
    title: string;
    content: string;
    metadata_json?: Record<string, unknown>;
    source_object_ids?: string[];
  }): Promise<WorkspaceObject> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/objects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }));
  },

  async deleteWorkspaceObject(projectName: string, objectId: string, expectedRevision: number): Promise<void> {
    const params = new URLSearchParams({ expected_revision: String(expectedRevision) });
    await handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/objects/${encodeURIComponent(objectId)}?${params}`, { method: 'DELETE' }));
  },

  async updateWorkspaceObject(projectName: string, objectId: string, input: {
    title: string; content: string; metadata_json?: Record<string, unknown>; expected_revision: number;
  }): Promise<WorkspaceObject> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/objects/${encodeURIComponent(objectId)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }));
  },

  async createWorkspaceEdge(projectName: string, input: {
    source_object_id: string; target_object_id: string; relation_type: string;
    edge_family: Extract<WorkspaceEdge['edge_family'], 'semantic' | 'context'>; metadata_json?: Record<string, unknown>;
  }): Promise<WorkspaceEdge> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/edges`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }));
  },

  async deleteWorkspaceEdges(projectName: string, edgeIds: string[]): Promise<void> {
    await handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/edges`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ edge_ids: edgeIds }),
    }));
  },

  async restoreWorkspaceEdges(
    projectName: string,
    edges: Array<Pick<WorkspaceEdge, 'id' | 'source_object_id' | 'target_object_id' | 'relation_type' | 'edge_family' | 'metadata_json'>>,
  ): Promise<WorkspaceEdge[]> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/edges/batch-restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ edges }),
    }));
  },

  async deleteWorkspaceEdge(projectName: string, edgeId: string): Promise<void> {
    await handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/edges/${encodeURIComponent(edgeId)}`, { method: 'DELETE' }));
  },

  async putWorkspaceLayout(projectName: string, layout: Record<string, any>, expectedRevision: number): Promise<WorkspaceLayout> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/layout`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ layout, expected_revision: expectedRevision }),
    }));
  },

  async uploadDesktopLibraryBlob(id: string, blob: Blob): Promise<void> {
    const response = await apiFetch(`${BASE_URL}/v1/internal/desktop/library/${encodeURIComponent(id)}/blob`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: blob,
    });
    await handleResponse(response);
  },

  async hasDesktopLibraryBlob(id: string): Promise<boolean> {
    const response = await apiFetch(`${BASE_URL}/v1/internal/desktop/library/${encodeURIComponent(id)}/blob`, { method: 'HEAD' });
    if (response.status === 404) return false;
    await handleResponse(response);
    return true;
  },

  async readDesktopLibraryBlob(id: string): Promise<Blob | null> {
    const response = await apiFetch(`${BASE_URL}/v1/internal/desktop/library/${encodeURIComponent(id)}/blob`);
    if (response.status === 404) return null;
    if (!response.ok) await handleResponse(response);
    return response.blob();
  },

  async deleteDesktopLibraryBlob(id: string): Promise<void> {
    await handleResponse(await apiFetch(`${BASE_URL}/v1/internal/desktop/library/${encodeURIComponent(id)}/blob`, { method: 'DELETE' }));
  },

  async testDesktopWebSearch(): Promise<{ success: boolean; result_count: number }> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/internal/desktop/web-search/test`, { method: 'POST' }));
  },

  async reindexLocalMemories(): Promise<{ model: string; updated: number; remaining: number }> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/internal/desktop/memory/reembed`, { method: 'POST' }));
  },

  async sendChat(
    sessionId: string,
    message: string,
    projectName?: string,
    modelOverride?: string | null,
    reasoningOverride?: ReasoningSelection | null,
    contextObjectIds: string[] = [],
    constraints: ExecutionConstraints = {},
    contextAttachments: ChatContextAttachment[] = [],
    clientTurnId?: string,
    recovery: ChatRecoveryOptions = {},
  ): Promise<ChatResponse> {
    const turnId = clientTurnId ?? createClientTurnId();
    const payload: Record<string, any> = {
      session_id: sessionId,
      client_turn_id: turnId,
      message,
      execution_constraints: constraints,
    };
    if (projectName) {
      payload.project_name = projectName;
  }

    if (modelOverride) {
      payload.model_override = modelOverride;
    }
    if (reasoningOverride && (reasoningOverride !== 'auto' || modelOverride)) payload.reasoning_override = reasoningOverride;
    if (contextObjectIds.length > 0) payload.context_object_ids = [...new Set(contextObjectIds)];
    if (contextAttachments.length > 0) payload.context_attachments = contextAttachments;

    const request = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    };
    const submit = async (timeout: number) => handleResponse<ChatResponse>(
      await apiFetch(`${BASE_URL}/v1/chat`, { ...request, signal: AbortSignal.timeout(timeout) })
    );
    if (!recovery.reconnect && recovery.maySubmit?.() !== false) {
      try {
        return await submit(45_000);
      } catch (error) {
        if (!isChatTransportError(error)) throw error;
      }
    }

    recovery.onReconnect?.();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt || !recovery.reconnect) {
        await new Promise<void>((resolve) => setTimeout(resolve, chatRecoveryDelay(attempt)));
      }
      let existing: ChatResponse | null;
      try {
        existing = await api.fetchChatTurn(sessionId, turnId);
      } catch (error) {
        // The first request may already be running. An authentication error
        // stops automatic recovery, but the turn ID is still needed after sign-in.
        if (!isChatTransportError(error)) throw new ChatConnectionError();
        continue;
      }
      if (existing) return existing;
      if (recovery.maySubmit?.() === false) continue;
      try {
        return await submit(15_000);
      } catch (error) {
        if (!isChatTransportError(error)) throw error;
      }
    }
    throw new ChatConnectionError();
  },

  async fetchChatTurn(sessionId: string, clientTurnId: string): Promise<ChatResponse | null> {
    const response = await apiFetch(
      `${BASE_URL}/v1/chat/turns/${encodeURIComponent(sessionId)}/${encodeURIComponent(clientTurnId)}`,
      { signal: AbortSignal.timeout(5_000), cache: 'no-store' },
    );
    if (response.status === 404) return null;
    return handleResponse(response);
  },

  async cancelChatTurn(sessionId: string, clientTurnId: string): Promise<{ run_id: string; status: 'cancellation_requested'; already_requested: boolean }> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/runs/cancel-turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId, client_turn_id: clientTurnId }),
      signal: AbortSignal.timeout(5_000),
    }));
  },

  async fetchPendingRoutingConfirmations(sessionId: string, pageSize = 25, cursor?: string | null): Promise<{
    items: RoutingConfirmationDetail[];
    nextCursor: string | null;
  }> {
    const params = new URLSearchParams({ session_id: sessionId, page_size: String(pageSize) });
    if (cursor) params.set('cursor', cursor);
    const response = await apiFetch(`${BASE_URL}/v1/routing-confirmations/pending?${params.toString()}`);
    return {
      items: await handleResponse<RoutingConfirmationDetail[]>(response),
      nextCursor: response.headers?.get('X-Next-Cursor') ?? null,
    };
  },

  async fetchWorkspaceLayout(projectName: string): Promise<WorkspaceLayout> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/workspace/projects/${encodeURIComponent(projectName)}/layout`));
  },

  async fetchRoutingConfirmation(id: string): Promise<RoutingConfirmationDetail> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/routing-confirmations/${encodeURIComponent(id)}`));
  },

  async decideRoutingConfirmation(
    id: string,
    decision: 'approved' | 'rejected',
    decisionNotes?: string,
  ): Promise<RoutingConfirmationDecisionResponse> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/routing-confirmations/${encodeURIComponent(id)}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision, ...(decisionNotes ? { decision_notes: decisionNotes } : {}) }),
    }));
  },

  async fetchApproval(approvalId: string): Promise<ApprovalDetail> {
    const res = await apiFetch(`${BASE_URL}/v1/approvals/${encodeURIComponent(approvalId)}`);
    return handleResponse<ApprovalDetail>(res);
  },

  async submitApproval(
    approvalId: string,
    decision: 'approved' | 'rejected' | 'edited',
    decisionNotes?: string,
    editedInput?: Record<string, any>
  ): Promise<ApprovalDecisionResponse> {
    const payload: Record<string, any> = { decision };
    if (decisionNotes) payload.decision_notes = decisionNotes;
    if (editedInput) payload.edited_input = editedInput;

    const res = await apiFetch(`${BASE_URL}/v1/approvals/${encodeURIComponent(approvalId)}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return handleResponse<ApprovalDecisionResponse>(res);
  },

  async fetchRunDetails(runId: string): Promise<RunDetail> {
    const path = `${BASE_URL}/v1/runs/${encodeURIComponent(runId)}`;
    let cursor: string | null = null;
    let run: RunDetail | null = null;
    const events: RunDetail['events'] = [];
    do {
      const params = new URLSearchParams({ page_size: '100' });
      if (cursor) params.set('cursor', cursor);
      const res = await apiFetch(`${path}?${params.toString()}`);
      const page = await handleResponse<RunDetail>(res);
      run ??= page;
      events.push(...page.events);
      cursor = res.headers?.get('X-Next-Cursor') ?? null;
    } while (cursor);
    return { ...run!, events };
  },

  async fetchRunResearch(runId: string): Promise<ResearchInspectorData> {
    const res = await apiFetch(`${BASE_URL}/v1/runs/${encodeURIComponent(runId)}/research`);
    return handleResponse<ResearchInspectorData>(res);
  },

  async fetchRunRouting(runId: string): Promise<{ run_id: string; decisions: RunRoutingDecision[] }> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/runs/${encodeURIComponent(runId)}/routing`));
  },

  async fetchMemories(projectName?: string, sessionId?: string, cursor?: string | null, includeInactive = false, memoryType?: string): Promise<{
    items: MemoryItem[];
    nextCursor: string | null;
  }> {
    const params = new URLSearchParams();
    if (projectName) params.append('project_name', projectName);
    if (sessionId) params.append('session_id', sessionId);
    if (includeInactive) params.set('include_inactive', 'true');
    if (memoryType) params.set('memory_type', memoryType);
    params.set('page_size', '25');
    if (cursor) params.set('cursor', cursor);

    const queryStr = params.toString() ? `?${params.toString()}` : '';
    const res = await apiFetch(`${BASE_URL}/v1/memory${queryStr}`);
    return {
      items: await handleResponse<MemoryItem[]>(res),
      nextCursor: res.headers?.get('X-Next-Cursor') ?? null,
    };
  },

  async fetchMemoryById(memoryId: string, projectName?: string, sessionId?: string): Promise<MemoryItem> {
    const params = new URLSearchParams();
    if (projectName) params.set('project_name', projectName);
    if (sessionId) params.set('session_id', sessionId);
    return handleResponse(await apiFetch(`${BASE_URL}/v1/memory/by-id/${encodeURIComponent(memoryId)}?${params.toString()}`));
  },

  async fetchProfileMemoryById(memoryId: string): Promise<MemoryItem> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/memory/profile/${encodeURIComponent(memoryId)}`));
  },

  async setProjectMemoryActive(projectName: string, memoryId: string, isActive: boolean): Promise<MemoryItem> {
    return handleResponse(await apiFetch(
      `${BASE_URL}/v1/memory/projects/${encodeURIComponent(projectName)}/${encodeURIComponent(memoryId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_active: isActive }),
      },
    ));
  },

  async editProjectMemory(projectName: string, memoryId: string, content: string): Promise<MemoryItem> {
    return handleResponse(await apiFetch(
      `${BASE_URL}/v1/memory/projects/${encodeURIComponent(projectName)}/${encodeURIComponent(memoryId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      },
    ));
  },

  async setProfileMemoryActive(memoryId: string, isActive: boolean): Promise<MemoryItem> {
    return handleResponse(await apiFetch(
      `${BASE_URL}/v1/memory/profile/${encodeURIComponent(memoryId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_active: isActive }),
      },
    ));
  },

  async fetchSkills(): Promise<SkillsListResponse> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/skills`));
  },

  async createSkill(payload: SkillCreatePayload): Promise<SkillRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/skills`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }));
  },

  async updateSkill(name: string, payload: SkillUpdatePayload): Promise<SkillRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/skills/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }));
  },

  async setSkillEnabled(name: string, enabled: boolean): Promise<SkillRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/skills/${encodeURIComponent(name)}/enabled`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    }));
  },

  async duplicateSkill(name: string, targetName?: string): Promise<SkillRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/skills/${encodeURIComponent(name)}/duplicate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(targetName ? { name: targetName } : {}),
    }));
  },

  async deleteSkill(name: string): Promise<void> {
    await handleResponse(await apiFetch(`${BASE_URL}/v1/skills/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }));
  },

  async fetchHooks(): Promise<HooksListResponse> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/hooks`));
  },

  async createHook(payload: HookCreatePayload): Promise<HookRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/hooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }));
  },

  async updateHook(hookId: string, payload: HookUpdatePayload): Promise<HookRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/hooks/${encodeURIComponent(hookId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }));
  },

  async setHookEnabled(hookId: string, enabled: boolean): Promise<HookRecord> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/hooks/${encodeURIComponent(hookId)}/enabled`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    }));
  },

  async deleteHook(hookId: string): Promise<void> {
    await handleResponse(await apiFetch(`${BASE_URL}/v1/hooks/${encodeURIComponent(hookId)}`, {
      method: 'DELETE',
    }));
  },

  async testHook(hookId: string, payload: HookTestPayload): Promise<HookTestResult> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/hooks/${encodeURIComponent(hookId)}/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }));
  },

  async fetchUserMemories(memoryType?: UserMemoryType): Promise<UserMemoryListResponse> {
    const query = memoryType ? `?memory_type=${encodeURIComponent(memoryType)}` : '';
    return handleResponse(await apiFetch(`${BASE_URL}/v1/user-memory${query}`));
  },

  async upsertUserMemory(payload: UserMemoryWritePayload): Promise<UserMemoryWriteResponse> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/user-memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }));
  },

  async updateUserMemory(name: string, payload: UserMemoryUpdatePayload): Promise<UserMemoryWriteResponse> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/user-memory/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }));
  },

  async deleteUserMemory(name: string): Promise<void> {
    await handleResponse(await apiFetch(`${BASE_URL}/v1/user-memory/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }));
  },

  async fetchProjectMemories(projectName: string, memoryType?: ProjectMemoryType): Promise<ProjectMemoryListResponse> {
    const query = memoryType ? `?memory_type=${encodeURIComponent(memoryType)}` : '';
    return handleResponse(await apiFetch(`${BASE_URL}/v1/projects/${encodeURIComponent(projectName)}/memory${query}`));
  },

  async upsertProjectMemory(projectName: string, payload: ProjectMemoryWritePayload): Promise<ProjectMemoryWriteResponse> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/projects/${encodeURIComponent(projectName)}/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }));
  },

  async updateProjectMemory(projectName: string, name: string, payload: ProjectMemoryUpdatePayload): Promise<ProjectMemoryWriteResponse> {
    return handleResponse(await apiFetch(`${BASE_URL}/v1/projects/${encodeURIComponent(projectName)}/memory/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }));
  },

  async deleteProjectMemory(projectName: string, name: string): Promise<void> {
    await handleResponse(await apiFetch(`${BASE_URL}/v1/projects/${encodeURIComponent(projectName)}/memory/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }));
  },
};
