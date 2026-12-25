import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ExecutionConstraints, LibraryPrivacy } from './types';
import { AuraCommandPalette } from './components/chat/AuraCommandPalette';
import { ProjectChatWorkspace } from './components/chat/ProjectChatWorkspace';
import { ApiAccessDialog } from './components/global/ApiAccessDialog';
import { ConversationView, type ConversationDirectoryFilter } from './components/global/ConversationView';
import type { FilePreviewRecord } from './components/global/FilePreviewView';
import { PreferencesView } from './components/global/PreferencesView';
import { Sidebar, type SidebarDestination } from './components/layout/Sidebar';
import { Topbar } from './components/layout/Topbar';
import { AppLockOverlay } from './components/layout/AppLockOverlay';
import type { AuraTab } from './components/layout/WorkspaceChrome';
import { ToastStack } from './components/ui/ToastStack';
import { DesktopRuntimeControl, type RuntimePhase } from './components/global/DesktopRuntimeControl';
import { isTauri } from '@tauri-apps/api/core';
import { RoutingConfirmationNotice } from './components/routing/RoutingConfirmationNotice';
import { initialNodes } from './data/mockData';
import { makeProjectBoard } from './data/projectBoards';
import {
  initialAutomations,
  initialChatThreads,
  initialLibraryItems,
  initialNotes,
  projectArtifacts,
  projects,
  type AutomationRecord,
  type ChatThreadRecord,
  type LibraryItem,
  type LibraryKind,
  type ProjectRecord,
  type WorkspaceNote,
} from './data/workspaceData';
import { deleteLocalFile, getLocalFile, libraryFileName, migrateDesktopLibrary, openLibraryFileInWindows, putLocalFile } from './lib/localFiles';
import { extractDocxText, MAX_LOCAL_DOCX_BYTES } from './lib/docxText';
import { extractXlsxText, MAX_LOCAL_XLSX_BYTES } from './lib/xlsxText';
import { extractPdfText, MAX_CONTEXT_FILE_CHARS, MAX_LOCAL_PDF_BYTES } from './lib/pdfText';
import { extractImageText, MAX_LOCAL_IMAGE_BYTES } from './lib/imageText';
import { extractPptxText, MAX_LOCAL_PPTX_BYTES } from './lib/pptxText';
import { extractEpubText, MAX_LOCAL_EPUB_BYTES } from './lib/epubText';
import { extractHtmlText, MAX_HTML_INPUT_BYTES } from './lib/htmlText';
import { extractLocalTextFile, MAX_LOCAL_TEXT_FILE_BYTES } from './lib/localTextFile';
import { extractRtfText, MAX_LOCAL_RTF_BYTES } from './lib/rtfText';
import { executionErrorText } from './lib/executionError';
import { hasAppPin } from './lib/appLock';
import { workspaceRecordsForRuntime } from './lib/workspaceBootstrap';
import {
  compiledContextTokenCount,
  compiledContextTokenCountFromManifest,
  contextProvenanceFromManifest,
  contextProvenanceFromRunEvents,
  projectMemoryUpdatesFromRunEvents,
  routingSummaryFromProvenance,
  routingSummaryFromRunEvents,
  userMemoryUpdatesFromRunEvents,
} from './lib/contextProvenance';
import {
  canOpenConnectedFileInWindows,
  listDirectoryConnections,
  openConnectedFileInWindows,
  pickDirectoryConnection,
  removeDirectoryConnection,
  supportsDirectoryPicker,
  openIndexedFolderFile,
  searchDirectoryIndexes,
  type DirectoryConnection,
  type IndexedFolderFile,
  type ConnectedFileLocation,
} from './lib/folderConnections';
import { API_AUTH_REQUIRED_EVENT, ApiError, ChatConnectionError, api, chatRecoveryDelay, createClientTurnId, getApiToken, isChatTransportError, setApiToken } from './services/api';
import { extractPlanFromRunEvents, mapRunEventsToExecutionSteps, planFromTaskPayload } from './lib/executionEvents';
import type {
  ApprovalDetail,
  AuraFlowNode,
  ChatContextAttachment,
  ChatMessage,
  ExecutionStep,
  MemoryItem,
  ModelCatalog,
  ResearchInspectorData,
  RunDetail,
  ToastMessage,
  WorkspaceNoteRecord,
  StudySessionRecord,
  StudyCardRecord,
  StudyCardRating,
  WorkspaceLibraryReferenceRecord,
  WorkspaceProjectRecord,
  WorkspaceSearchResult,
  AutomationRecordResponse,
  WorkspaceMode,
  ReasoningSelection,
  RunRoutingDecision,
  SessionMessage,
  SessionSummary,
} from './types';

const BoardCanvas = lazy(async () => {
  const module = await import('./components/board/BoardCanvas');
  return { default: module.BoardCanvas };
});
const AutomationsView = lazy(() => import('./components/global/AutomationsView').then((module) => ({ default: module.AutomationsView })));
const GlobalHome = lazy(() => import('./components/global/GlobalHome').then((module) => ({ default: module.GlobalHome })));
const LibraryView = lazy(() => import('./components/global/LibraryView').then((module) => ({ default: module.LibraryView })));
const ConnectedFolderView = lazy(() => import('./components/global/ConnectedFolderView').then((module) => ({ default: module.ConnectedFolderView })));
const FilePreviewView = lazy(() => import('./components/global/FilePreviewView').then((module) => ({ default: module.FilePreviewView })));
const NotesView = lazy(() => import('./components/global/NotesView').then((module) => ({ default: module.NotesView })));
const ProjectsView = lazy(() => import('./components/global/ProjectsView').then((module) => ({ default: module.ProjectsView })));
const StudyView = lazy(() => import('./components/global/StudyView').then((module) => ({ default: module.StudyView })));
const WorkspaceSearchView = lazy(() => import('./components/global/WorkspaceSearchView').then((module) => ({ default: module.WorkspaceSearchView })));
const ProjectFilesView = lazy(() => import('./components/home/ProjectFilesView').then((module) => ({ default: module.ProjectFilesView })));
const ProjectHome = lazy(() => import('./components/home/ProjectHome').then((module) => ({ default: module.ProjectHome })));
const ProjectMemoryManager = lazy(() => import('./components/global/ProjectMemoryManager').then((module) => ({ default: module.ProjectMemoryManager })));
const ProjectNavigation = lazy(() => import('./components/home/ProjectNavigation').then((module) => ({ default: module.ProjectNavigation })));
const InspectorPanel = lazy(() => import('./components/layout/InspectorPanel').then((module) => ({ default: module.InspectorPanel })));

type WorkspaceSurface =
  | 'global-home'
  | 'conversation'
  | 'preferences'
  | 'search-results'
  | 'library'
  | 'notes'
  | 'study'
  | 'automations'
  | 'projects'
  | 'project-overview'
  | 'project-files'
  | 'project-memory'
  | 'folder-viewer'
  | 'file-viewer'
  | 'workspace';

const STORAGE = {
  library: 'aura-v7-library',
  notes: 'aura-v7-notes',
  automations: 'aura-v7-automations',
  chats: 'aura-v7-chats',
  conversationModelSettings: 'kuractus-v16-conversation-model-settings',
};

async function buildContextAttachments(contextFileContentIds: string[], libraryItems: LibraryItem[]): Promise<ChatContextAttachment[]> {
  const uniqueIds = [...new Set(contextFileContentIds)];
  if (uniqueIds.length > 5) throw new Error('Choose up to five local files for one message.');

  const attachments: ChatContextAttachment[] = [];
  let totalAttachmentChars = 0;
  for (const objectId of uniqueIds) {
    const item = libraryItems.find((candidate) => candidate.id === objectId);
    const isPdf = item?.kind === 'PDF';
    const isDocx = item?.kind === 'DOCX';
    const isXlsx = item?.kind === 'XLSX';
    const isImage = item?.kind === 'IMAGE';
    const isPptx = item?.kind === 'PPTX';
    const isEpub = item?.kind === 'EPUB';
    const isRtf = item?.kind === 'RTF';
    const isHtml = item?.kind === 'HTML';
    const isPlainText = Boolean(item && ['TXT', 'MD', 'CSV', 'JSON'].includes(item.kind));
    const supportedText = Boolean(item && ['TXT', 'MD', 'CSV', 'JSON', 'HTML', 'RTF'].includes(item.kind));
    if (!item?.blobKey || (!supportedText && !isPdf && !isDocx && !isXlsx && !isImage && !isPptx && !isEpub)) {
      throw new Error('This browser does not have a supported local text, PDF, Word document, spreadsheet, presentation, e-book, or image copy of one selected file.');
    }
    const blob = await getLocalFile(item.blobKey);
    const maxBytes = isPdf ? MAX_LOCAL_PDF_BYTES : isDocx ? MAX_LOCAL_DOCX_BYTES : isXlsx ? MAX_LOCAL_XLSX_BYTES : isImage ? MAX_LOCAL_IMAGE_BYTES : isPptx ? MAX_LOCAL_PPTX_BYTES : isEpub ? MAX_LOCAL_EPUB_BYTES : isHtml ? MAX_HTML_INPUT_BYTES : isRtf ? MAX_LOCAL_RTF_BYTES : MAX_LOCAL_TEXT_FILE_BYTES;
    if (!blob || blob.size > maxBytes) {
      throw new Error(isPdf || isDocx || isXlsx || isImage || isPptx || isEpub
        ? `A selected local ${isPdf ? 'PDF' : isDocx ? 'Word document' : isXlsx ? 'spreadsheet' : isImage ? 'image' : isPptx ? 'presentation' : 'e-book'} is missing or exceeds the 10 MB browser parsing limit.`
        : isHtml || isRtf || isPlainText ? `A selected local ${isHtml ? 'HTML' : isRtf ? 'RTF' : 'text'} file is missing or exceeds the 80,000-byte browser parsing limit.` : 'A selected local file is missing or exceeds the 20,000-character text limit.');
    }
    const fileText = isPdf ? await extractPdfText(blob) : isDocx ? await extractDocxText(blob) : isXlsx ? await extractXlsxText(blob) : isImage ? await extractImageText(blob) : isPptx ? await extractPptxText(blob) : isEpub ? await extractEpubText(blob) : isHtml ? await extractHtmlText(blob) : isRtf ? await extractRtfText(blob) : await extractLocalTextFile(blob);
    const fileCharacterCount = Array.from(fileText).length;
    if (!fileText.trim() || fileCharacterCount > MAX_CONTEXT_FILE_CHARS) {
      throw new Error(`A selected local file is empty or exceeds the ${MAX_CONTEXT_FILE_CHARS.toLocaleString('en-US')}-character text limit.`);
    }
    totalAttachmentChars += fileCharacterCount;
    if (totalAttachmentChars > 40_000) throw new Error('Selected file text exceeds the 40,000-character total limit.');
    attachments.push({ object_id: objectId, text: fileText });
  }
  return attachments;
}

function initialModeFromUrl(): WorkspaceMode {
  const value = new URLSearchParams(window.location.search).get('mode');
  return value === 'board' || value === 'split' || value === 'chat' ? value : 'chat';
}

function loadStored<T>(key: string, fallback: T): T {
  try {
    const value = window.localStorage.getItem(key);
    return value ? JSON.parse(value) as T : fallback;
  } catch {
    return fallback;
  }
}

function noteUpdatedLabel(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return 'today';
  const age = Math.max(0, Date.now() - timestamp);
  if (age < 60_000) return 'just now';
  if (age < 60 * 60_000) return `${Math.floor(age / 60_000)}m ago`;
  if (age < 24 * 60 * 60_000) return `${Math.floor(age / (60 * 60_000))}h ago`;
  if (age < 48 * 60 * 60_000) return 'yesterday';
  return new Date(timestamp).toLocaleDateString();
}

function workspaceNoteFromRecord(record: WorkspaceNoteRecord, projectCatalog: ProjectRecord[] = projects): WorkspaceNote {
  return {
    id: record.id,
    title: record.title,
    body: record.body,
    updated: noteUpdatedLabel(record.updated_at),
    tags: record.tags,
    projectIds: record.project_names.map((name) => projectCatalog.find((project) => project.name === name)?.id ?? name),
    pinned: record.pinned,
    privacyPolicy: record.privacy_policy ?? undefined,
    source: 'live',
  };
}

function statusLabelFromRunStatus(runStatus?: string | null): string | undefined {
  if (runStatus === 'failed') return 'Failed';
  if (runStatus === 'cancelled') return 'Cancelled';
  if (runStatus === 'completed') return 'Completed';
  return undefined;
}

function hydrateSessionMessage(message: SessionMessage): ChatMessage {
  const manifest = message.context_manifest;
  const stepCount = typeof message.execution_step_count === 'number' ? message.execution_step_count : 0;
  const isAssistant = message.role === 'assistant';
  const runId = message.run_id ?? message.runId;
  const executionLabel = message.executionLabel
    ?? (isAssistant && runId && stepCount > 0 ? `Kuractus · ${stepCount} steps` : undefined);
  return {
    ...message,
    runId,
    branch: message.branch ?? 'Root',
    status: message.status ?? (isAssistant ? statusLabelFromRunStatus(message.run_status) : undefined),
    executionLabel,
    plan: isAssistant
      ? (message.plan ?? planFromTaskPayload(message.task_plan ?? undefined, { active: false }))
      : message.plan,
    provenance: contextProvenanceFromManifest(manifest),
    contextTokens: compiledContextTokenCountFromManifest(manifest),
    contextObjectIds: manifest?.objects?.filter((item) => item.selected_by_user).map((item) => item.object_id),
    ...routingSummaryFromProvenance(message.routing_provenance),
  };
}

function latestSelectedContextObjectIds(messages: SessionMessage[]): string[] | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const objects = messages[index]?.context_manifest?.objects;
    if (!objects) continue;
    return [...new Set(objects
      .filter((item) => item.selected_by_user === true && typeof item.object_id === 'string' && item.object_id.trim().length > 0)
      .map((item) => item.object_id))];
  }
  return undefined;
}

function workspaceNotePayload(note: WorkspaceNote, projectCatalog: ProjectRecord[] = projects): Omit<WorkspaceNoteRecord, 'id' | 'created_at' | 'updated_at' | 'revision'> {
  return {
    title: note.title,
    body: note.body,
    tags: note.tags,
    project_names: note.projectIds.map((id) => projectCatalog.find((project) => project.id === id)?.name ?? id),
    pinned: note.pinned === true,
    ...(note.privacyPolicy === undefined
      ? { privacy_policy: null }
      : ['public', 'internal', 'confidential', 'local_only'].includes(note.privacyPolicy)
        ? { privacy_policy: note.privacyPolicy }
        : {}),
  };
}

function workspaceNoteFingerprint(note: WorkspaceNote): string {
  return JSON.stringify({
    title: note.title,
    body: note.body,
    tags: note.tags,
    projectIds: [...note.projectIds].sort(),
    pinned: note.pinned === true,
    privacyPolicy: note.privacyPolicy ?? null,
  });
}

function workspaceLibraryFromRecord(record: WorkspaceLibraryReferenceRecord, projectCatalog: ProjectRecord[] = projects): LibraryItem {
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    collection: record.collection,
    detail: record.detail,
    updated: noteUpdatedLabel(record.updated_at),
    tags: record.tags,
    projectLinks: record.project_names.map((name) => projectCatalog.find((project) => project.name === name)?.id ?? name),
    source: 'imported',
    syncState: 'synced',
    revision: record.revision,
    size: record.size ?? undefined,
    mimeType: record.mime_type ?? undefined,
    fileName: record.file_name ?? undefined,
    blobKey: record.storage_status === 'requires_original' ? undefined : `local-${record.id}`,
    privacyPolicy: record.privacy_policy,
    storageStatus: record.storage_status,
  };
}

function workspaceLibraryPayload(item: LibraryItem, projectCatalog: ProjectRecord[] = projects) {
  return {
    name: item.name,
    kind: item.kind,
    collection: item.collection,
    detail: item.detail,
    tags: item.tags,
    project_names: (item.projectLinks ?? []).map((id) => projectCatalog.find((project) => project.id === id)?.name ?? id),
    size: item.size,
    mime_type: item.mimeType,
    file_name: item.fileName,
    privacy_policy: item.privacyPolicy,
  };
}

function projectFromRecord(record: WorkspaceProjectRecord, index: number): ProjectRecord {
  const accents: ProjectRecord['accent'][] = ['cyan', 'purple', 'amber', 'green'];
  return {
    id: record.id,
    name: record.name,
    subtitle: record.subtitle || 'Personal project workspace',
    status: 'active',
    accent: accents[index % accents.length],
    updated: noteUpdatedLabel(record.updated_at),
    meta: 'New project · 0 chats',
    thesis: 'No project thesis added yet.',
    next: 'Start a chat or add a file to build project context.',
    archived: Boolean(record.archived_at),
    revision: record.revision,
    source: 'user',
  };
}

function loadLibrary(isDesktop: boolean): LibraryItem[] {
  const stored = workspaceRecordsForRuntime(loadStored<LibraryItem[]>(STORAGE.library, []), isDesktop);
  const fixtures = isDesktop ? [] : initialLibraryItems;
  if (!stored.length) return fixtures.map((item) => ({ ...item, projectLinks: [...(item.projectLinks ?? [])] }));
  const storedById = new Map(stored.map((item) => [item.id, item]));
  const builtIns = fixtures.map((item) => ({ ...item, ...(storedById.get(item.id) ?? {}), href: item.href, source: 'bundled' as const }));
  const imported = stored.filter((item) => item.source === 'imported');
  return [...builtIns, ...imported];
}

function inferLibraryKind(file: File): LibraryKind {
  const ext = file.name.split('.').pop()?.toLowerCase();
  if (ext === 'html' || ext === 'htm' || file.type === 'text/html') return 'HTML';
  if (ext === 'pdf' || file.type === 'application/pdf') return 'PDF';
  if (ext === 'docx') return 'DOCX';
  if (ext === 'xlsx') return 'XLSX';
  if (ext === 'pptx') return 'PPTX';
  if (ext === 'epub') return 'EPUB';
  if (ext === 'rtf' || file.type === 'application/rtf' || file.type === 'text/rtf') return 'RTF';
  if (ext === 'md' || ext === 'markdown') return 'MD';
  if (ext === 'csv') return 'CSV';
  if (ext === 'json' || file.type === 'application/json') return 'JSON';
  if (file.type.startsWith('image/')) return 'IMAGE';
  if (ext === 'txt' || file.type.startsWith('text/')) return 'TXT';
  return 'FILE';
}

function stripExtension(name: string) {
  return name.replace(/\.[^.]+$/, '');
}

interface AppTab extends AuraTab {
  surface: WorkspaceSurface;
  projectId?: string | null;
  connectionId?: string | null;
  previewId?: string | null;
  mode?: WorkspaceMode;
}

const AURA_TAB: AppTab = { id: 'aura', title: 'Kuractus', subtitle: 'Personal workspace', kind: 'home', surface: 'global-home', closable: false, projectId: null, connectionId: null, previewId: null };
const isDesktopApp = isTauri();
const runtimeProjects = isDesktopApp ? [] : projects;
const STANDALONE_CONVERSATIONS = '__standalone_conversations__';

interface AppProps {
  initialRuntimePhase?: RuntimePhase | null;
  initialDesktopSettingsRequest?: number;
}

function threadFromSession(session: SessionSummary, projectId: string | null, existing?: ChatThreadRecord): ChatThreadRecord {
  return {
    ...existing,
    id: existing?.id ?? `session-${session.id}`,
    sessionId: session.id,
    projectId,
    projectName: session.project_name ?? undefined,
    title: session.title,
    summary: existing?.summary ?? 'Saved conversation',
    messages: existing?.messages ?? [],
    updated: noteUpdatedLabel(session.updated_at),
    updatedAt: session.updated_at,
    source: 'live',
  };
}

export default function App({ initialRuntimePhase = null, initialDesktopSettingsRequest = 0 }: AppProps = {}) {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const [mode, setMode] = useState<WorkspaceMode>(initialModeFromUrl);
  const [surface, setSurface] = useState<WorkspaceSurface>('global-home');
  const [conversationDirectoryOpen, setConversationDirectoryOpen] = useState(false);
  const [conversationDirectoryFilter, setConversationDirectoryFilter] = useState<ConversationDirectoryFilter>('all');
  const [activeNav, setActiveNav] = useState<SidebarDestination | null>('home');
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [projectCreateRequest, setProjectCreateRequest] = useState(0);
  const [desktopSettingsRequest, setDesktopSettingsRequest] = useState(initialDesktopSettingsRequest);
  const [providerSettingsRequest, setProviderSettingsRequest] = useState(0);
  const [pendingConversationAction, setPendingConversationAction] = useState<
    | { kind: 'start'; projectId: string; prompt: string; constraints?: ExecutionConstraints; contextFileContentIds?: string[]; modelOverride?: string | null; reasoningOverride?: ReasoningSelection | null }
    | { kind: 'open'; projectId: string; threadId: string }
    | null
  >(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [runtimePhase, setRuntimePhase] = useState<RuntimePhase | null>(initialRuntimePhase);
  const [apiAccessOpen, setApiAccessOpen] = useState(false);
  const [appLockOpen, setAppLockOpen] = useState(() => hasAppPin());
  const [auraOpen, setAuraOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(params.get('inspector') === '1');
  const [inspectorFocusRunId, setInspectorFocusRunId] = useState<string | null>(null);
  const [inspectorFocusContextRunId, setInspectorFocusContextRunId] = useState<string | null>(null);
  const [focusedMessageId, setFocusedMessageId] = useState<string | null>(null);
  const [focusMessageRequestId, setFocusMessageRequestId] = useState(0);
  const [focusNodeId, setFocusNodeId] = useState<string | null>(params.get('focus'));
  const [focusRequestId, setFocusRequestId] = useState(0);
  const requestBoardNodeFocus = useCallback((nodeId: string) => {
    setFocusNodeId(nodeId);
    setFocusRequestId((current) => current + 1);
  }, []);
  const [selectedNode, setSelectedNode] = useState<AuraFlowNode | undefined>(() => isDesktopApp ? undefined : initialNodes.find((node) => node.id === params.get('focus')));
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const toastTimers = useRef(new Map<number, number>());
  const toastKeys = useRef(new Set<string>());
  useEffect(() => {
    const requestApiAccess = () => setApiAccessOpen(true);
    window.addEventListener(API_AUTH_REQUIRED_EVENT, requestApiAccess);
    return () => window.removeEventListener(API_AUTH_REQUIRED_EVENT, requestApiAccess);
  }, []);
  const [workspaceSearch, setWorkspaceSearch] = useState<{ query: string; projectName: string | null; results: WorkspaceSearchResult[]; nextCursor: string | null; loading: boolean; loadingMore: boolean; error: string | null }>({ query: '', projectName: null, results: [], nextCursor: null, loading: false, loadingMore: false, error: null });
  const [focusedWorkspaceNoteId, setFocusedWorkspaceNoteId] = useState<string | null>(null);
  const [focusedLibraryItemId, setFocusedLibraryItemId] = useState<string | null>(null);
  const [focusedStudySessionId, setFocusedStudySessionId] = useState<string | null>(null);
  const workspaceSearchRequest = useRef(0);

  const [libraryItems, setLibraryItems] = useState<LibraryItem[]>(() => loadLibrary(isDesktopApp));
  const [libraryNextCursor, setLibraryNextCursor] = useState<string | null>(null);
  const [libraryPageLoading, setLibraryPageLoading] = useState(false);
  const [libraryPageError, setLibraryPageError] = useState<string | null>(null);
  const [librarySearch, setLibrarySearch] = useState<{
    query: string;
    items: LibraryItem[];
    nextCursor: string | null;
    loading: boolean;
    error: string | null;
  }>({ query: '', items: [], nextCursor: null, loading: false, error: null });
  const librarySearchRequest = useRef(0);
  const [projectFilesSearch, setProjectFilesSearch] = useState<{
    query: string;
    items: LibraryItem[];
    nextCursor: string | null;
    loading: boolean;
    error: string | null;
  }>({ query: '', items: [], nextCursor: null, loading: false, error: null });
  const projectFilesSearchRequest = useRef(0);
  const [projectLibraryCandidates, setProjectLibraryCandidates] = useState<{
    query: string;
    items: LibraryItem[];
    nextCursor: string | null;
    loading: boolean;
    error: string | null;
  }>({ query: '', items: [], nextCursor: null, loading: false, error: null });
  const projectLibraryCandidatesRequest = useRef(0);
  const libraryLoaded = useRef(false);
  const libraryInitialRequested = useRef(false);
  const [userProjects, setUserProjects] = useState<ProjectRecord[]>([]);
  const [directoryConnections, setDirectoryConnections] = useState<DirectoryConnection[]>([]);
  const [activeConnectionId, setActiveConnectionId] = useState<string | null>(null);
  const [filePreviews, setFilePreviews] = useState<Record<string, FilePreviewRecord>>({});
  const [tabs, setTabs] = useState<AppTab[]>([AURA_TAB]);
  const [activeTabId, setActiveTabId] = useState(AURA_TAB.id);
  const [notes, setNotes] = useState<WorkspaceNote[]>(() => workspaceRecordsForRuntime(loadStored(STORAGE.notes, initialNotes), isDesktopApp));
  const [notesProjectScopeId, setNotesProjectScopeId] = useState<string | null>(null);
  const [noteConflicts, setNoteConflicts] = useState<Record<string, { loading: boolean; error?: string }>>({});
  const [workspaceSummary, setWorkspaceSummary] = useState<Awaited<ReturnType<typeof api.fetchWorkspaceSummary>>>(() => ({
    note_count: 0,
    library_count: 0,
    linked_library_count: 0,
    project_name: null,
    project_note_count: 0,
    project_library_count: 0,
  }));
  const [notesNextCursor, setNotesNextCursor] = useState<string | null>(null);
  const [notesPageLoading, setNotesPageLoading] = useState(false);
  const [notesPageError, setNotesPageError] = useState<string | null>(null);
  const [studySessions, setStudySessions] = useState<StudySessionRecord[]>([]);
  const [studySessionsNextCursor, setStudySessionsNextCursor] = useState<string | null>(null);
  const [loadingOlderStudySessions, setLoadingOlderStudySessions] = useState(false);
  const [studySessionsLoadError, setStudySessionsLoadError] = useState<string | null>(null);
  const [studyCards, setStudyCards] = useState<StudyCardRecord[]>([]);
  const [studyCardsNextCursor, setStudyCardsNextCursor] = useState<string | null>(null);
  const [loadingOlderStudyCards, setLoadingOlderStudyCards] = useState(false);
  const [studyCardsLoadError, setStudyCardsLoadError] = useState<string | null>(null);
  const [dueStudyCards, setDueStudyCards] = useState<StudyCardRecord[]>([]);
  const [dueStudyCardsNextCursor, setDueStudyCardsNextCursor] = useState<string | null>(null);
  const [loadingDueStudyCards, setLoadingDueStudyCards] = useState(false);
  const [loadingOlderDueStudyCards, setLoadingOlderDueStudyCards] = useState(false);
  const [dueStudyCardsLoadError, setDueStudyCardsLoadError] = useState<string | null>(null);
  const studySessionsLoaded = useRef(false);
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const notesLoaded = useRef(false);
  const notesInitialRequested = useRef(false);
  const noteSyncTimers = useRef(new Map<string, number>());
  const noteCreateInFlight = useRef(new Set<string>());
  const noteUpdateInFlight = useRef(new Set<string>());
  const savedNoteFingerprints = useRef(new Map<string, string>());
  const savedNotePrivacyPolicies = useRef(new Map<string, WorkspaceNote['privacyPolicy']>());
  const savedNoteRevisions = useRef(new Map<string, number>());
  const deletedWorkspaceNoteIds = useRef(new Set<string>());
  const [automations, setAutomations] = useState<AutomationRecord[]>(() => workspaceRecordsForRuntime(loadStored(STORAGE.automations, initialAutomations), isDesktopApp));
  const automationsLoaded = useRef(false);
  const automationInitialAttempted = useRef(false);
  const [automationSummary, setAutomationSummary] = useState(() => {
    const initial = workspaceRecordsForRuntime(loadStored<AutomationRecord[]>(STORAGE.automations, initialAutomations), isDesktopApp);
    const live = initial.filter((item) => item.source === 'live');
    return { total: live.length, enabled: live.filter((item) => item.enabled).length };
  });
  const [automationCursor, setAutomationCursor] = useState<string | null>(null);
  const [includeArchivedAutomations, setIncludeArchivedAutomations] = useState(false);
  const [automationPageLoading, setAutomationPageLoading] = useState(false);
  const [automationPageError, setAutomationPageError] = useState<string | null>(null);
  const automationPageRequest = useRef(false);
  const automationArchiveRequests = useRef(new Set<string>());
  const [storedThreads] = useState(() => loadStored<ChatThreadRecord[]>(STORAGE.chats, isDesktopApp ? [] : initialChatThreads));
  const [chatThreads, setChatThreads] = useState<ChatThreadRecord[]>(() => isDesktopApp ? [] : storedThreads
    .map((thread) => ({ ...thread, loadingOlderMessages: false })));
  const [sessionCatalogError, setSessionCatalogError] = useState<string | null>(null);
  const [sessionCatalogLoading, setSessionCatalogLoading] = useState(false);
  const [sessionCatalogRevision, setSessionCatalogRevision] = useState(0);
  const sessionCatalogChange = useRef(0);
  const refreshSessionCatalog = useCallback(() => {
    sessionCatalogChange.current += 1;
    setSessionCatalogRevision((current) => current + 1);
  }, []);
  const [workspaceGraphRevisions, setWorkspaceGraphRevisions] = useState<Record<string, number>>({});
  const notifyWorkspaceGraphChanged = useCallback((projectName: string) => {
    setWorkspaceGraphRevisions((current) => ({ ...current, [projectName]: (current[projectName] ?? 0) + 1 }));
  }, []);
  const [activeThreadByProject, setActiveThreadByProject] = useState<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    runtimeProjects.forEach((project) => {
      const first = initialChatThreads.find((thread) => thread.projectId === project.id);
      if (first) map[project.id] = first.id;
    });
    return map;
  });

  const projectCatalog = useMemo(() => [...userProjects, ...runtimeProjects], [userProjects]);
  const activeProjectCatalog = useMemo(() => projectCatalog.filter((project) => !project.archived), [projectCatalog]);
  const activeProject = projectCatalog.find((project) => project.id === activeProjectId) ?? null;

  const workspaceSummaryRefreshKey = JSON.stringify({
    project: activeProject?.name ?? null,
    notes: notes.map((note) => `${note.id}:${note.projectIds.join(',')}`),
    library: libraryItems.map((item) => `${item.id}:${(item.projectLinks ?? []).join(',')}`),
  });
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      void api.fetchWorkspaceSummary(activeProject?.name).then((summary) => {
        if (active) setWorkspaceSummary(summary);
      }).catch(() => {});
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [activeProject?.name, workspaceSummaryRefreshKey]);

  useEffect(() => {
    void api.fetchAutomationSummary().then(setAutomationSummary).catch(() => {});
  }, []);

  const allConversations = surface === 'conversation' && activeTabId === 'conversations';
  const shouldSyncSessions = isDesktopApp
    ? runtimePhase === 'ready'
    : (surface === 'conversation' && conversationDirectoryOpen) || (surface === 'global-home' && userProjects.length > 0);
  useEffect(() => {
    if (!shouldSyncSessions) return;
    let active = true;
    const generation = sessionCatalogChange.current;
    setSessionCatalogLoading(true);
    setSessionCatalogError(null);
    void api.fetchAllSessions().then((sessions) => {
      if (!active || generation !== sessionCatalogChange.current) return;
      const projectIds = new Map(projectCatalog.map((project) => [project.name, project.id]));
      const saved = new Map(storedThreads.filter((thread) => thread.sessionId).map((thread) => [thread.sessionId!, {
        ...thread, messages: [], messagesNextCursor: null, loadingOlderMessages: false,
        initialContextObjectIds: undefined, initialContextFileContentIds: undefined,
      }]));
      setChatThreads((current) => {
        const previous = new Map(current.filter((thread) => thread.sessionId).map((thread) => [thread.sessionId!, thread]));
        const canonical = sessions.map((session) => threadFromSession(session,
          session.project_name ? projectIds.get(session.project_name) ?? null : null,
          previous.get(session.id) ?? saved.get(session.id)));
        return [...canonical, ...current.filter((thread) => thread.source !== 'live' && !thread.sessionId)];
      });
    }).catch(() => {
      if (active) setSessionCatalogError('Could not load saved conversations. Retry to continue.');
    }).finally(() => { if (active) setSessionCatalogLoading(false); });
    return () => { active = false; };
  }, [projectCatalog, sessionCatalogRevision, shouldSyncSessions, storedThreads]);

  useEffect(() => {
    if (!userProjects.length) return;
    const idByName = new Map(userProjects.map((project) => [project.name, project.id]));
    setLibraryItems((current) => current.map((item) => ({
      ...item,
      projectLinks: item.projectLinks?.map((id) => idByName.get(id) ?? id),
    })));
    const normalizedNotes = notesRef.current.map((note) => ({
      ...note,
      projectIds: note.projectIds.map((id) => idByName.get(id) ?? id),
    }));
    notesRef.current = normalizedNotes;
    setNotes(normalizedNotes);
  }, [userProjects]);
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? AURA_TAB;
  const activeFilePreview = activeTab.previewId ? filePreviews[activeTab.previewId] ?? null : null;
  const nativePreviewFileName = isDesktopApp && activeFilePreview
    ? activeFilePreview.libraryFile?.name ?? (activeFilePreview.connectedFile ? activeFilePreview.name : undefined)
    : undefined;
  const projectThreads = useMemo(() => chatThreads.filter((thread) => thread.projectId === activeProjectId), [activeProjectId, chatThreads]);
  const workspaceGraphProjectName = activeProject && (activeProject.source === 'user' || projectThreads.some((thread) => thread.source === 'live')) ? activeProject.name : null;
  const workspaceSessionIds = useMemo(() => projectThreads
    .filter((thread) => thread.source === 'live' && thread.sessionId)
    .map((thread) => thread.sessionId!), [projectThreads]);
  const workspaceGraphRevision = activeProject ? workspaceGraphRevisions[activeProject.name] ?? 0 : 0;
  const activeThreadScope = activeProjectId ?? (allConversations ? STANDALONE_CONVERSATIONS : null);
  const activeThreadId = activeThreadScope
    ? projectThreads.find((thread) => thread.id === activeThreadByProject[activeThreadScope])?.id ?? projectThreads[0]?.id ?? null
    : null;
  const genericBoard = useMemo(() => !isDesktopApp && activeProject && activeProject.id !== 'stateful' ? makeProjectBoard(activeProject) : null, [activeProject]);

  useEffect(() => window.localStorage.setItem(STORAGE.library, JSON.stringify(libraryItems)), [libraryItems]);
  useEffect(() => window.localStorage.setItem(STORAGE.notes, JSON.stringify(notes)), [notes]);
  useEffect(() => window.localStorage.setItem(STORAGE.automations, JSON.stringify(automations)), [automations]);
  useEffect(() => window.localStorage.setItem(STORAGE.chats, JSON.stringify(chatThreads)), [chatThreads]);
  useEffect(() => {
    let cancelled = false;
    void listDirectoryConnections().then((items) => { if (!cancelled) setDirectoryConnections(items); });
    return () => { cancelled = true; };
  }, []);

  // ── Per-thread live execution state ──────────────────────────────────────
  // Each live-execution key is scoped to the thread that originated it.
  // This prevents run/approval/research state from leaking across threads.
  interface ThreadLiveState {
    runId: string | null;
    runStatus: string | null;
    clientTurnId?: string | null;
    connection?: 'reconnecting' | 'disconnected' | null;
    cancelRetry?: boolean;
    approval: ApprovalDetail | null;
    runDetail: RunDetail | null;
    researchData: ResearchInspectorData | null;
    routingData: RunRoutingDecision[] | null;
    routingConfirmation: { id: string; provider: string; model: string } | null;
  }

  const pendingChatTurns = useRef(new Map<string, {
    resume: (reconnect: boolean) => Promise<void>;
    stopRequested: boolean;
  }>());
  const [retryRunConnection, setRetryRunConnection] = useState(0);

  // Live Backend State
  const [catalog, setCatalog] = useState<ModelCatalog>({ providers: [] });
  const [sessionNextCursor, setSessionNextCursor] = useState<string | null>(null);
  const [sessionPageLoading, setSessionPageLoading] = useState(false);
  const [sessionPageError, setSessionPageError] = useState<string | null>(null);
  const sessionPageRequestId = useRef(0);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [profileMemories, setProfileMemories] = useState<MemoryItem[] | null>(null);
  const [profileMemoryNextCursor, setProfileMemoryNextCursor] = useState<string | null>(null);
  const [profileMemoryLoading, setProfileMemoryLoading] = useState(false);
  const [profileMemoryError, setProfileMemoryError] = useState<string | null>(null);
  const [memoryNextCursor, setMemoryNextCursor] = useState<string | null>(null);
  const [memoryPageLoading, setMemoryPageLoading] = useState(false);
  const [memoryPageError, setMemoryPageError] = useState<string | null>(null);
  const memoryPageRequestId = useRef(0);
  const profileMemoryRequestId = useRef(0);
  const [conversationModelSettings, setConversationModelSettings] = useState<Record<string, { model: string | null; reasoning: ReasoningSelection | null }>>(() => loadStored(STORAGE.conversationModelSettings, {}));
  useEffect(() => {
    window.localStorage.setItem(STORAGE.conversationModelSettings, JSON.stringify(conversationModelSettings));
  }, [conversationModelSettings]);

  const loadMemoryPage = useCallback(async (projectName: string, cursor?: string | null, append = false) => {
    const requestId = ++memoryPageRequestId.current;
    setMemoryPageLoading(true);
    setMemoryPageError(null);
    try {
      const page = await api.fetchMemories(projectName, undefined, cursor, true);
      if (requestId !== memoryPageRequestId.current) return;
      setMemories((current) => append
        ? [...current, ...page.items.filter((item) => !current.some((loaded) => loaded.id === item.id))]
        : page.items);
      setMemoryNextCursor(page.nextCursor);
    } catch {
      if (requestId === memoryPageRequestId.current) setMemoryPageError('Could not load project memories. Retry to continue.');
    } finally {
      if (requestId === memoryPageRequestId.current) setMemoryPageLoading(false);
    }
  }, []);

  const loadProfileMemoryPage = useCallback(async (cursor?: string | null, append = false) => {
    const requestId = ++profileMemoryRequestId.current;
    setProfileMemoryLoading(true);
    setProfileMemoryError(null);
    try {
      const page = await api.fetchMemories(undefined, undefined, cursor, true, 'profile');
      if (requestId !== profileMemoryRequestId.current) return;
      setProfileMemories((current) => append && current
        ? [...current, ...page.items.filter((item) => !current.some((loaded) => loaded.id === item.id))]
        : page.items);
      setProfileMemoryNextCursor(page.nextCursor);
    } catch {
      if (requestId === profileMemoryRequestId.current) setProfileMemoryError('Could not load personal memories. Retry to continue.');
    } finally {
      if (requestId === profileMemoryRequestId.current) setProfileMemoryLoading(false);
    }
  }, []);

  const loadProjectSessionPage = useCallback(async (project: ProjectRecord, cursor?: string | null, append = false) => {
    const requestId = ++sessionPageRequestId.current;
    const generation = sessionCatalogChange.current;
    if (!append) setSessionNextCursor(null);
    setSessionPageLoading(true);
    setSessionPageError(null);
    try {
      const page = await api.fetchSessions(project.name, cursor);
      if (requestId !== sessionPageRequestId.current || generation !== sessionCatalogChange.current) return;
      setSessionNextCursor(page.nextCursor);
      setChatThreads((current) => {
        const pageById = new Map(page.items.filter((item) => item.project_name === project.name).map((item) => [item.id, item]));
        const updated = current.map((thread) => {
          const session = thread.sessionId ? pageById.get(thread.sessionId) : undefined;
          if (!session) return thread;
          pageById.delete(session.id);
          return threadFromSession(session, project.id, thread);
        });
        const newThreads = [...pageById.values()].map((item) => threadFromSession(item, project.id));
        return append ? [...updated, ...newThreads] : [...newThreads, ...updated];
      });
    } catch {
      if (requestId === sessionPageRequestId.current) setSessionPageError('Could not load saved chats. Retry to continue.');
    } finally {
      if (requestId === sessionPageRequestId.current) setSessionPageLoading(false);
    }
  }, []);

  const loadOlderSessions = useCallback(async () => {
    if (!activeProject || !sessionNextCursor || sessionPageLoading) return;
    await loadProjectSessionPage(activeProject, sessionNextCursor, true);
  }, [activeProject, loadProjectSessionPage, sessionNextCursor, sessionPageLoading]);

  const retryLoadSessions = useCallback(async () => {
    if (!activeProject || sessionPageLoading) return;
    await loadProjectSessionPage(activeProject, sessionNextCursor, Boolean(sessionNextCursor));
  }, [activeProject, loadProjectSessionPage, sessionNextCursor, sessionPageLoading]);

  const [threadLiveStates, setThreadLiveStates] = useState<Record<string, ThreadLiveState>>({});
  /**
   * approvalOrigins — typed binding: approval.id → originatingThreadId.
   * Replaces the `_originatingThreadId as any` hack on the DTO.
   */
  const [approvalOrigins, setApprovalOrigins] = useState<Record<string, string>>({});

  /** Convenience accessor — live state for the currently active thread only */
  const activeThreadLive: ThreadLiveState = activeThreadId
    ? (threadLiveStates[activeThreadId] ?? { runId: null, runStatus: null, approval: null, runDetail: null, researchData: null, routingData: null, routingConfirmation: null })
    : { runId: null, runStatus: null, approval: null, runDetail: null, researchData: null, routingData: null, routingConfirmation: null };
  const activeThread = chatThreads.find((thread) => thread.id === activeThreadId) ?? null;

  const loadMoreMemories = useCallback(async () => {
    if (!activeProject?.name || memoryPageLoading) return;
    const append = Boolean(memoryNextCursor && memories.length > 0);
    await loadMemoryPage(activeProject.name, append ? memoryNextCursor : null, append);
  }, [activeProject?.name, loadMemoryPage, memories.length, memoryNextCursor, memoryPageLoading]);
  const setMemoryActive = useCallback(async (memory: MemoryItem, isActive: boolean) => {
    const updated = memory.memory_type === 'profile'
      ? await api.setProfileMemoryActive(memory.id, isActive)
      : activeProject?.name
        ? await api.setProjectMemoryActive(activeProject.name, memory.id, isActive)
        : null;
    if (!updated) throw new Error('Select a project before changing project memories.');
    const updateList = (current: MemoryItem[]) => current.map((item) => item.id === updated.id ? updated : item);
    if (updated.memory_type === 'profile') setProfileMemories((current) => current ? updateList(current) : current);
    else setMemories(updateList);
  }, [activeProject?.name]);
  const editProjectMemory = useCallback(async (memory: MemoryItem, content: string) => {
    if (!activeProject?.name) throw new Error('Select a project before editing project memory.');
    const replacement = await api.editProjectMemory(activeProject.name, memory.id, content);
    setMemories((current) => [
      replacement,
      ...current.map((item) => item.id === memory.id
        ? { ...item, is_active: false, superseded_by_id: replacement.id }
        : item),
    ].filter((item, index, items) => items.findIndex((candidate) => candidate.id === item.id) === index));
    return replacement;
  }, [activeProject?.name]);
  const activeConversationModelSettings = activeThreadId ? conversationModelSettings[activeThreadId] : undefined;

  const setActiveConversationModel = useCallback((model: string | null) => {
    if (!activeThreadId) return;
    const [providerId, modelId] = model?.split(':') ?? [];
    const reasoningSupport = catalog.providers
      .find((provider) => provider.id === providerId)
      ?.models.find((item) => item.id === modelId)?.reasoning_support;
    const clearsReasoning = !reasoningSupport || reasoningSupport === 'fixed_by_model' || reasoningSupport === 'unsupported' || reasoningSupport === 'unknown';
    const supportedEfforts = ['low', 'medium', 'high', 'max'];
    setConversationModelSettings((current) => ({
      ...current,
      [activeThreadId]: {
        model,
        reasoning: (() => {
          const previous = current[activeThreadId]?.reasoning ?? 'auto';
          if (clearsReasoning || previous === 'auto') return 'auto';
          const selectedIndex = supportedEfforts.indexOf(previous);
          const ceilingIndex = reasoningSupport ? supportedEfforts.indexOf(reasoningSupport) : -1;
          return selectedIndex < 0 || ceilingIndex < 0 || selectedIndex > ceilingIndex ? 'auto' : previous;
        })(),
      },
    }));
  }, [activeThreadId, catalog.providers]);
  const setActiveConversationReasoning = useCallback((reasoning: ReasoningSelection) => {
    if (!activeThreadId) return;
    setConversationModelSettings((current) => ({ ...current, [activeThreadId]: { model: current[activeThreadId]?.model ?? null, reasoning: reasoning ?? 'auto' } }));
  }, [activeThreadId]);

  const patchThreadLive = useCallback((threadId: string, patch: Partial<ThreadLiveState>) => {
    setThreadLiveStates((prev) => ({
      ...prev,
      [threadId]: { ...{ runId: null, runStatus: null, approval: null, runDetail: null, researchData: null, routingData: null, routingConfirmation: null }, ...(prev[threadId] ?? {}), ...patch },
    }));
  }, []);

  const liveRunTracking = useRef({ threadLiveStates, chatThreads, activeThreadId });
  liveRunTracking.current = { threadLiveStates, chatThreads, activeThreadId };

  useEffect(() => {
    if (!isDesktopApp) return;
    const attempts = new Map<string, { runId: string; failures: number; retryAfter: number; polling: boolean }>();
    const pollBackgroundRuns = () => {
      const current = liveRunTracking.current;
      for (const [threadId, attempt] of attempts) {
        if (current.threadLiveStates[threadId]?.runId !== attempt.runId) attempts.delete(threadId);
      }
      for (const [threadId, live] of Object.entries(current.threadLiveStates)) {
        if (threadId === current.activeThreadId || !live.runId || live.connection === 'disconnected'
          || !['running', 'cancellation_requested', 'resuming_routing'].includes(live.runStatus ?? '')) continue;
        const thread = current.chatThreads.find((candidate) => candidate.id === threadId && candidate.source === 'live' && candidate.sessionId);
        if (!thread?.sessionId) continue;
        const runId = live.runId;
        const attempt = attempts.get(threadId) ?? { runId, failures: 0, retryAfter: 0, polling: false };
        if (attempt.polling || Date.now() < attempt.retryAfter) continue;
        attempt.polling = true;
        attempts.set(threadId, attempt);
        void api.fetchSessionExecutionState(thread.sessionId, live.clientTurnId).then((execution) => {
          attempt.failures = 0;
          if (live.connection === 'reconnecting') patchThreadLive(threadId, { connection: null });
          if (execution.run_id !== runId || !['waiting_for_approval', 'completed', 'failed', 'cancelled'].includes(execution.run_status ?? '')) return;
          setThreadLiveStates((states) => {
            const existing = states[threadId];
            if (!existing || existing.runId !== runId) return states;
            return {
              ...states,
              [threadId]: {
                ...existing,
                runStatus: execution.run_status ?? existing.runStatus,
                connection: null,
                clientTurnId: null,
                cancelRetry: false,
                approval: execution.run_status === 'waiting_for_approval' ? execution.approval ?? null : null,
              },
            };
          });
        }).catch((error) => {
          if (liveRunTracking.current.threadLiveStates[threadId]?.runId !== runId) return;
          attempt.failures += 1;
          attempt.retryAfter = Date.now() + chatRecoveryDelay(attempt.failures);
          patchThreadLive(threadId, {
            connection: attempt.failures < 4 && isChatTransportError(error) ? 'reconnecting' : 'disconnected',
          });
        }).finally(() => { attempt.polling = false; });
      }
    };
    pollBackgroundRuns();
    const timer = window.setInterval(pollBackgroundRuns, 3000);
    return () => window.clearInterval(timer);
  }, [patchThreadLive]);

  useEffect(() => {
    if (isDesktopApp && runtimePhase !== 'ready') return;
    api.fetchModels().then((value) => setCatalog(value && Array.isArray(value.providers) ? value : { providers: [] })).catch(() => setCatalog({ providers: [] }));
  }, [isDesktopApp, runtimePhase]);

  useEffect(() => {
    if (!activeProject || (isDesktopApp && runtimePhase !== 'ready')) return;
    void loadProjectSessionPage(activeProject);
    return () => { sessionPageRequestId.current += 1; };
  }, [activeProject?.id, activeProject?.name, loadProjectSessionPage, runtimePhase]);

  useEffect(() => {
    const thread = activeThread;
    if (thread?.source !== 'live' || !thread.sessionId) return;
    let cancelled = false;
    void api.fetchPendingRoutingConfirmations(thread.sessionId, 1).then(({ items }) => {
      if (cancelled) return;
      setThreadLiveStates((current) => {
        const existing = current[thread.id] ?? { runId: null, runStatus: null, approval: null, runDetail: null, researchData: null, routingData: null, routingConfirmation: null };
        const nextConfirmation = items[0];
        if (!nextConfirmation) {
          if (!existing.routingConfirmation && existing.runStatus !== 'waiting_for_routing_confirmation') return current;
          return { ...current, [thread.id]: { ...existing, runId: null, runStatus: null, routingConfirmation: null } };
        }
        return {
          ...current,
          [thread.id]: {
            ...existing,
            runId: nextConfirmation.root_run_id,
            runStatus: 'waiting_for_routing_confirmation',
            routingConfirmation: { id: nextConfirmation.id, provider: nextConfirmation.proposed_provider, model: nextConfirmation.proposed_model },
          },
        };
      });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [activeThread?.id, activeThread?.sessionId, activeThread?.source]);

  useEffect(() => {
    if (!activeProject?.name) {
      memoryPageRequestId.current += 1;
      setMemories([]);
      setMemoryNextCursor(null);
      setMemoryPageLoading(false);
      setMemoryPageError(null);
      return;
    }
    setMemories([]);
    setMemoryNextCursor(null);
    void loadMemoryPage(activeProject.name);
  }, [activeProject?.name, loadMemoryPage]);

  const refreshInspectorData = useCallback(async (originatingThreadId: string, runId: string) => {
    try {
      const [rDetail, rResearch, rRouting] = await Promise.all([
        api.fetchRunDetails(runId).catch(() => null),
        api.fetchRunResearch(runId).catch(() => null),
        api.fetchRunRouting(runId).catch(() => null),
      ]);
      setThreadLiveStates((prev) => ({
        ...prev,
        [originatingThreadId]: {
          ...{ runId: null, runStatus: null, approval: null, runDetail: null, researchData: null, routingData: null },
          ...(prev[originatingThreadId] ?? {}),
          ...(rDetail ? { runDetail: rDetail } : {}),
          ...(rResearch ? { researchData: rResearch } : {}),
          ...(rRouting ? { routingData: rRouting.decisions } : {}),
        },
      }));
    } catch (e) {
      console.error('Failed to load inspector data', e);
    }
  }, []);

  useEffect(() => {
    const thread = activeThread;
    if (thread?.source !== 'live' || !thread.sessionId) return;
    let cancelled = false;
    void api.fetchSessionExecutionState(thread.sessionId).then((state) => {
      const runId = state.run_id;
      if (cancelled || !runId) return;
      setThreadLiveStates((current) => {
        const existing = current[thread.id];
        if (existing?.runStatus === 'running' || existing?.runStatus === 'cancellation_requested' || existing?.runStatus === 'resuming_routing') return current;
        return {
          ...current,
          [thread.id]: {
            runId,
            runStatus: state.run_status ?? null,
            clientTurnId: state.client_turn_id ?? null,
            approval: state.approval ?? null,
            runDetail: existing?.runDetail ?? null,
            researchData: existing?.researchData ?? null,
            routingData: existing?.routingData ?? null,
            routingConfirmation: existing?.routingConfirmation ?? null,
          },
        };
      });
      void refreshInspectorData(thread.id, runId);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [activeThread?.id, activeThread?.sessionId, activeThread?.source, refreshInspectorData]);

  // Ensure app-level live states are marked as accessed
  void catalog;
  void activeThreadLive;

  const pushToast = useCallback((title: string, detail?: string) => {
    const key = `${title}\u0000${detail ?? ''}`;
    if (toastKeys.current.has(key)) return;
    const id = Date.now() + Math.floor(Math.random() * 999);
    toastKeys.current.add(key);
    setToasts((current) => [...current.slice(-3), { id, title, detail }]);
    const timer = window.setTimeout(() => {
      toastTimers.current.delete(id);
      toastKeys.current.delete(key);
      setToasts((current) => current.filter((toast) => toast.id !== id));
    }, 3600);
    toastTimers.current.set(id, timer);
  }, []);

  const inspectChatMessage = useCallback(async (threadId: string, message: ChatMessage) => {
    const runId = message.runId ?? threadLiveStates[threadId]?.runId;
    setFocusedMessageId(message.id ?? null);
    if (!runId) {
      pushToast('Execution details unavailable', 'This message has no saved run record to inspect.');
      return;
    }
    setInspectorFocusContextRunId(runId);
    setInspectorFocusRunId(null);
    setInspectorOpen(true);
    await refreshInspectorData(threadId, runId);
  }, [pushToast, refreshInspectorData, threadLiveStates]);

  const dismissToast = useCallback((id: number) => {
    const toast = toasts.find((item) => item.id === id);
    const timer = toastTimers.current.get(id);
    if (timer !== undefined) window.clearTimeout(timer);
    toastTimers.current.delete(id);
    if (toast) toastKeys.current.delete(`${toast.title}\u0000${toast.detail ?? ''}`);
    setToasts((current) => current.filter((item) => item.id !== id));
  }, [toasts]);

  useEffect(() => () => {
    toastTimers.current.forEach((timer) => window.clearTimeout(timer));
    toastTimers.current.clear();
  }, []);

  const applyTab = useCallback((tab: AppTab) => {
    setActiveTabId(tab.id);
    setSurface(tab.surface);
    setActiveProjectId(tab.projectId ?? null);
    setActiveConnectionId(tab.connectionId ?? null);
    if (tab.mode) setMode(tab.mode);
    if (tab.surface === 'global-home') setActiveNav('home');
    else if (tab.surface === 'conversation') setActiveNav('conversation');
    else if (tab.surface === 'preferences') setActiveNav('preferences');
    else if (tab.surface === 'library' || tab.surface === 'folder-viewer' || tab.surface === 'file-viewer') setActiveNav('library');
    else if (tab.surface === 'notes') setActiveNav('notes');
    else if (tab.surface === 'study') setActiveNav('study');
    else if (tab.surface === 'automations') setActiveNav('automations');
    else if (tab.surface === 'projects') setActiveNav('projects');
    else setActiveNav(null);
  }, []);

  const openOrActivateTab = useCallback((tab: AppTab) => {
    setTabs((current) => current.some((item) => item.id === tab.id) ? current.map((item) => item.id === tab.id ? { ...item, ...tab } : item) : [...current, tab]);
    applyTab(tab);
  }, [applyTab]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setAuraOpen((value) => !value);
        return;
      }
      if (event.key !== 'Escape') return;
      setAuraOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const openProject = useCallback((projectId: string) => {
    const project = projectCatalog.find((item) => item.id === projectId);
    if (!project) return;
    setInspectorOpen(false);
    openOrActivateTab({ id: `project-${projectId}`, title: project.name, subtitle: 'Project Overview', kind: 'project', surface: 'project-overview', projectId });
  }, [openOrActivateTab, projectCatalog]);

  const openProjectNotes = useCallback((projectId: string) => {
    setNotesProjectScopeId(projectId);
    setFocusedWorkspaceNoteId(null);
    openOrActivateTab({ ...AURA_TAB, subtitle: 'Notes', surface: 'notes' });
  }, [openOrActivateTab]);

  const openResearchProjectObject = useCallback((objectId: string, projectName: string) => {
    const project = projectCatalog.find((item) => item.name === projectName && item.source === 'user');
    if (!project) return;
    setInspectorOpen(false);
    setConversationDirectoryOpen(false);
    openOrActivateTab({
      id: `conversation-${project.id}`,
      title: 'Conversation',
      subtitle: project.name,
      kind: 'project',
      surface: 'conversation',
      projectId: project.id,
      mode: 'board',
    });
    requestBoardNodeFocus(objectId);
  }, [openOrActivateTab, projectCatalog, requestBoardNodeFocus]);

  const createProject = useCallback(async (input: { name: string; subtitle: string }) => {
    if (projectCatalog.some((project) => project.name.toLowerCase() === input.name.toLowerCase())) {
      throw new Error('A project with this name already exists.');
    }
    const record = await api.createWorkspaceProject({ id: crypto.randomUUID(), ...input });
    const project = projectFromRecord(record, userProjects.length);
    setUserProjects((current) => [...current.filter((item) => item.id !== project.id), project]);
    setInspectorOpen(false);
    openOrActivateTab({ id: `project-${project.id}`, title: project.name, subtitle: 'Project Overview', kind: 'project', surface: 'project-overview', projectId: project.id });
  }, [openOrActivateTab, projectCatalog, userProjects.length]);

  const setWorkspaceProjectArchived = useCallback(async (project: ProjectRecord, archived: boolean) => {
    if (project.source !== 'user') return;
    try {
      const record = await api.setWorkspaceProjectArchived(project.id, archived, project.revision ?? 1);
      setUserProjects((current) => current.map((item, index) => (
        item.id === record.id ? projectFromRecord(record, index) : item
      )));
      pushToast(archived ? 'Project archived' : 'Project restored', archived
        ? 'Chats, files and history stay available. Scheduled automations continue to run.'
        : 'It is available in your project navigation again.');
    } catch (error) {
      if (error instanceof ApiError && error.code === 'WorkspaceProjectRevisionConflict') {
        try {
          const records = await api.fetchWorkspaceProjects(true);
          setUserProjects(records.map(projectFromRecord));
        } catch {
          // Keep the current project list if the conflict refresh also fails.
        }
      }
      pushToast(archived ? 'Could not archive project' : 'Could not restore project', executionErrorText(error));
    }
  }, [pushToast]);

  const openProjectChats = useCallback(() => {
    if (!activeProjectId || !activeProject) return;
    setInspectorOpen(false);
    setConversationDirectoryOpen(false);
    openOrActivateTab({ id: `conversation-${activeProjectId}`, title: 'Conversation', subtitle: activeProject.name, kind: 'project', surface: 'conversation', projectId: activeProjectId, mode: 'chat' });
  }, [activeProject, activeProjectId, openOrActivateTab]);

  const openProjectFiles = useCallback(() => {
    if (!activeProjectId || !activeProject) return;
    setInspectorOpen(false);
    openOrActivateTab({ id: `project-${activeProjectId}`, title: activeProject.name, subtitle: 'Files', kind: 'project', surface: 'project-files', projectId: activeProjectId });
  }, [activeProject, activeProjectId, openOrActivateTab]);

  const openProjectMemory = useCallback(() => {
    if (!activeProjectId || !activeProject) return;
    setInspectorOpen(false);
    openOrActivateTab({ id: `project-${activeProjectId}`, title: activeProject.name, subtitle: 'Memory', kind: 'project', surface: 'project-memory', projectId: activeProjectId });
  }, [activeProject, activeProjectId, openOrActivateTab]);

  const openProjectOverview = useCallback(() => {
    if (!activeProjectId || !activeProject) return;
    setInspectorOpen(false);
    openOrActivateTab({ id: `project-${activeProjectId}`, title: activeProject.name, subtitle: 'Project Overview', kind: 'project', surface: 'project-overview', projectId: activeProjectId });
  }, [activeProject, activeProjectId, openOrActivateTab]);

  const openBoardNode = useCallback((nodeId: string) => {
    const projectId = activeProjectId ?? 'stateful';
    const project = projectCatalog.find((item) => item.id === projectId);
    if (!project) return;
    setConversationDirectoryOpen(false);
    openOrActivateTab({ id: `conversation-${projectId}`, title: 'Conversation', subtitle: project.name, kind: 'project', surface: 'conversation', projectId, mode: 'board' });
    requestBoardNodeFocus(nodeId);
    const node = initialNodes.find((item) => item.id === nodeId);
    if (node) setSelectedNode(node);
  }, [activeProjectId, openOrActivateTab, projectCatalog, requestBoardNodeFocus]);

  const projectRootNodeId = useCallback(() => activeProjectId === 'stateful' ? 'root-answer' : activeProjectId ? `${activeProjectId}-root-answer` : 'root-answer', [activeProjectId]);

  const handleChatMessageFocus = useCallback((message: ChatMessage) => {
    setFocusedMessageId(message.id ?? null);
    requestBoardNodeFocus(activeProjectId === 'stateful' && message.nodeId && !message.nodeId.startsWith('runtime-') ? message.nodeId : projectRootNodeId());
  }, [activeProjectId, projectRootNodeId, requestBoardNodeFocus]);

  const lockApp = useCallback(() => setAppLockOpen(true), []);

  const handleChatContextObjectFocus = useCallback((nodeId: string) => {
    if (!activeProjectId || !activeProject) return;
    setConversationDirectoryOpen(false);
    openOrActivateTab({ id: `conversation-${activeProjectId}`, title: 'Conversation', subtitle: activeProject.name, kind: 'project', surface: 'conversation', projectId: activeProjectId, mode: 'board' });
    const target = (workspaceGraphProjectName || activeProjectId === 'stateful') ? nodeId : projectRootNodeId();
    requestBoardNodeFocus(target);
    const node = initialNodes.find((item) => item.id === target);
    if (node) setSelectedNode(node);
  }, [activeProject, activeProjectId, openOrActivateTab, projectRootNodeId, requestBoardNodeFocus, workspaceGraphProjectName]);

  const openAllConversations = useCallback(() => {
    setInspectorOpen(false);
    setConversationDirectoryFilter('all');
    setConversationDirectoryOpen(true);
    openOrActivateTab({ id: 'conversations', title: 'Conversation', subtitle: 'All projects', kind: 'home', surface: 'conversation', projectId: null, mode: 'chat' });
  }, [openOrActivateTab]);

  const handleSidebarNavigate = useCallback((destination: SidebarDestination) => {
    setInspectorOpen(false);
    if (destination === 'notes') setNotesProjectScopeId(null);
    if (destination === 'conversation') {
      openAllConversations();
      return;
    }
    const map: Record<SidebarDestination, AppTab> = {
      home: { ...AURA_TAB, subtitle: 'Home', surface: 'global-home' },
      library: { ...AURA_TAB, subtitle: 'Library', surface: 'library' },
      notes: { ...AURA_TAB, subtitle: 'Notes', surface: 'notes' },
      study: { ...AURA_TAB, subtitle: 'Study', surface: 'study' },
      projects: { ...AURA_TAB, subtitle: 'Projects', surface: 'projects' },
      automations: { ...AURA_TAB, subtitle: 'Automations', surface: 'automations' },
      preferences: { ...AURA_TAB, subtitle: 'Preferences', surface: 'preferences' },
      conversation: { ...AURA_TAB, subtitle: 'Conversation', surface: 'conversation' },
    };
    openOrActivateTab(map[destination]);
  }, [openAllConversations, openOrActivateTab]);

  const openConversationForProject = useCallback((projectId: string) => {
    const project = activeProjectCatalog.find((item) => item.id === projectId);
    if (!project) {
      pushToast('Could not open Conversation', 'This project is no longer available.');
      return;
    }
    setInspectorOpen(false);
    setConversationDirectoryOpen(false);
    openOrActivateTab({ id: `conversation-${project.id}`, title: 'Conversation', subtitle: project.name, kind: 'project', surface: 'conversation', projectId: project.id, mode: 'chat' });
  }, [activeProjectCatalog, openOrActivateTab, pushToast]);

  const startConversationFromHome = useCallback((projectId: string, prompt: string, constraints?: ExecutionConstraints, contextFileContentIds: string[] = [], modelOverride?: string | null, reasoningOverride?: ReasoningSelection | null) => {
    setPendingConversationAction({ kind: 'start', projectId, prompt, constraints, contextFileContentIds, modelOverride, reasoningOverride });
    openConversationForProject(projectId);
  }, [openConversationForProject]);

  const openHomeConversation = useCallback((projectId: string, threadId: string) => {
    setPendingConversationAction({ kind: 'open', projectId, threadId });
    openConversationForProject(projectId);
  }, [openConversationForProject]);

  const handleModeChange = useCallback((nextMode: WorkspaceMode) => {
    if (!activeProjectId || !activeProject) return;
    setConversationDirectoryOpen(false);
    openOrActivateTab({
      id: `conversation-${activeProjectId}`,
      title: 'Conversation',
      subtitle: activeProject.name,
      kind: 'project',
      surface: 'conversation',
      projectId: activeProjectId,
      mode: nextMode,
    });
  }, [activeProject, activeProjectId, openOrActivateTab]);

  const openFilePreview = useCallback((preview: FilePreviewRecord) => {
    setFilePreviews((current) => {
      const previous = current[preview.id];
      if (previous?.url?.startsWith('blob:') && previous.url !== preview.url) URL.revokeObjectURL(previous.url);
      return { ...current, [preview.id]: preview };
    });
    openOrActivateTab({ id: `file-${preview.id}`, title: preview.name, subtitle: preview.virtualPath, kind: 'file', surface: 'file-viewer', previewId: preview.id });
  }, [openOrActivateTab]);

  useEffect(() => {
    if (runtimePhase !== 'ready' || !isTauri()) return;
    let active = true;
    void migrateDesktopLibrary().then((migrated) => {
      if (!active || !migrated.length) return;
      const ids = new Set(migrated);
      const promote = (items: LibraryItem[]) => items.map((item) => ids.has(item.id)
        ? { ...item, blobKey: `local-${item.id}`, storageStatus: 'desktop' as const }
        : item);
      setLibraryItems(promote);
      setLibrarySearch((current) => ({ ...current, items: promote(current.items) }));
    }).catch(() => {
      // The original browser copy stays available. Backup will retry migration.
    });
    return () => { active = false; };
  }, [runtimePhase]);

  const handleLibraryItem = useCallback(async (item: LibraryItem) => {
    const blobKey = item.blobKey ?? (item.storageStatus === 'requires_original' ? `local-${item.id}` : undefined);
    if (blobKey) {
      try {
        const blob = await getLocalFile(blobKey);
        if (!blob) throw new Error('Local file blob was not found');
        const fileName = libraryFileName(item);
        const mimeType = item.mimeType || (item.kind === 'PDF' ? 'application/pdf' : blob.type) || 'application/octet-stream';
        const url = URL.createObjectURL(blob.type === mimeType ? blob : blob.slice(0, blob.size, mimeType));
        openFilePreview({ id: item.id, name: fileName, url, mimeType, virtualPath: `Library / ${item.collection} / ${fileName}`, fromLibrary: true, libraryFile: { id: item.id, name: fileName } });
        return;
      } catch {
        pushToast('Could not open local file', 'Reconnect the original file from the Library file actions.');
        return;
      }
    }
    if (item.href) {
      openFilePreview({ id: item.id, name: item.name, url: item.href, mimeType: item.mimeType || (item.kind === 'HTML' ? 'text/html' : 'application/octet-stream'), virtualPath: `Library / ${item.collection} / ${item.name}`, fromLibrary: true });
      return;
    }
    pushToast(`${item.kind} preview is mocked`, 'This bundled placeholder has metadata only. Your own imported files and connected-folder files open inside Kuractus tabs.');
  }, [openFilePreview, pushToast]);

  const handleConnectedFile = useCallback((file: File, virtualPath: string, connectedFile: ConnectedFileLocation) => {
    const url = URL.createObjectURL(file);
    openFilePreview({ id: `fs-${crypto.randomUUID()}`, name: file.name, url, mimeType: file.type || 'application/octet-stream', virtualPath, sourceFile: file, connectedFile });
  }, [openFilePreview]);

  const openPreviewExternally = useCallback(async (preview: FilePreviewRecord) => {
    if (isDesktopApp && preview.libraryFile) {
      try {
        await openLibraryFileInWindows(preview.libraryFile.id, preview.libraryFile.name);
      } catch (error) {
        pushToast('Could not open Library file', executionErrorText(error));
      }
      return;
    }
    if (isDesktopApp && preview.connectedFile) {
      try {
        await openConnectedFileInWindows(preview.connectedFile);
      } catch (error) {
        pushToast('Could not open connected file', executionErrorText(error));
      }
      return;
    }
    window.open(preview.url, '_blank', 'noopener,noreferrer');
  }, [pushToast]);

  const connectFolder = useCallback(async () => {
    if (!supportsDirectoryPicker()) {
      pushToast('Folder picker unavailable', 'Use Chrome or Edge on localhost/HTTPS for connected folders. Individual file imports still work.');
      return;
    }
    try {
      const connection = await pickDirectoryConnection();
      if (!connection) return;
      const next = await listDirectoryConnections();
      setDirectoryConnections(next);
      openOrActivateTab({ ...AURA_TAB, subtitle: connection.name, surface: 'folder-viewer', connectionId: connection.id });
      pushToast('Folder connected', `${connection.name} stays in its original location. Kuractus stores only a browser permission handle.`);
    } catch (error) {
      if ((error as DOMException)?.name !== 'AbortError') pushToast('Could not connect folder', 'The folder picker was cancelled or the browser denied access.');
    }
  }, [openOrActivateTab, pushToast]);

  const openConnection = useCallback((connection: DirectoryConnection) => {
    openOrActivateTab({ ...AURA_TAB, subtitle: connection.name, surface: 'folder-viewer', connectionId: connection.id });
  }, [openOrActivateTab]);

  const disconnectConnection = useCallback(async (connection: DirectoryConnection) => {
    await removeDirectoryConnection(connection.id);
    setDirectoryConnections((current) => current.filter((item) => item.id !== connection.id));
    if (activeConnectionId === connection.id) openOrActivateTab({ ...AURA_TAB, subtitle: 'Library', surface: 'library' });
    pushToast('Disconnected from Kuractus', `${connection.name} was not deleted from disk.`);
  }, [activeConnectionId, openOrActivateTab, pushToast]);

  const removeLibraryItem = useCallback(async (item: LibraryItem) => {
    try {
      if (item.source === 'imported' && item.syncState === 'synced') {
        if (item.revision === undefined) throw new Error('Reload the Library before removing this reference.');
        await api.deleteWorkspaceLibraryReference(item.id, item.revision);
      }
      if (item.source === 'imported' && item.blobKey) {
        try { await deleteLocalFile(item.blobKey); } catch { /* stale local blobs do not prevent reference removal */ }
      }
      setLibraryItems((current) => current.filter((entry) => entry.id !== item.id));
      pushToast('Removed from Library', item.source === 'imported' ? 'The saved reference and this browser’s indexed copy were removed. Original connected-folder files are untouched.' : 'The bundled Library reference was removed from this browser.');
    } catch (error) {
      pushToast('Could not remove Library reference', executionErrorText(error));
    }
  }, [pushToast]);

  const importFiles = useCallback(async (files: File[], projectId?: string, connectedSourcePath?: string): Promise<LibraryItem[]> => {
    if (!files.length) return [];
    const imported: LibraryItem[] = [];
    for (const file of files) {
      const id = crypto.randomUUID();
      const blobKey = `local-${id}`;
      try {
        await putLocalFile(blobKey, file);
        imported.push({
          id,
          name: stripExtension(file.name),
          kind: inferLibraryKind(file),
          collection: projectId ? 'Research' : 'Reference',
          detail: connectedSourcePath ? `Copied from connected folder · ${connectedSourcePath}` : `Imported local file · ${file.name}`,
          updated: 'just now',
          tags: ['local', 'imported'],
          projectLinks: projectId ? [projectId] : [],
          source: 'imported',
          syncState: 'pending',
          size: file.size,
          mimeType: file.type || undefined,
          fileName: file.name,
          blobKey,
          privacyPolicy: 'local_only',
          storageStatus: isTauri() ? 'desktop' : 'browser_local',
        });
      } catch {
        pushToast('Import failed', `Could not store ${file.name} in the local Library.`);
      }
    }
    if (imported.length) {
      setLibraryItems((current) => [...imported, ...current]);
      let savedCount = 0;
      for (const item of imported) {
        try {
          const saved = await api.createWorkspaceLibraryReference({ id: item.id, ...workspaceLibraryPayload(item, projectCatalog) });
          savedCount += 1;
          setLibraryItems((current) => current.map((entry) => entry.id === item.id ? { ...entry, revision: saved.revision, syncState: 'synced' } : entry));
        } catch (error) {
          pushToast('File saved locally', `${item.name} could not sync its reference: ${executionErrorText(error)}`);
        }
      }
      pushToast(`${imported.length} file${imported.length === 1 ? '' : 's'} added`, `${savedCount} reference${savedCount === 1 ? '' : 's'} saved to the workspace graph. File contents stay in the local Library.`);
    }
    return imported;
  }, [projectCatalog, pushToast]);

  const changeLibraryPrivacy = useCallback(async (item: LibraryItem, privacyPolicy: LibraryPrivacy) => {
    if (item.revision === undefined) return;
    try {
      const saved = await api.updateWorkspaceLibraryReference(
        item.id, workspaceLibraryPayload({ ...item, privacyPolicy }, projectCatalog), item.revision,
      );
      const refreshed = workspaceLibraryFromRecord(saved, projectCatalog);
      const replace = (current: LibraryItem[]) => current.map((entry) => entry.id === item.id ? refreshed : entry);
      setLibraryItems(replace);
      setLibrarySearch((current) => ({ ...current, items: replace(current.items) }));
    } catch (error) {
      pushToast('File privacy was not saved', executionErrorText(error));
    }
  }, [projectCatalog, pushToast]);

  const reconnectLibraryFile = useCallback(async (item: LibraryItem, file: File) => {
    if (item.size !== undefined && file.size !== item.size) {
      pushToast('Choose the original file', 'The selected file size differs from the saved reference.');
      return;
    }
    try {
      const key = `local-${item.id}`;
      await putLocalFile(key, file);
      const replace = (current: LibraryItem[]) => current.map((entry) => entry.id === item.id
        ? { ...entry, blobKey: key, storageStatus: 'desktop' as const }
        : entry);
      setLibraryItems(replace);
      setLibrarySearch((current) => ({ ...current, items: replace(current.items) }));
    } catch (error) {
      pushToast('Could not reconnect file', executionErrorText(error));
    }
  }, [pushToast]);

  const toggleProjectLink = useCallback(async (itemId: string, projectId: string, candidate?: LibraryItem) => {
    const item = libraryItems.find((entry) => entry.id === itemId) ?? candidate;
    if (!item) return;
    const links = item.projectLinks ?? [];
    const next = { ...item, projectLinks: links.includes(projectId) ? links.filter((id) => id !== projectId) : [...links, projectId], updated: 'just now' };
    if (item.source === 'imported' && item.syncState === 'synced') {
      try {
        if (item.revision === undefined) throw new Error('Reload the Library before changing this reference.');
        const saved = await api.updateWorkspaceLibraryReference(item.id, workspaceLibraryPayload(next, projectCatalog), item.revision);
        setLibraryItems((current) => {
          const updated = { ...workspaceLibraryFromRecord(saved, projectCatalog), blobKey: item.blobKey };
          return current.some((entry) => entry.id === item.id)
            ? current.map((entry) => entry.id === item.id ? updated : entry)
            : [...current, updated];
        });
        if (activeProject?.id === projectId) {
          setProjectLibraryCandidates((current) => ({
            ...current,
            items: current.items.filter((entry) => entry.id !== item.id),
          }));
        }
      } catch (error) {
        pushToast('Project link was not saved', executionErrorText(error));
      }
      return;
    }
    setLibraryItems((current) => current.some((entry) => entry.id === item.id)
      ? current.map((entry) => entry.id === item.id ? next : entry)
      : [...current, next]);
    if (activeProject?.id === projectId) {
      setProjectLibraryCandidates((current) => ({
        ...current,
        items: current.items.filter((entry) => entry.id !== item.id),
      }));
    }
  }, [activeProject?.id, libraryItems, projectCatalog, pushToast]);

  const sessionHydrations = useRef(new Set<string>());
  const selectThread = useCallback((threadId: string, options?: { focusMessageId?: string | null; preserveFocus?: boolean }) => {
    const thread = liveRunTracking.current.chatThreads.find((item) => item.id === threadId);
    if (!thread) {
      pushToast('Could not open conversation', 'This conversation is no longer available.');
      return;
    }
    const scope = thread.projectId ?? STANDALONE_CONVERSATIONS;
    const switchingThread = liveRunTracking.current.activeThreadId !== threadId;
    setActiveThreadByProject((current) => current[scope] === threadId ? current : { ...current, [scope]: threadId });
    if (options?.focusMessageId !== undefined) {
      setFocusedMessageId(options.focusMessageId);
      if (options.focusMessageId) setFocusMessageRequestId((current) => current + 1);
    } else if (switchingThread && !options?.preserveFocus) {
      setFocusedMessageId(null);
    }

    // Session hydration: when switching to a live thread that has a backend
    // sessionId, fetch /v1/sessions/{sessionId} and reconcile messages.
    // This is fail-safe: hydration failure never destroys local state.
    if (thread.source === 'live' && thread.sessionId && !sessionHydrations.current.has(threadId)) {
      sessionHydrations.current.add(threadId);
      const generation = sessionCatalogChange.current;
      void api.fetchSession(thread.sessionId).then((detail) => {
        if (!detail?.messages || detail.id !== thread.sessionId) return;
        const hydratedMessages = detail.messages.map(hydrateSessionMessage);
        const restoredContextObjectIds = latestSelectedContextObjectIds(detail.messages);
        setChatThreads((current) => current.map((t) => {
          if (t.id !== threadId) return t;

          // ── Role+runId / Role+content occurrence reconciliation ──────────────
          // Backend canonical IDs are UUIDs; local optimistic IDs are synthetic
          // ("live-user-…", "live-assistant-…", "live-err-…"). We CANNOT dedup by
          // ID alone, and a failed run's local error message may include client
          // guidance that differs slightly from the persisted backend response.

          type OccKey = `${string}::${string}`;
          const occurrenceCounter = new Map<OccKey, number>();

          // Index local messages by occurrence of (role, content)
          const localByOccurrence = new Map<string, ChatMessage & { _localIdx: number }>();
          t.messages.forEach((m, idx) => {
            const key: OccKey = `${m.role}::${m.content}`;
            const n = (occurrenceCounter.get(key) ?? 0) + 1;
            occurrenceCounter.set(key, n);
            localByOccurrence.set(`${key}::${n}`, { ...m, _localIdx: idx });
          });

          // Reset counter for backend pass
          occurrenceCounter.clear();

          const merged: ChatMessage[] = [...t.messages];
          const matchedLocalIndices = new Set<number>();
          let appended = false;
          let richContentHydrated = false;
          let metadataHydrated = false;

          for (const bm of hydratedMessages) {
            const key: OccKey = `${bm.role}::${bm.content}`;
            const n = (occurrenceCounter.get(key) ?? 0) + 1;
            occurrenceCounter.set(key, n);

            let matchIdx: number | undefined;
            if (bm.runId) {
              const runIdx = t.messages.findIndex((m, idx) => (
                !matchedLocalIndices.has(idx) && m.role === bm.role && m.runId === bm.runId
              ));
              if (runIdx !== -1) matchIdx = runIdx;
            }
            if (matchIdx === undefined) {
              const localMatch = localByOccurrence.get(`${key}::${n}`);
              if (localMatch && !matchedLocalIndices.has(localMatch._localIdx)) {
                matchIdx = localMatch._localIdx;
              }
            }
            if (matchIdx === undefined && bm.role === 'assistant' && bm.status === 'Failed') {
              const fallbackErrIdx = t.messages.findIndex((m, idx) => (
                !matchedLocalIndices.has(idx)
                && m.role === 'assistant'
                && m.status === 'Failed'
                && (m.content === bm.content || m.content.startsWith(`Error: ${bm.content}`))
              ));
              if (fallbackErrIdx !== -1) matchIdx = fallbackErrIdx;
            }

            if (matchIdx !== undefined) {
              matchedLocalIndices.add(matchIdx);
              // Adopt the backend canonical ID on the existing local message
              const existing = merged[matchIdx];
              const nextRunId = bm.runId ?? existing.runId;
              const nextStatus = bm.status ?? existing.status;
              const nextExecutionLabel = existing.executionLabel ?? bm.executionLabel;
              const nextExecution = existing.execution?.length ? existing.execution : bm.execution;
              const nextPlan = bm.plan ?? existing.plan;
              const nextProvenance = existing.provenance?.length ? existing.provenance : bm.provenance;
              const nextContextTokens = existing.contextTokens ?? bm.contextTokens;
              const nextContextObjectIds = existing.contextObjectIds?.length ? existing.contextObjectIds : bm.contextObjectIds;
              const nextRouteLabel = existing.routeLabel ?? bm.routeLabel;
              const nextReasoningLabel = existing.reasoningLabel ?? bm.reasoningLabel;
              const nextCachedPromptTokens = existing.cachedPromptTokens ?? bm.cachedPromptTokens;
              const nextCacheCreationTokens = existing.cacheCreationTokens ?? bm.cacheCreationTokens;
              const nextCacheHitPct = existing.cacheHitPct ?? bm.cacheHitPct;

              richContentHydrated ||= Boolean(bm.rich_content && !existing.rich_content);
              metadataHydrated ||= (
                nextRunId !== existing.runId
                || nextStatus !== existing.status
                || nextExecutionLabel !== existing.executionLabel
                || nextExecution !== existing.execution
                || nextPlan !== existing.plan
                || nextProvenance !== existing.provenance
                || nextContextTokens !== existing.contextTokens
                || nextContextObjectIds !== existing.contextObjectIds
                || nextRouteLabel !== existing.routeLabel
                || nextReasoningLabel !== existing.reasoningLabel
                || nextCachedPromptTokens !== existing.cachedPromptTokens
                || nextCacheCreationTokens !== existing.cacheCreationTokens
                || nextCacheHitPct !== existing.cacheHitPct
              );
              merged[matchIdx] = {
                ...existing,
                id: bm.id ?? existing.id,
                runId: nextRunId,
                status: nextStatus,
                executionLabel: nextExecutionLabel,
                execution: nextExecution,
                plan: nextPlan,
                rich_content: existing.rich_content ?? bm.rich_content,
                provenance: nextProvenance,
                contextTokens: nextContextTokens,
                contextObjectIds: nextContextObjectIds,
                routeLabel: nextRouteLabel,
                reasoningLabel: nextReasoningLabel,
                cachedPromptTokens: nextCachedPromptTokens,
                cacheCreationTokens: nextCacheCreationTokens,
                cacheHitPct: nextCacheHitPct,
              };
            } else {
              // Genuinely new message from backend — append
              merged.push(bm);
              appended = true;
            }
          }

          // Only update thread if something actually changed
          const idChanged = hydratedMessages.some((bm, i) => bm.id && t.messages[i]?.id !== bm.id);
          const contextIds = t.initialContextObjectIds ?? restoredContextObjectIds;
          const contextSelectionChanged = contextIds !== t.initialContextObjectIds;
          const title = generation === sessionCatalogChange.current ? detail.title ?? t.title : t.title;
          if (!appended && !idChanged && !richContentHydrated && !metadataHydrated && !contextSelectionChanged && t.title === title && t.messagesNextCursor === (detail.messages_next_cursor ?? null)) return t;
          return {
            ...t,
            title,
            messages: merged,
            updated: noteUpdatedLabel(detail.updated_at),
            updatedAt: detail.updated_at,
            messagesNextCursor: detail.messages_next_cursor ?? null,
            ...(contextIds !== undefined ? { initialContextObjectIds: contextIds } : {}),
          };
        }));
      }).catch((error) => {
        if (error instanceof ApiError && error.status === 404) {
          setChatThreads((current) => current.filter((item) => item.sessionId !== thread.sessionId));
          refreshSessionCatalog();
        }
        pushToast('Could not open conversation', executionErrorText(error));
      }).finally(() => { sessionHydrations.current.delete(threadId); });
    }
  }, [pushToast, refreshSessionCatalog]);

  useEffect(() => {
    if (activeThreadId && (surface === 'conversation' || surface === 'workspace')) selectThread(activeThreadId, { preserveFocus: true });
  }, [activeThreadId, selectThread, surface]);

  const openConversationInHub = useCallback((threadId: string) => {
    const thread = chatThreads.find((item) => item.id === threadId);
    if (!thread) {
      pushToast('Could not open conversation', 'This conversation is no longer available.');
      return;
    }
    selectThread(threadId);
    setInspectorOpen(false);
    setConversationDirectoryOpen(false);
    const project = thread.projectId ? activeProjectCatalog.find((item) => item.id === thread.projectId) : null;
    if (project) {
      openOrActivateTab({ id: `conversation-${project.id}`, title: 'Conversation', subtitle: project.name, kind: 'project', surface: 'conversation', projectId: project.id, mode: 'chat' });
    } else {
      openOrActivateTab({ id: 'conversations', title: 'Conversation', subtitle: 'Standalone', kind: 'home', surface: 'conversation', projectId: null, mode: 'chat' });
    }
  }, [activeProjectCatalog, chatThreads, openOrActivateTab, pushToast, selectThread]);

  const renameConversationThread = useCallback(async (threadId: string, title: string) => {
    const thread = chatThreads.find((item) => item.id === threadId);
    if (!thread) throw new Error('This chat is no longer available.');
    if (thread.source === 'live') {
      if (!thread.sessionId) throw new Error('This conversation has not been saved by the backend.');
      try {
        const renamed = await api.renameSession(thread.sessionId, title);
        setChatThreads((current) => current.map((item) => item.sessionId === thread.sessionId ? threadFromSession(renamed, item.projectId, item) : item));
        refreshSessionCatalog();
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          refreshSessionCatalog();
          throw new Error('This conversation no longer exists in the backend. Refresh the list before renaming it.');
        }
        throw error;
      }
      return;
    }
    setChatThreads((current) => current.map((item) => item.id === threadId ? { ...item, title } : item));
  }, [chatThreads, refreshSessionCatalog]);

  const updateConversationNote = useCallback((threadId: string, note: string) => {
    setChatThreads((current) => current.map((thread) => thread.id === threadId ? { ...thread, summary: note, summaryEdited: true } : thread));
  }, []);

  const deleteConversationThread = useCallback(async (threadId: string) => {
    const thread = chatThreads.find((item) => item.id === threadId);
    if (!thread) throw new Error('This conversation is no longer available.');
    if (thread.source === 'live') {
      if (!thread.sessionId) throw new Error('This conversation has not been saved by the backend.');
      await api.deleteSession(thread.sessionId);
      refreshSessionCatalog();
    }
    const matches = (item: ChatThreadRecord) => item.id === threadId || Boolean(thread.sessionId && item.sessionId === thread.sessionId);
    const removed = new Set(chatThreads.filter(matches).map((item) => item.id));
    setChatThreads((current) => current.filter((item) => !matches(item)));
    setThreadLiveStates((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !removed.has(id))));
    setConversationModelSettings((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !removed.has(id))));
    setApprovalOrigins((current) => Object.fromEntries(Object.entries(current).filter(([, id]) => !removed.has(id))));
    setActiveThreadByProject((current) => Object.fromEntries(Object.entries(current).filter(([, id]) => !removed.has(id))));
    if (activeThreadId === threadId) setFocusedMessageId(null);
    pushToast('Chat deleted', 'This chat’s messages, run history, memories, and chat-owned items were removed. Project files, notes, and other chats remain.');
  }, [activeThreadId, chatThreads, pushToast, refreshSessionCatalog]);

  // An idempotent chat retry can legitimately return an existing run that is
  // still executing. Keep that live thread attached to the durable run until
  // it reaches a terminal or approval-paused state, then hydrate its canonical
  // messages and inspector data. Without this, the optimistic user bubble can
  // remain in a permanent running state after a lost network response.
  useEffect(() => {
    const thread = activeThread;
    const runId = activeThreadLive.runId;
    if (thread?.source !== 'live' || !thread.sessionId || !runId || !['running', 'cancellation_requested'].includes(activeThreadLive.runStatus ?? '')) return;

    let cancelled = false;
    let timer: number | undefined;
    let nextPollDelay = 1500;
    let misses = 0;
    const poll = async () => {
      try {
        const execution = await api.fetchSessionExecutionState(thread.sessionId!, activeThreadLive.clientTurnId);
        if (cancelled) return;
        if (misses) {
          misses = 0;
          patchThreadLive(thread.id, { connection: null });
        }
        if (execution.run_id !== runId || execution.run_status === 'running' || execution.run_status === 'cancellation_requested' || !execution.run_status) {
          if (execution.run_id === runId && execution.run_status === 'cancellation_requested') {
            patchThreadLive(thread.id, { runStatus: 'cancellation_requested' });
          }
          if (execution.run_id === runId) {
            void api.fetchRunDetails(runId).then((detail) => {
              if (cancelled || !detail?.events?.length) return;
              patchThreadLive(thread.id, { runDetail: detail });
            }).catch(() => {});
          }
          nextPollDelay = Math.min(nextPollDelay * 2, 10_000);
          timer = window.setTimeout(() => void poll(), nextPollDelay);
          return;
        }

        let routingConfirmation: ThreadLiveState['routingConfirmation'] = null;
        if (execution.run_status === 'waiting_for_routing_confirmation') {
          const { items } = await api.fetchPendingRoutingConfirmations(thread.sessionId!, 25);
          const pending = items.find((item) => item.root_run_id === runId);
          if (pending) routingConfirmation = {
            id: pending.id,
            provider: pending.proposed_provider,
            model: pending.proposed_model,
          };
        }
        if (cancelled) return;

        patchThreadLive(thread.id, {
          runStatus: execution.run_status,
          connection: null,
          clientTurnId: null,
          cancelRetry: false,
          approval: execution.run_status === 'waiting_for_approval' ? execution.approval ?? null : null,
          routingConfirmation,
        });
        // selectThread reconciles optimistic bubbles against persisted
        // role/content occurrences and adopts the backend's canonical IDs.
        selectThread(thread.id);
        void refreshInspectorData(thread.id, runId);
      } catch (error) {
        if (cancelled) return;
        misses += 1;
        const retry = misses < 4 && isChatTransportError(error);
        patchThreadLive(thread.id, { connection: retry ? 'reconnecting' : 'disconnected' });
        if (retry) timer = window.setTimeout(() => void poll(), chatRecoveryDelay(misses));
      }
    };

    timer = window.setTimeout(() => void poll(), 1500);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [
    activeThread?.id,
    activeThread?.sessionId,
    activeThread?.source,
    activeThreadLive.runId,
    activeThreadLive.runStatus,
    activeThreadLive.clientTurnId,
    patchThreadLive,
    refreshInspectorData,
    retryRunConnection,
    selectThread,
  ]);

  const openMemorySourceChat = useCallback(async (
    sessionId: string,
    options?: { targetMode?: 'chat' | 'split' | null; focusMessageId?: string | null },
  ): Promise<ChatThreadRecord | null> => {
    try {
      let sourceThread = chatThreads.find((thread) => thread.sessionId === sessionId && thread.source === 'live');
      let sourceProject = sourceThread
        ? projectCatalog.find((project) => project.id === sourceThread!.projectId)
        : undefined;

      if (!sourceThread || !sourceProject) {
        const session = await api.fetchSession(sessionId);
        sourceProject = session.project_name
          ? projectCatalog.find((project) => project.name === session.project_name)
          : activeProject ?? undefined;
        if (!sourceProject) throw new Error('The source project is not available in this workspace.');

        const restoredContextObjectIds = latestSelectedContextObjectIds(session.messages);
        const restoredThread: ChatThreadRecord = {
          id: `session-${session.id}`,
          projectId: sourceProject.id,
          title: session.title && session.title !== 'New Session' ? session.title : 'Restored chat',
          summary: 'Saved live conversation',
          updated: noteUpdatedLabel(session.updated_at),
          updatedAt: session.updated_at,
          messages: session.messages.map(hydrateSessionMessage),
          sessionId: session.id,
          source: 'live',
          messagesNextCursor: session.messages_next_cursor ?? null,
          ...(restoredContextObjectIds !== undefined
            ? { initialContextObjectIds: restoredContextObjectIds }
            : {}),
        };
        sourceThread = restoredThread;
        setChatThreads((current) => {
          const existing = current.find((thread) => thread.sessionId === session.id);
          return existing
            ? current.map((thread) => thread.sessionId === session.id
              ? { ...thread, ...restoredThread, ...(thread.summaryEdited ? { summary: thread.summary, summaryEdited: true } : {}) }
              : thread)
            : [...current, restoredThread];
        });
      } else if (sourceThread.messages.length === 0 || sourceThread.initialContextObjectIds === undefined) {
        // The session rail stores summaries only. Opening a recovered session
        // from Memory must hydrate it directly; no thread-rail click occurs to
        // trigger selectThread's normal hydration path.
        const session = await api.fetchSession(sessionId);
        const hydratedMessages = session.messages.map(hydrateSessionMessage);
        const restoredContextObjectIds = latestSelectedContextObjectIds(session.messages);
        const currentThread = sourceThread;
        const contextObjectIds = currentThread.initialContextObjectIds ?? restoredContextObjectIds;
        sourceThread = {
          ...currentThread,
          messages: currentThread.messages.length > 0 ? currentThread.messages : hydratedMessages,
          updated: noteUpdatedLabel(session.updated_at),
          updatedAt: session.updated_at,
          messagesNextCursor: currentThread.messagesNextCursor ?? session.messages_next_cursor ?? null,
          ...(contextObjectIds !== undefined ? { initialContextObjectIds: contextObjectIds } : {}),
        };
        setChatThreads((current) => current.map((thread) => {
          if (thread.sessionId !== session.id) return thread;
          const latestContextObjectIds = thread.initialContextObjectIds ?? restoredContextObjectIds;
          return {
            ...thread,
            ...(thread.messages.length === 0 ? { messages: hydratedMessages } : {}),
            updated: noteUpdatedLabel(session.updated_at),
            updatedAt: session.updated_at,
            messagesNextCursor: thread.messagesNextCursor ?? session.messages_next_cursor ?? null,
            ...(latestContextObjectIds !== undefined ? { initialContextObjectIds: latestContextObjectIds } : {}),
          };
        }));
      }

      const resolvedThread = sourceThread;
      const resolvedProject = sourceProject;
      if (!resolvedThread || !resolvedProject) throw new Error('The source chat could not be resolved.');

      setActiveThreadByProject((current) => ({ ...current, [resolvedProject.id]: resolvedThread.id }));
      setFocusedMessageId(options?.focusMessageId ?? null);
      if (options?.focusMessageId) setFocusMessageRequestId((current) => current + 1);
      const nextMode = options?.targetMode;
      if (nextMode !== null) {
        const resolvedMode = nextMode ?? 'chat';
        setConversationDirectoryOpen(false);
        openOrActivateTab({
          id: `conversation-${resolvedProject.id}`,
          title: 'Conversation',
          subtitle: resolvedProject.name,
          kind: 'project',
          surface: 'conversation',
          projectId: resolvedProject.id,
          mode: resolvedMode,
        });
      }
      return resolvedThread;
    } catch (error) {
      pushToast('Could not open source chat', executionErrorText(error));
      return null;
    }
  }, [activeProject, chatThreads, openOrActivateTab, projectCatalog, pushToast]);

  const openBranchConversation = useCallback(async (sessionId: string, sourceThreadId?: string) => {
    const session = await api.fetchSession(sessionId);
    const project = projectCatalog.find((item) => item.name === session.project_name);
    if (session.project_name && !project) throw new Error('The branch project is unavailable.');
    const thread = {
      ...threadFromSession(session, project?.id ?? null),
      messages: session.messages.map(hydrateSessionMessage),
      messagesNextCursor: session.messages_next_cursor ?? null,
    };
    setChatThreads((current) => [thread, ...current.filter((item) => item.sessionId !== sessionId)]);
    setActiveThreadByProject((current) => ({ ...current, [thread.projectId ?? STANDALONE_CONVERSATIONS]: thread.id }));
    if (sourceThreadId) {
      setConversationModelSettings((current) => current[thread.id] || !current[sourceThreadId]
        ? current
        : { ...current, [thread.id]: current[sourceThreadId] });
    }
    setFocusedMessageId(null);
    setConversationDirectoryOpen(false);
    openOrActivateTab({
      id: project ? `conversation-${project.id}` : 'conversations',
      title: 'Conversation',
      subtitle: project ? project.name : 'Standalone',
      kind: project ? 'project' : 'home',
      surface: 'conversation',
      projectId: thread.projectId,
      mode: 'chat',
    });
  }, [openOrActivateTab, projectCatalog]);

  const handleOpenBranch = useCallback((sessionId: string) => {
    void openBranchConversation(sessionId).catch((error: unknown) => pushToast('Could not open branch', executionErrorText(error)));
  }, [openBranchConversation, pushToast]);

  const handleBranchFromChat = useCallback(async (message: ChatMessage) => {
    if (!activeThread?.sessionId || !message.id) return;
    try {
      const branch = await api.branchConversation(activeThread.sessionId, message.id);
      if (branch.project_name) notifyWorkspaceGraphChanged(branch.project_name);
      refreshSessionCatalog();
      await openBranchConversation(branch.id, activeThread.id);
    } catch (error) {
      pushToast('Could not open branch', executionErrorText(error));
    }
  }, [activeThread, notifyWorkspaceGraphChanged, openBranchConversation, pushToast, refreshSessionCatalog]);

  const handleBoardBranchChange = useCallback((deletedSessionId?: string) => {
    if (deletedSessionId) {
      setChatThreads((current) => current.filter((thread) => thread.sessionId !== deletedSessionId));
    }
    refreshSessionCatalog();
  }, [refreshSessionCatalog]);

  const handleBoardOpenTurnInChat = useCallback((node: AuraFlowNode) => {
    const sessionId = node.data.workspaceSessionId;
    if (!sessionId) return;
    void openMemorySourceChat(sessionId, {
      targetMode: mode === 'split' ? 'split' : 'chat',
      focusMessageId: node.data.messageId ?? null,
    });
  }, [mode, openMemorySourceChat]);

  const handleBoardNodeFocus = useCallback((messageId: string | null, node: AuraFlowNode) => {
    setSelectedNode(node);
    requestBoardNodeFocus(node.id);
    const primaryMessageId = messageId ?? node.data.messageId ?? null;
    const fallbackMessageId = node.data.userMessageId ?? null;
    const sessionId = node.data.workspaceSessionId;
    const threads = liveRunTracking.current.chatThreads;
    const matchingThread = sessionId
      ? (threads.find((item) => item.sessionId === sessionId && item.source === 'live')
        ?? threads.find((item) => item.sessionId === sessionId))
      : threads.find((item) => item.id === liveRunTracking.current.activeThreadId);

    const resolvedTargetId = (matchingThread && primaryMessageId && matchingThread.messages.some((m) => m.id === primaryMessageId))
      ? primaryMessageId
      : (matchingThread && fallbackMessageId && matchingThread.messages.some((m) => m.id === fallbackMessageId))
        ? fallbackMessageId
        : (primaryMessageId ?? fallbackMessageId);

    if (sessionId) {
      if (matchingThread) {
        const needsHydration = Boolean(
          resolvedTargetId
          && matchingThread.source === 'live'
          && matchingThread.sessionId
          && !matchingThread.messages.some((m) => m.id === resolvedTargetId),
        );
        if (matchingThread.id !== liveRunTracking.current.activeThreadId || needsHydration) {
          selectThread(matchingThread.id, { focusMessageId: resolvedTargetId, preserveFocus: true });
        } else if (resolvedTargetId) {
          setFocusedMessageId(resolvedTargetId);
          setFocusMessageRequestId((current) => current + 1);
        }
        return;
      }
      if (resolvedTargetId) {
        void openMemorySourceChat(sessionId, { targetMode: null, focusMessageId: resolvedTargetId });
        return;
      }
    }
    if (resolvedTargetId) {
      setFocusedMessageId(resolvedTargetId);
      setFocusMessageRequestId((current) => current + 1);
    }
  }, [openMemorySourceChat, requestBoardNodeFocus, selectThread]);

  const handleBoardOpenExecutionSteps = useCallback((node: AuraFlowNode) => {
    setSelectedNode(node);
    const runId = node.data.runId;
    const sessionId = node.data.workspaceSessionId;
    if (!runId) {
      pushToast('Execution details unavailable', 'This turn has no saved run record to inspect.');
      return;
    }
    setInspectorFocusRunId(runId);
    setInspectorFocusContextRunId(null);
    setInspectorOpen(true);
    void (async () => {
      let targetThreadId = chatThreads.find((item) => item.sessionId === sessionId && item.source === 'live')?.id ?? activeThreadId;
      if (sessionId && !chatThreads.some((item) => item.sessionId === sessionId && item.source === 'live')) {
        const resolved = await openMemorySourceChat(sessionId, { targetMode: null, focusMessageId: node.data.messageId ?? null });
        if (resolved) targetThreadId = resolved.id;
      } else if (sessionId) {
        const matched = chatThreads.find((item) => item.sessionId === sessionId && item.source === 'live');
        if (matched) {
          setActiveThreadByProject((current) => ({ ...current, [matched.projectId ?? STANDALONE_CONVERSATIONS]: matched.id }));
          targetThreadId = matched.id;
        }
      }
      if (targetThreadId) await refreshInspectorData(targetThreadId, runId);
    })();
  }, [activeThreadId, chatThreads, openMemorySourceChat, pushToast, refreshInspectorData]);

  const openMemorySourceRun = useCallback(async (runId: string) => {
    try {
      const detail = await api.fetchRunDetails(runId);
      if (!detail.session_id) throw new Error('The source run is not linked to a saved chat.');
      const [thread, routing] = await Promise.all([
        openMemorySourceChat(detail.session_id),
        api.fetchRunRouting(runId).catch(() => null),
      ]);
      if (!thread) return;
      patchThreadLive(thread.id, {
        runId,
        runStatus: detail.status,
        runDetail: detail,
        routingData: routing?.decisions ?? [],
      });
      setInspectorFocusRunId(runId);
      setInspectorFocusContextRunId(null);
      setInspectorOpen(true);
    } catch (error) {
      pushToast('Could not open source run', executionErrorText(error));
    }
  }, [openMemorySourceChat, patchThreadLive, pushToast]);

  const loadOlderMessages = useCallback(async (threadId: string) => {
    const thread = chatThreads.find((candidate) => candidate.id === threadId);
    if (!thread?.sessionId || !thread.messagesNextCursor || thread.loadingOlderMessages) return;
    const cursor = thread.messagesNextCursor;
    setChatThreads((current) => current.map((item) => item.id === threadId ? { ...item, loadingOlderMessages: true } : item));
    try {
      const detail = await api.fetchSession(thread.sessionId, cursor);
      const olderMessages: ChatMessage[] = detail.messages.map(hydrateSessionMessage);
      setChatThreads((current) => current.map((item) => {
        if (item.id !== threadId) return item;
        const existingIds = new Set(item.messages.map((message) => message.id).filter((id): id is string => Boolean(id)));
        const uniqueOlderMessages = olderMessages.filter((message) => !message.id || !existingIds.has(message.id));
        return {
          ...item,
          messages: [...uniqueOlderMessages, ...item.messages],
          updated: noteUpdatedLabel(detail.updated_at),
          updatedAt: detail.updated_at,
          messagesNextCursor: detail.messages_next_cursor ?? null,
          loadingOlderMessages: false,
        };
      }));
    } catch (error) {
      setChatThreads((current) => current.map((item) => item.id === threadId ? { ...item, loadingOlderMessages: false } : item));
      pushToast('Could not load older messages', executionErrorText(error));
    }
  }, [chatThreads, pushToast]);

  const createSavedThread = useCallback(async (
    title: string,
    project: ProjectRecord | null,
    selection?: { model: string | null; reasoning: ReasoningSelection | null },
    context?: Pick<ChatThreadRecord, 'initialContextObjectIds' | 'initialContextFileContentIds'>,
  ) => {
    const session = await api.createSession(title, project?.name);
    if (!session.id) throw new Error('The backend did not return a saved conversation ID.');
    const thread = { ...threadFromSession(session, project?.id ?? null), ...context };
    sessionCatalogChange.current += 1;
    setChatThreads((current) => [thread, ...current.filter((item) => item.sessionId !== session.id)]);
    setActiveThreadByProject((current) => ({ ...current, [thread.projectId ?? STANDALONE_CONVERSATIONS]: thread.id }));
    if (selection) setConversationModelSettings((current) => ({ ...current, [thread.id]: selection }));
    refreshSessionCatalog();
    return thread;
  }, [refreshSessionCatalog]);

  const [creatingConversation, setCreatingConversation] = useState(false);
  const creationInProgress = useRef(false);
  const createConversation = useCallback(async (project: ProjectRecord | null) => {
    if (creationInProgress.current) return;
    creationInProgress.current = true;
    setCreatingConversation(true);
    try {
      await createSavedThread('New conversation', project, activeConversationModelSettings);
      setConversationDirectoryOpen(false);
      if (!project) {
        openOrActivateTab({ id: 'conversations', title: 'Conversation', subtitle: 'Standalone', kind: 'home', surface: 'conversation', projectId: null, mode: 'chat' });
      } else {
        openConversationForProject(project.id);
      }
    } catch (error) {
      pushToast('Could not create conversation', executionErrorText(error));
    } finally {
      creationInProgress.current = false;
      setCreatingConversation(false);
    }
  }, [activeConversationModelSettings, createSavedThread, openConversationForProject, openOrActivateTab, pushToast]);

  const newThread = useCallback(() => { void createConversation(activeProject); }, [activeProject, createConversation]);
  const newStandaloneConversation = useCallback(() => { void createConversation(null); }, [createConversation]);
  const newProjectConversation = useCallback((projectId: string) => {
    const project = activeProjectCatalog.find((item) => item.id === projectId) ?? null;
    if (!project) return;
    void createConversation(project);
  }, [activeProjectCatalog, createConversation]);
  const newDirectoryConversation = useCallback((targetProjectId?: string | null) => {
    if (targetProjectId) {
      newProjectConversation(targetProjectId);
      return;
    }
    newStandaloneConversation();
  }, [newProjectConversation, newStandaloneConversation]);
  const openSidebarConversation = useCallback((threadId: string) => {
    const thread = chatThreads.find((item) => item.id === threadId);
    if (!thread) {
      pushToast('Could not open conversation', 'This conversation is no longer available.');
      return;
    }
    selectThread(threadId);
    setInspectorOpen(false);
    setConversationDirectoryOpen(false);
    if (!thread.projectId) {
      openOrActivateTab({ id: 'conversations', title: 'Conversation', subtitle: 'Standalone', kind: 'home', surface: 'conversation', projectId: null, mode: 'chat' });
      return;
    }
    const project = activeProjectCatalog.find((item) => item.id === thread.projectId);
    const keepSplit = surface === 'conversation' && activeProjectId === thread.projectId && (mode === 'board' || mode === 'split');
    openOrActivateTab({
      id: project ? `conversation-${project.id}` : 'conversations',
      title: 'Conversation',
      subtitle: project ? project.name : 'All projects',
      kind: project ? 'project' : 'home',
      surface: 'conversation',
      projectId: thread.projectId,
      mode: keepSplit ? mode : 'chat',
    });
  }, [activeProjectCatalog, activeProjectId, chatThreads, mode, openOrActivateTab, pushToast, selectThread, surface]);

  const updateThreadMessages = useCallback((threadId: string, updater: (messages: ChatMessage[]) => ChatMessage[]) => {
    setChatThreads((current) => current.map((thread) => {
      if (thread.id !== threadId) return thread;
      const nextMessages = updater(thread.messages);
      const firstUser = nextMessages.find((message) => message.role === 'user');
      const wasEmpty = thread.messages.length === 0;
      return {
        ...thread,
        messages: nextMessages,
        updated: 'just now',
        updatedAt: new Date().toISOString(),
        title: thread.title,
        summary: wasEmpty && firstUser && !thread.summaryEdited ? 'Saved conversation' : thread.summary,
      };
    }));
  }, []);

  const submitSavedTurn = useCallback(async (
    thread: ChatThreadRecord,
    text: string,
    project: ProjectRecord | null,
    model: string | null | undefined,
    reasoning: ReasoningSelection | null | undefined,
    objectIds: string[],
    constraints: ExecutionConstraints | undefined,
    attachments: ChatContextAttachment[],
  ) => {
    const sessionId = thread.sessionId;
    const threadId = thread.id;
    const state = liveRunTracking.current.threadLiveStates[threadId];
    if (!sessionId || pendingChatTurns.current.has(threadId)
      || ['running', 'cancellation_requested'].includes(state?.runStatus ?? '')) return;

    const turnId = createClientTurnId();
    const userMessageId = `live-user-${turnId}`;
    const timestamp = new Date().toISOString();
    updateThreadMessages(threadId, (messages) => [...messages, {
      id: userMessageId, role: 'user', branch: 'Root', nodeId: userMessageId, content: text,
      timestamp: 'just now', created_at: timestamp, status: 'Sent',
      contextObjectIds: objectIds.length ? objectIds : undefined,
    }]);
    patchThreadLive(threadId, { runId: null, runStatus: 'running', clientTurnId: turnId, connection: null });

    let busy = false;
    const pending = {
      stopRequested: false,
      resume: async (reconnect: boolean) => {
        if (busy) return;
        busy = true;
        try {
          const response = await api.sendChat(
            sessionId, text, thread.projectName ?? project?.name, model, reasoning,
            objectIds, constraints, attachments, turnId,
            {
              reconnect,
              maySubmit: () => !pending.stopRequested,
              onReconnect: () => patchThreadLive(threadId, { connection: 'reconnecting' }),
            },
          );

          const status = response.status === 'running' && pending.stopRequested ? 'cancellation_requested' : response.status;
          updateThreadMessages(threadId, (messages) => messages.flatMap((message) => {
            if (message.id !== userMessageId) return [message];
            if (status === 'cancelled' && !response.user_message_id) return [];
            return [{ ...message, id: response.user_message_id ?? message.id, runId: response.run_id }];
          }));
          const confirmation = response.routing_confirmation_id && response.proposed_provider && response.proposed_model
            ? { id: response.routing_confirmation_id, provider: response.proposed_provider, model: response.proposed_model }
            : null;
          let approval: ApprovalDetail | null = null;
          if (response.approval_id) {
            try {
              approval = await api.fetchApproval(response.approval_id);
              const approvalId = approval.id;
              setApprovalOrigins((previous) => ({ ...previous, [approvalId]: threadId }));
            } catch (error) {
              if (isChatTransportError(error)) throw new ChatConnectionError();
              throw error;
            }
          }
          patchThreadLive(threadId, {
            runId: response.run_id,
            runStatus: status,
            clientTurnId: response.status === 'running' ? turnId : null,
            connection: null,
            routingConfirmation: confirmation,
            approval,
          });
          if (project?.name) notifyWorkspaceGraphChanged(project.name);

          if (response.response && ['completed', 'failed', 'cancelled'].includes(response.status)) {
            const detail = await api.fetchRunDetails(response.run_id).catch(() => null);
            const events = detail?.events ?? [];
            const steps = events.length ? mapRunEventsToExecutionSteps(events) : [];
            if (detail) patchThreadLive(threadId, { runDetail: detail });
            const message: ChatMessage = {
              id: response.assistant_message_id ?? `live-assistant-${turnId}`,
              role: 'assistant', runId: response.run_id, branch: 'Root',
              nodeId: `live-assistant-node-${turnId}`, content: response.response,
              rich_content: response.rich_content, timestamp: 'just now', created_at: new Date().toISOString(),
              status: response.status === 'failed' ? 'Failed' : response.status === 'cancelled' ? 'Cancelled' : 'Completed',
              executionLabel: steps.length ? `Kuractus · ${steps.length} steps` : undefined,
              execution: steps.length ? steps : undefined,
              plan: extractPlanFromRunEvents(events, { active: false }),
              provenance: contextProvenanceFromRunEvents(events),
              contextTokens: compiledContextTokenCount(events),
              contextObjectIds: objectIds,
              memoryUpdates: userMemoryUpdatesFromRunEvents(events),
              projectMemoryUpdates: projectMemoryUpdatesFromRunEvents(events),
              ...routingSummaryFromRunEvents(events),
            };
            updateThreadMessages(threadId, (messages) => messages.some((item) => item.id === message.id) ? messages : [...messages, message]);
          }
          pendingChatTurns.current.delete(threadId);
          void refreshInspectorData(threadId, response.run_id);
          if (project) {
            void loadProjectSessionPage(project);
            void loadMemoryPage(project.name);
          }
        } catch (error) {
          if (error instanceof ChatConnectionError) {
            patchThreadLive(threadId, { connection: 'disconnected' });
            return;
          }
          pendingChatTurns.current.delete(threadId);
          const failedRunId = error instanceof ApiError && typeof error.details?.run_id === 'string' ? error.details.run_id : null;
          const errMessageId = `live-err-${turnId}`;
          patchThreadLive(threadId, { runId: failedRunId, runStatus: 'failed', clientTurnId: null, connection: null });
          updateThreadMessages(threadId, (messages) => {
            const updatedUsers = failedRunId
              ? messages.map((item) => item.id === userMessageId ? { ...item, runId: failedRunId } : item)
              : messages;
            return [...updatedUsers, {
              id: errMessageId, role: 'assistant', branch: 'Root', nodeId: `live-err-node-${turnId}`,
              content: `Error: ${executionErrorText(error)}`, timestamp: 'just now', created_at: new Date().toISOString(),
              status: 'Failed', runId: failedRunId ?? undefined, contextObjectIds: objectIds.length ? objectIds : undefined,
            }];
          });
          if (failedRunId) {
            void refreshInspectorData(threadId, failedRunId);
            void api.fetchRunDetails(failedRunId).then((detail) => {
              const events = detail?.events ?? [];
              const steps = events.length ? mapRunEventsToExecutionSteps(events) : [];
              patchThreadLive(threadId, { runDetail: detail });
              updateThreadMessages(threadId, (messages) => messages.map((item) => (
                item.id === errMessageId || (item.role === 'assistant' && item.runId === failedRunId)
                  ? {
                      ...item,
                      executionLabel: item.executionLabel ?? (steps.length ? `Kuractus · ${steps.length} steps` : undefined),
                      execution: item.execution?.length ? item.execution : (steps.length ? steps : undefined),
                      plan: item.plan ?? extractPlanFromRunEvents(events, { active: false }),
                      provenance: item.provenance?.length ? item.provenance : contextProvenanceFromRunEvents(events),
                      contextTokens: item.contextTokens ?? compiledContextTokenCount(events),
                      memoryUpdates: item.memoryUpdates?.length ? item.memoryUpdates : userMemoryUpdatesFromRunEvents(events),
                      projectMemoryUpdates: item.projectMemoryUpdates?.length ? item.projectMemoryUpdates : projectMemoryUpdatesFromRunEvents(events),
                      ...routingSummaryFromRunEvents(events),
                    }
                  : item
              )));
            }).catch(() => {});
          }
          if (project?.name) notifyWorkspaceGraphChanged(project.name);
          if (project) {
            void loadProjectSessionPage(project);
            void loadMemoryPage(project.name);
          }
        } finally {
          busy = false;
        }
      },
    };
    pendingChatTurns.current.set(threadId, pending);
    await pending.resume(false);
  }, [loadMemoryPage, loadProjectSessionPage, notifyWorkspaceGraphChanged, patchThreadLive, refreshInspectorData, updateThreadMessages]);

  const handleSendMessage = useCallback(
    async (text: string, contextObjectIds: string[] = [], constraints?: ExecutionConstraints, contextFileContentIds: string[] = [], modelOverride?: string | null, reasoningOverride?: ReasoningSelection | null) => {
      if (!activeThreadId) return;

      const currentThread = chatThreads.find((t) => t.id === activeThreadId);

      // ── Truthfulness invariant ─────────────────────────────────────────────
      // Demo threads MUST NOT silently call POST /v1/chat.
      // The caller (ChatPane) shows a CTA instead; this is a hard guard in case
      // it is bypassed.
      if (currentThread?.source === 'demo') {
        pushToast('Demo thread', 'Start a live chat to use the Kuractus backend with this project.');
        return;
      }

      const contextAttachments: ChatContextAttachment[] = [];
      const uniqueContextFileIds = [...new Set([
        ...contextFileContentIds,
        ...(currentThread?.initialContextFileContentIds ?? []),
      ])];
      if (constraints?.no_files && uniqueContextFileIds.length) {
        pushToast('File access is blocked', 'Remove the selected file text before sending.');
        return;
      }
      try {
        contextAttachments.push(...await buildContextAttachments(uniqueContextFileIds, libraryItems));
      } catch (error) {
        pushToast('Could not include file text', executionErrorText(error));
        return;
      }
      const selectedObjectIds = [...new Set([
        ...(currentThread?.initialContextObjectIds ?? []),
        ...contextObjectIds,
        ...uniqueContextFileIds,
      ])];

      const sessionId = currentThread?.sessionId;
      if (!sessionId) {
        pushToast('Could not send message', 'Open a saved conversation or create a new one first.');
        return;
      }

      await submitSavedTurn(
        currentThread, text, activeProject,
        modelOverride === undefined ? activeConversationModelSettings?.model : modelOverride,
        reasoningOverride === undefined ? activeConversationModelSettings?.reasoning : reasoningOverride,
        selectedObjectIds, constraints, contextAttachments,
      );
    },
    [activeProject, activeThreadId, chatThreads, activeConversationModelSettings, libraryItems, pushToast, submitSavedTurn],
  );

  const handleCancelActiveRun = useCallback(async () => {
    if (!activeThreadId) return false;
    const currentThread = chatThreads.find((thread) => thread.id === activeThreadId);
    const clientTurnId = threadLiveStates[activeThreadId]?.clientTurnId;
    if (!currentThread?.sessionId || !clientTurnId) return false;
    const pending = pendingChatTurns.current.get(activeThreadId);
    if (pending) pending.stopRequested = true;
    patchThreadLive(activeThreadId, { runStatus: 'cancellation_requested', cancelRetry: false });
    try {
      const cancelled = await api.cancelChatTurn(currentThread.sessionId, clientTurnId);
      const live = liveRunTracking.current.threadLiveStates[activeThreadId];
      if (live?.clientTurnId === clientTurnId) {
        patchThreadLive(activeThreadId, { runId: cancelled.run_id, connection: null });
      }
      pushToast('Stopping run', 'Kuractus will stop at the next safe execution boundary; an operation already in progress may finish.');
      return true;
    } catch (error) {
      if (liveRunTracking.current.threadLiveStates[activeThreadId]?.clientTurnId !== clientTurnId) return false;
      if (error instanceof ApiError && error.status === 409) {
        patchThreadLive(activeThreadId, { runStatus: 'running' });
        return false;
      }
      patchThreadLive(activeThreadId, { connection: 'disconnected', cancelRetry: true });
      pushToast('Could not stop run', executionErrorText(error));
      return false;
    }
  }, [activeThreadId, chatThreads, patchThreadLive, pushToast, threadLiveStates]);

  const reconnectActiveTurn = useCallback(async () => {
    if (!activeThreadId) return;
    if (activeThreadLive.cancelRetry && !await handleCancelActiveRun()) return;
    const pending = pendingChatTurns.current.get(activeThreadId);
    if (pending) {
      await pending.resume(true);
    } else {
      patchThreadLive(activeThreadId, { connection: 'reconnecting' });
      setRetryRunConnection((attempt) => attempt + 1);
    }
  }, [activeThreadId, activeThreadLive.cancelRetry, handleCancelActiveRun, patchThreadLive]);

  /**
   * handleStartLiveChat — creates a fresh live thread for the active project
   * then immediately sends `text` to the backend.
   *
   * This is the explicit user action that transitions from demo-only viewing to
   * an actual backend session.  Demo threads are never promoted; a new thread is
   * always created so the demo transcript is preserved exactly as-is.
   */
  const handleStartLiveChat = useCallback(
    async (text: string, contextObjectIds: string[] = [], constraints?: ExecutionConstraints, contextFileContentIds: string[] = [], modelOverride?: string | null, reasoningOverride?: ReasoningSelection | null) => {
      if (!activeProjectId || !activeProject) return;
      const promptText = text.trim();
      const uniqueContextFileIds = [...new Set(contextFileContentIds)];
      if (constraints?.no_files && uniqueContextFileIds.length) {
        pushToast('File access is blocked', 'Remove the selected file text before sending.');
        return;
      }
      let contextAttachments: ChatContextAttachment[] = [];
      try {
        contextAttachments = await buildContextAttachments(uniqueContextFileIds, libraryItems);
      } catch (error) {
        pushToast('Could not include file text', executionErrorText(error));
        return;
      }
      const selectedObjectIds = [...new Set([...contextObjectIds, ...uniqueContextFileIds])];
      const initialModel = modelOverride ?? null;
      const initialReasoning = reasoningOverride ?? null;
      const title = Array.from(promptText.replace(/\s+/g, ' ')).slice(0, 255).join('') || 'New conversation';
      let thread: ChatThreadRecord;
      try {
        thread = await createSavedThread(title, activeProject, { model: initialModel, reasoning: initialReasoning }, {
          initialContextObjectIds: contextObjectIds.length ? [...new Set(contextObjectIds)] : undefined,
          initialContextFileContentIds: uniqueContextFileIds.length ? uniqueContextFileIds : undefined,
        });
      } catch (error) {
        pushToast('Could not create conversation', executionErrorText(error));
        return;
      }
      setConversationDirectoryOpen(false);
      openOrActivateTab({
        id: `conversation-${activeProjectId}`,
        title: 'Conversation',
        subtitle: activeProject.name,
        kind: 'project',
        surface: 'conversation',
        projectId: activeProjectId,
        mode: 'chat',
      });
      pushToast('Live chat started', 'A new thread is connected to the Kuractus backend.');

      if (promptText) void submitSavedTurn(thread, promptText, activeProject, initialModel, initialReasoning, selectedObjectIds, constraints, contextAttachments);
    },
    [activeProject, activeProjectId, activeTabId, createSavedThread, libraryItems, openOrActivateTab, pushToast, submitSavedTurn, surface]
  );

  useEffect(() => {
    const action = pendingConversationAction;
    if (!action || surface !== 'conversation' || activeProjectId !== action.projectId) return;
    setPendingConversationAction(null);
    if (action.kind === 'start') void handleStartLiveChat(action.prompt, [], action.constraints, action.contextFileContentIds, action.modelOverride, action.reasoningOverride);
    else selectThread(action.threadId);
  }, [activeProjectId, handleStartLiveChat, pendingConversationAction, selectThread, surface]);

  const handleBoardAskWithContext = useCallback(async (prompt: string, objectIds: string[]) => {
    const currentThread = chatThreads.find((thread) => thread.id === activeThreadId);
    setConversationDirectoryOpen(false);
    openOrActivateTab({
      id: activeProjectId ? `conversation-${activeProjectId}` : 'conversations',
      title: 'Conversation',
      subtitle: activeProject?.name ?? 'Conversation',
      kind: activeProjectId ? 'project' : 'home',
      surface: 'conversation',
      projectId: activeProjectId,
      mode: 'chat',
    });
    if (currentThread?.source === 'demo' || !currentThread?.sessionId) {
      await handleStartLiveChat(prompt, objectIds);
      return;
    }
    await handleSendMessage(prompt, objectIds);
  }, [activeProject?.name, activeProjectId, activeThreadId, chatThreads, handleSendMessage, handleStartLiveChat, openOrActivateTab]);

  const handleContextObjectIdsChange = useCallback((threadId: string, objectIds: string[]) => {
    setChatThreads((current) => current.map((thread) => thread.id === threadId
      ? { ...thread, initialContextObjectIds: [...new Set(objectIds)] }
      : thread));
  }, []);

  const handleContextFileContentIdsChange = useCallback((threadId: string, objectIds: string[]) => {
    setChatThreads((current) => current.map((thread) => thread.id === threadId
      ? { ...thread, initialContextFileContentIds: [...new Set(objectIds)] }
      : thread));
  }, []);

  useEffect(() => {
    let active = true;
    void api.fetchWorkspaceProjects(true).then((records) => {
      if (!active || !Array.isArray(records)) return;
      setUserProjects(records.map(projectFromRecord));
    }).catch((error: unknown) => {
      if (active) pushToast('Could not load projects', executionErrorText(error));
    });
    return () => { active = false; };
  }, [pushToast]);


  const loadWorkspaceLibraryPage = useCallback(async (cursor: string | null, append: boolean) => {
    if (libraryPageLoading) return;
    setLibraryPageLoading(true);
    setLibraryPageError(null);
    try {
      const page = await api.fetchWorkspaceLibraryPage(cursor, 50);
      const records = page.items.map((record) => workspaceLibraryFromRecord(record, projectCatalog));
      setLibraryItems((current) => {
        const currentById = new Map(current.map((item) => [item.id, item]));
        const remoteItems = records.map((remote) => {
          const local = currentById.get(remote.id);
          return local ? { ...remote, blobKey: local.blobKey ?? remote.blobKey } : remote;
        });
        const remoteById = new Map(remoteItems.map((item) => [item.id, item]));
        const remoteIds = new Set(remoteById.keys());
        if (append) {
          const merged = current.map((item) => remoteById.get(item.id) ?? item);
          const existingIds = new Set(current.map((item) => item.id));
          return [...merged, ...remoteItems.filter((item) => !existingIds.has(item.id))];
        }
        return [...remoteItems, ...current.filter((item) => item.source !== 'imported' || !remoteIds.has(item.id))];
      });
      setLibraryNextCursor(page.nextCursor);
      libraryLoaded.current = true;
    } catch (error) {
      const message = executionErrorText(error);
      setLibraryPageError(message);
      pushToast('Could not load Library references', message);
    } finally {
      setLibraryPageLoading(false);
    }
  }, [libraryPageLoading, projectCatalog, pushToast]);

  useEffect(() => {
    if ((surface !== 'library' && surface !== 'study' && surface !== 'project-files') || libraryLoaded.current || libraryInitialRequested.current || libraryPageLoading) return;
    libraryInitialRequested.current = true;
    void loadWorkspaceLibraryPage(null, false);
  }, [libraryPageLoading, loadWorkspaceLibraryPage, surface]);

  const loadMoreWorkspaceLibrary = useCallback(() => {
    void loadWorkspaceLibraryPage(libraryNextCursor, libraryLoaded.current);
  }, [libraryNextCursor, loadWorkspaceLibraryPage]);

  const handleLibrarySearch = useCallback(async (query: string) => {
    const requestId = ++librarySearchRequest.current;
    if (!query) {
      setLibrarySearch({ query: '', items: [], nextCursor: null, loading: false, error: null });
      return;
    }
    setLibrarySearch({ query, items: [], nextCursor: null, loading: true, error: null });
    try {
      const page = await api.fetchWorkspaceLibraryPage(null, 50, query);
      if (librarySearchRequest.current !== requestId) return;
      const currentById = new Map(libraryItems.map((item) => [item.id, item]));
      const remoteItems = page.items.map((record) => {
        const remote = workspaceLibraryFromRecord(record, projectCatalog);
        const local = currentById.get(remote.id);
        return local ? { ...remote, blobKey: local.blobKey ?? remote.blobKey } : remote;
      });
      const remoteIds = new Set(remoteItems.map((item) => item.id));
      const normalizedQuery = query.toLocaleLowerCase();
      const localMatches = libraryItems.filter((item) => !remoteIds.has(item.id)
        && `${item.name} ${item.detail} ${item.collection} ${item.tags.join(' ')}`.toLocaleLowerCase().includes(normalizedQuery));
      setLibrarySearch({ query, items: [...remoteItems, ...localMatches], nextCursor: page.nextCursor, loading: false, error: null });
    } catch (error) {
      if (librarySearchRequest.current !== requestId) return;
      setLibrarySearch({ query, items: [], nextCursor: null, loading: false, error: executionErrorText(error) });
    }
  }, [libraryItems, projectCatalog]);

  const loadMoreLibrarySearch = useCallback(async () => {
    if (!librarySearch.query || !librarySearch.nextCursor || librarySearch.loading) return;
    const requestId = ++librarySearchRequest.current;
    const { query, nextCursor } = librarySearch;
    setLibrarySearch((current) => ({ ...current, loading: true, error: null }));
    try {
      const page = await api.fetchWorkspaceLibraryPage(nextCursor, 50, query);
      if (librarySearchRequest.current !== requestId) return;
      const currentById = new Map(libraryItems.map((item) => [item.id, item]));
      const remoteItems = page.items.map((record) => {
        const remote = workspaceLibraryFromRecord(record, projectCatalog);
        const local = currentById.get(remote.id);
        return local ? { ...remote, blobKey: local.blobKey ?? remote.blobKey } : remote;
      });
      setLibrarySearch((current) => current.query === query
        ? { ...current, items: [...current.items, ...remoteItems.filter((item) => !current.items.some((existing) => existing.id === item.id))], nextCursor: page.nextCursor, loading: false }
        : current);
    } catch (error) {
      if (librarySearchRequest.current !== requestId) return;
      setLibrarySearch((current) => current.query === query ? { ...current, loading: false, error: executionErrorText(error) } : current);
    }
  }, [libraryItems, librarySearch, projectCatalog]);

  const handleProjectFilesSearch = useCallback(async (query: string) => {
    const requestId = ++projectFilesSearchRequest.current;
    if (!query || !activeProject) {
      setProjectFilesSearch({ query: '', items: [], nextCursor: null, loading: false, error: null });
      return;
    }
    setProjectFilesSearch({ query, items: [], nextCursor: null, loading: true, error: null });
    try {
      const page = await api.fetchWorkspaceLibraryPage(null, 50, query, activeProject.name);
      if (projectFilesSearchRequest.current !== requestId) return;
      const currentById = new Map(libraryItems.map((item) => [item.id, item]));
      const remoteItems = page.items.map((record) => {
        const remote = workspaceLibraryFromRecord(record, projectCatalog);
        const local = currentById.get(remote.id);
        return local ? { ...remote, blobKey: local.blobKey ?? remote.blobKey } : remote;
      });
      const remoteIds = new Set(remoteItems.map((item) => item.id));
      const normalizedQuery = query.toLocaleLowerCase();
      const localMatches = libraryItems.filter((item) => item.projectLinks?.includes(activeProject.id)
        && !remoteIds.has(item.id)
        && `${item.name} ${item.collection} ${item.detail} ${item.tags.join(' ')}`.toLocaleLowerCase().includes(normalizedQuery));
      setProjectFilesSearch({ query, items: [...remoteItems, ...localMatches], nextCursor: page.nextCursor, loading: false, error: null });
    } catch (error) {
      if (projectFilesSearchRequest.current !== requestId) return;
      setProjectFilesSearch({ query, items: [], nextCursor: null, loading: false, error: executionErrorText(error) });
    }
  }, [activeProject, libraryItems, projectCatalog]);

  const loadMoreProjectFilesSearch = useCallback(async () => {
    if (!activeProject || !projectFilesSearch.query || !projectFilesSearch.nextCursor || projectFilesSearch.loading) return;
    const requestId = ++projectFilesSearchRequest.current;
    const { query, nextCursor } = projectFilesSearch;
    setProjectFilesSearch((current) => ({ ...current, loading: true, error: null }));
    try {
      const page = await api.fetchWorkspaceLibraryPage(nextCursor, 50, query, activeProject.name);
      if (projectFilesSearchRequest.current !== requestId) return;
      const currentById = new Map(libraryItems.map((item) => [item.id, item]));
      const remoteItems = page.items.map((record) => {
        const remote = workspaceLibraryFromRecord(record, projectCatalog);
        const local = currentById.get(remote.id);
        return local ? { ...remote, blobKey: local.blobKey ?? remote.blobKey } : remote;
      });
      setProjectFilesSearch((current) => current.query === query
        ? { ...current, items: [...current.items, ...remoteItems.filter((item) => !current.items.some((existing) => existing.id === item.id))], nextCursor: page.nextCursor, loading: false }
        : current);
    } catch (error) {
      if (projectFilesSearchRequest.current !== requestId) return;
      setProjectFilesSearch((current) => current.query === query ? { ...current, loading: false, error: executionErrorText(error) } : current);
    }
  }, [activeProject, libraryItems, projectCatalog, projectFilesSearch]);

  const searchProjectLibraryCandidates = useCallback(async (query: string) => {
    const requestId = ++projectLibraryCandidatesRequest.current;
    if (!activeProject) {
      setProjectLibraryCandidates({ query: '', items: [], nextCursor: null, loading: false, error: null });
      return;
    }
    setProjectLibraryCandidates({ query, items: [], nextCursor: null, loading: true, error: null });
    try {
      const page = await api.fetchWorkspaceLibraryPage(null, 50, query, undefined, activeProject.name);
      if (projectLibraryCandidatesRequest.current !== requestId) return;
      const currentById = new Map(libraryItems.map((item) => [item.id, item]));
      const remoteItems = page.items.map((record) => {
        const remote = workspaceLibraryFromRecord(record, projectCatalog);
        const local = currentById.get(remote.id);
        return local ? { ...remote, blobKey: local.blobKey ?? remote.blobKey } : remote;
      });
      const remoteIds = new Set(remoteItems.map((item) => item.id));
      const normalizedQuery = query.toLocaleLowerCase();
      const localMatches = libraryItems.filter((item) => !item.projectLinks?.includes(activeProject.id)
        && !remoteIds.has(item.id)
        && (!normalizedQuery || `${item.name} ${item.collection} ${item.detail} ${item.tags.join(' ')}`.toLocaleLowerCase().includes(normalizedQuery)));
      setProjectLibraryCandidates({ query, items: [...remoteItems, ...localMatches], nextCursor: page.nextCursor, loading: false, error: null });
    } catch (error) {
      if (projectLibraryCandidatesRequest.current !== requestId) return;
      setProjectLibraryCandidates({ query, items: [], nextCursor: null, loading: false, error: executionErrorText(error) });
    }
  }, [activeProject, libraryItems, projectCatalog]);

  const loadMoreProjectLibraryCandidates = useCallback(async () => {
    if (!activeProject || !projectLibraryCandidates.nextCursor || projectLibraryCandidates.loading) return;
    const requestId = ++projectLibraryCandidatesRequest.current;
    const { query, nextCursor } = projectLibraryCandidates;
    setProjectLibraryCandidates((current) => ({ ...current, loading: true, error: null }));
    try {
      const page = await api.fetchWorkspaceLibraryPage(nextCursor, 50, query, undefined, activeProject.name);
      if (projectLibraryCandidatesRequest.current !== requestId) return;
      const currentById = new Map(libraryItems.map((item) => [item.id, item]));
      const remoteItems = page.items.map((record) => {
        const remote = workspaceLibraryFromRecord(record, projectCatalog);
        const local = currentById.get(remote.id);
        return local ? { ...remote, blobKey: local.blobKey ?? remote.blobKey } : remote;
      });
      setProjectLibraryCandidates((current) => current.query === query
        ? { ...current, items: [...current.items, ...remoteItems.filter((item) => !current.items.some((existing) => existing.id === item.id))], nextCursor: page.nextCursor, loading: false }
        : current);
    } catch (error) {
      if (projectLibraryCandidatesRequest.current !== requestId) return;
      setProjectLibraryCandidates((current) => current.query === query ? { ...current, loading: false, error: executionErrorText(error) } : current);
    }
  }, [activeProject, libraryItems, projectCatalog, projectLibraryCandidates]);

  useEffect(() => {
    if (
      surface !== 'library' || !focusedLibraryItemId || libraryItems.some((item) => item.id === focusedLibraryItemId)
      || !libraryNextCursor || libraryPageLoading || libraryPageError
    ) return;
    void loadWorkspaceLibraryPage(libraryNextCursor, true);
  }, [focusedLibraryItemId, libraryItems, libraryNextCursor, libraryPageError, libraryPageLoading, loadWorkspaceLibraryPage, surface]);

  const replaceWorkspaceNote = useCallback((previousId: string, nextNote: WorkspaceNote) => {
    const next = notesRef.current.map((item) => item.id === previousId ? nextNote : item);
    notesRef.current = next;
    setNotes(next);
  }, []);

  const queueWorkspaceNoteUpdate = useCallback((note: WorkspaceNote) => {
    if (note.source !== 'live' || deletedWorkspaceNoteIds.current.has(note.id)) return;
    const previousTimer = noteSyncTimers.current.get(note.id);
    if (previousTimer !== undefined) window.clearTimeout(previousTimer);
    const timer = window.setTimeout(() => {
      noteSyncTimers.current.delete(note.id);
      const latest = notesRef.current.find((item) => item.id === note.id);
      if (!latest || latest.source !== 'live') return;
      if (workspaceNoteFingerprint(latest) === savedNoteFingerprints.current.get(latest.id)) return;
      if (noteUpdateInFlight.current.has(latest.id)) {
        queueWorkspaceNoteUpdate(latest);
        return;
      }
      const expectedRevision = savedNoteRevisions.current.get(latest.id);
      if (expectedRevision === undefined) {
        pushToast('Note could not be saved', 'Reload saved Notes before editing this item again.');
        return;
      }
      noteUpdateInFlight.current.add(latest.id);
      const sentFingerprint = workspaceNoteFingerprint(latest);
      const sentPrivacyPolicy = latest.privacyPolicy;
      void api.updateWorkspaceNote(latest.id, {
        ...workspaceNotePayload(latest, projectCatalog),
        expected_revision: expectedRevision,
      }).then((record) => {
        const saved = workspaceNoteFromRecord(record, projectCatalog);
        savedNoteRevisions.current.set(record.id, record.revision);
        savedNoteFingerprints.current.set(saved.id, workspaceNoteFingerprint(saved));
        savedNotePrivacyPolicies.current.set(saved.id, saved.privacyPolicy);
        setNoteConflicts((currentConflicts) => {
          if (!currentConflicts[saved.id]) return currentConflicts;
          const nextConflicts = { ...currentConflicts };
          delete nextConflicts[saved.id];
          return nextConflicts;
        });
        const current = notesRef.current.find((item) => item.id === saved.id);
        if (!current) return;
        const refreshed = { ...current, updated: saved.updated, source: 'live' as const };
        replaceWorkspaceNote(current.id, refreshed);
        for (const projectName of saved.projectIds.map((pid) => projectCatalog.find((p) => p.id === pid)?.name).filter((n): n is string => Boolean(n))) {
          notifyWorkspaceGraphChanged(projectName);
        }
        if (workspaceNoteFingerprint(current) !== sentFingerprint) queueWorkspaceNoteUpdate(refreshed);
      }).catch((error: unknown) => {
        if (deletedWorkspaceNoteIds.current.has(latest.id)) return;
        const current = notesRef.current.find((item) => item.id === latest.id);
        if (current && current.privacyPolicy === sentPrivacyPolicy) {
          const restored = { ...current, privacyPolicy: savedNotePrivacyPolicies.current.get(latest.id) };
          const next = notesRef.current.map((item) => item.id === latest.id ? restored : item);
          notesRef.current = next;
          setNotes(next);
        }
        if (error instanceof ApiError && error.status === 409) {
          setNoteConflicts((currentConflicts) => ({ ...currentConflicts, [latest.id]: { loading: false } }));
        } else {
          pushToast('Note was not saved', executionErrorText(error));
        }
      }).finally(() => {
        noteUpdateInFlight.current.delete(latest.id);
      });
    }, 500);
    noteSyncTimers.current.set(note.id, timer);
  }, [projectCatalog, pushToast, replaceWorkspaceNote]);

  const persistLocalWorkspaceNote = useCallback((note: WorkspaceNote) => {
    if (note.source !== 'local' || noteCreateInFlight.current.has(note.id)) return;
    noteCreateInFlight.current.add(note.id);
    const submittedFingerprint = workspaceNoteFingerprint(note);
    void api.createWorkspaceNote(workspaceNotePayload(note, projectCatalog)).then((record) => {
      const saved = workspaceNoteFromRecord(record, projectCatalog);
      savedNoteRevisions.current.set(record.id, record.revision);
      savedNoteFingerprints.current.set(saved.id, workspaceNoteFingerprint(saved));
      savedNotePrivacyPolicies.current.set(saved.id, saved.privacyPolicy);
      const latest = notesRef.current.find((item) => item.id === note.id);
      if (!latest) return;
      const liveNote: WorkspaceNote = {
        ...saved,
        title: latest.title,
        body: latest.body,
        tags: latest.tags,
        projectIds: latest.projectIds,
        pinned: latest.pinned,
        source: 'live',
      };
      replaceWorkspaceNote(note.id, liveNote);
      for (const projectName of saved.projectIds.map((pid) => projectCatalog.find((p) => p.id === pid)?.name).filter((n): n is string => Boolean(n))) {
        notifyWorkspaceGraphChanged(projectName);
      }
      if (workspaceNoteFingerprint(latest) !== submittedFingerprint) queueWorkspaceNoteUpdate(liveNote);
    }).catch((error: unknown) => {
      pushToast('Note is still local', `Kuractus could not sync it to the workspace: ${executionErrorText(error)}`);
    }).finally(() => {
      noteCreateInFlight.current.delete(note.id);
    });
  }, [projectCatalog, pushToast, queueWorkspaceNoteUpdate, replaceWorkspaceNote]);

  const handleWorkspaceNotesChange = useCallback((next: WorkspaceNote[]) => {
    notesRef.current = next;
    setNotes(next);
    for (const note of next) {
      if (note.source === 'local') persistLocalWorkspaceNote(note);
      else if (note.source === 'live') queueWorkspaceNoteUpdate(note);
    }
  }, [persistLocalWorkspaceNote, queueWorkspaceNoteUpdate]);

  const handleDeleteWorkspaceNote = useCallback(async (note: WorkspaceNote): Promise<boolean> => {
    if (note.source === 'demo') return false;
    if (note.source === 'local') {
      if (noteCreateInFlight.current.has(note.id)) {
        pushToast('Note is still saving', 'Wait for the workspace copy to finish syncing, then delete it.');
        return false;
      }
      const next = notesRef.current.filter((item) => item.id !== note.id);
      notesRef.current = next;
      setNotes(next);
      return true;
    }

    const expectedRevision = savedNoteRevisions.current.get(note.id);
    if (expectedRevision === undefined) {
      pushToast('Note could not be deleted', 'Reload saved Notes before deleting this item.');
      return false;
    }
    const timer = noteSyncTimers.current.get(note.id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      noteSyncTimers.current.delete(note.id);
    }
    deletedWorkspaceNoteIds.current.add(note.id);
    try {
      await api.deleteWorkspaceNote(note.id, expectedRevision);
      savedNoteRevisions.current.delete(note.id);
      savedNoteFingerprints.current.delete(note.id);
      savedNotePrivacyPolicies.current.delete(note.id);
      for (const projectName of note.projectIds.map((pid) => projectCatalog.find((p) => p.id === pid)?.name).filter((n): n is string => Boolean(n))) {
        notifyWorkspaceGraphChanged(projectName);
      }
      const next = notesRef.current.filter((item) => item.id !== note.id);
      notesRef.current = next;
      setNotes(next);
      return true;
    } catch (error) {
      deletedWorkspaceNoteIds.current.delete(note.id);
      if (error instanceof ApiError && error.status === 409) {
        setNoteConflicts((currentConflicts) => ({ ...currentConflicts, [note.id]: { loading: false } }));
      } else {
        pushToast('Note could not be deleted', executionErrorText(error));
      }
      return false;
    }
  }, [pushToast]);

  const reloadWorkspaceNote = useCallback(async (noteId: string) => {
    setNoteConflicts((currentConflicts) => ({ ...currentConflicts, [noteId]: { loading: true } }));
    const timer = noteSyncTimers.current.get(noteId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      noteSyncTimers.current.delete(noteId);
    }
    try {
      const record = await api.fetchWorkspaceNote(noteId);
      const note = { ...workspaceNoteFromRecord(record, projectCatalog), source: 'live' as const };
      savedNoteRevisions.current.set(record.id, record.revision);
      savedNoteFingerprints.current.set(note.id, workspaceNoteFingerprint(note));
      savedNotePrivacyPolicies.current.set(note.id, note.privacyPolicy);
      replaceWorkspaceNote(noteId, note);
      setNoteConflicts((currentConflicts) => {
        const nextConflicts = { ...currentConflicts };
        delete nextConflicts[noteId];
        return nextConflicts;
      });
    } catch (error) {
      setNoteConflicts((currentConflicts) => ({ ...currentConflicts, [noteId]: { loading: false, error: executionErrorText(error) } }));
    }
  }, [projectCatalog, replaceWorkspaceNote]);

  const loadWorkspaceNotesPage = useCallback(async (cursor: string | null, append: boolean) => {
    if (notesPageLoading) return;
    setNotesPageLoading(true);
    setNotesPageError(null);
    try {
      const page = await api.fetchWorkspaceNotesPage(cursor, 50);
      const liveNotes = page.items.map((record) => workspaceNoteFromRecord(record, projectCatalog));
      for (const record of page.items) savedNoteRevisions.current.set(record.id, record.revision);
      for (const note of liveNotes) {
        savedNoteFingerprints.current.set(note.id, workspaceNoteFingerprint(note));
        savedNotePrivacyPolicies.current.set(note.id, note.privacyPolicy);
      }
      const currentNotes = append ? notesRef.current : notesRef.current.filter((note) => note.source !== 'live');
      const existingIds = new Set(currentNotes.map((note) => note.id));
      const next = append
        ? [...currentNotes, ...liveNotes.filter((note) => !existingIds.has(note.id))]
        : [...liveNotes, ...currentNotes];
      notesRef.current = next;
      setNotes(next);
      setNotesNextCursor(page.nextCursor);
      notesLoaded.current = true;
      currentNotes.filter((note) => note.source === 'local').forEach(persistLocalWorkspaceNote);
    } catch (error) {
      const message = executionErrorText(error);
      setNotesPageError(message);
      pushToast('Could not load saved Notes', message);
    } finally {
      setNotesPageLoading(false);
    }
  }, [notesPageLoading, persistLocalWorkspaceNote, projectCatalog, pushToast]);

  useEffect(() => {
    if ((surface !== 'notes' && surface !== 'study') || notesLoaded.current || notesInitialRequested.current || notesPageLoading) return;
    notesInitialRequested.current = true;
    void loadWorkspaceNotesPage(null, false);
  }, [loadWorkspaceNotesPage, notesPageLoading, surface]);

  const loadMoreWorkspaceNotes = useCallback(() => {
    void loadWorkspaceNotesPage(notesNextCursor, notesLoaded.current);
  }, [loadWorkspaceNotesPage, notesNextCursor]);

  const syncWorkspaceNotesFromServer = useCallback(() => {
    notesLoaded.current = false;
    notesInitialRequested.current = false;
    void loadWorkspaceNotesPage(null, false);
  }, [loadWorkspaceNotesPage]);

  const openBoardNoteInNotes = useCallback((noteId: string) => {
    setFocusedWorkspaceNoteId(noteId);
    setNotesProjectScopeId(activeProjectId);
    openOrActivateTab({ ...AURA_TAB, subtitle: 'Notes', surface: 'notes' });
    notesLoaded.current = false;
    notesInitialRequested.current = false;
    void loadWorkspaceNotesPage(null, false);
  }, [activeProjectId, loadWorkspaceNotesPage, openOrActivateTab]);

  useEffect(() => {
    if (
      surface !== 'notes' || !focusedWorkspaceNoteId || notes.some((note) => note.id === focusedWorkspaceNoteId)
      || !notesNextCursor || notesPageLoading || notesPageError
    ) return;
    void loadWorkspaceNotesPage(notesNextCursor, true);
  }, [focusedWorkspaceNoteId, loadWorkspaceNotesPage, notes, notesNextCursor, notesPageError, notesPageLoading, surface]);

  useEffect(() => {
    if (surface !== 'study') return;
    let active = true;
    setLoadingDueStudyCards(true);
    setDueStudyCardsLoadError(null);
    void api.fetchStudyReviewQueuePage().then((page) => {
      if (!active) return;
      setDueStudyCards(page.items);
      setDueStudyCardsNextCursor(page.nextCursor);
    }).catch((error: unknown) => {
      if (active) setDueStudyCardsLoadError(executionErrorText(error));
    }).finally(() => {
      if (active) setLoadingDueStudyCards(false);
    });
    return () => { active = false; };
  }, [surface]);

  useEffect(() => {
    if (surface !== 'study' || studySessionsLoaded.current) return;
    let active = true;
    void Promise.all([api.fetchStudySessionsPage(), api.fetchStudyCardsPage()]).then(([sessionsPage, cardsPage]) => {
      if (!active) return;
      setStudySessions(sessionsPage.items);
      setStudySessionsNextCursor(sessionsPage.nextCursor);
      setStudyCards(cardsPage.items);
      setStudyCardsNextCursor(cardsPage.nextCursor);
      studySessionsLoaded.current = true;
    }).catch((error: unknown) => {
      if (active) pushToast('Could not load Study workspace', executionErrorText(error));
    });
    return () => { active = false; };
  }, [pushToast, surface]);

  const loadOlderStudySessions = useCallback(async () => {
    if (!studySessionsNextCursor || loadingOlderStudySessions) return;
    setLoadingOlderStudySessions(true);
    setStudySessionsLoadError(null);
    try {
      const page = await api.fetchStudySessionsPage(studySessionsNextCursor);
      setStudySessions((current) => {
        const existingIds = new Set(current.map((session) => session.id));
        return [...current, ...page.items.filter((session) => !existingIds.has(session.id))];
      });
      setStudySessionsNextCursor(page.nextCursor);
    } catch (error) {
      setStudySessionsLoadError(executionErrorText(error));
    } finally {
      setLoadingOlderStudySessions(false);
    }
  }, [loadingOlderStudySessions, studySessionsNextCursor]);

  const loadOlderStudyCards = useCallback(async () => {
    if (!studyCardsNextCursor || loadingOlderStudyCards) return;
    setLoadingOlderStudyCards(true);
    setStudyCardsLoadError(null);
    try {
      const page = await api.fetchStudyCardsPage(studyCardsNextCursor);
      setStudyCards((current) => {
        const existingIds = new Set(current.map((card) => card.id));
        return [...current, ...page.items.filter((card) => !existingIds.has(card.id))];
      });
      setStudyCardsNextCursor(page.nextCursor);
    } catch (error) {
      setStudyCardsLoadError(executionErrorText(error));
    } finally {
      setLoadingOlderStudyCards(false);
    }
  }, [loadingOlderStudyCards, studyCardsNextCursor]);

  const loadOlderDueStudyCards = useCallback(async () => {
    if (!dueStudyCardsNextCursor || loadingOlderDueStudyCards) return;
    setLoadingOlderDueStudyCards(true);
    setDueStudyCardsLoadError(null);
    try {
      const page = await api.fetchStudyReviewQueuePage(dueStudyCardsNextCursor);
      setDueStudyCards((current) => {
        const existingIds = new Set(current.map((card) => card.id));
        return [...current, ...page.items.filter((card) => !existingIds.has(card.id))];
      });
      setDueStudyCardsNextCursor(page.nextCursor);
    } catch (error) {
      setDueStudyCardsLoadError(executionErrorText(error));
    } finally {
      setLoadingOlderDueStudyCards(false);
    }
  }, [dueStudyCardsNextCursor, loadingOlderDueStudyCards]);

  const refreshDueStudyCards = useCallback(async () => {
    setLoadingDueStudyCards(true);
    setDueStudyCardsLoadError(null);
    try {
      const page = await api.fetchStudyReviewQueuePage();
      setDueStudyCards(page.items);
      setDueStudyCardsNextCursor(page.nextCursor);
    } catch (error) {
      setDueStudyCardsLoadError(executionErrorText(error));
    } finally {
      setLoadingDueStudyCards(false);
    }
  }, []);

  const startStudySession = useCallback(async (item: LibraryItem) => {
    if (item.source !== 'imported' || item.syncState !== 'synced') return;
    try {
      const session = await api.startStudySession(item.id, item.name, item.id);
      setStudySessions((current) => [session, ...current]);
      pushToast('Study session started', `${item.name} · linked to its Library reference.`);
    } catch (error) {
      pushToast('Study session was not started', executionErrorText(error));
    }
  }, [pushToast]);

  const startStudyFromNote = useCallback(async (note: WorkspaceNote) => {
    if (note.source !== 'live') return;
    try {
      const session = await api.startStudySession(note.id, note.title, note.id);
      setStudySessions((current) => [session, ...current]);
      studySessionsLoaded.current = true;
      setFocusedStudySessionId(session.id);
      pushToast('Study session started', `${note.title} · linked to its saved Note and privacy setting.`);
    } catch (error) {
      pushToast('Study session was not started', executionErrorText(error));
    }
  }, [pushToast]);

  const startStudyFromResearchClaim = useCallback(async (objectId: string, title: string, projectName: string) => {
    try {
      const session = await api.startStudySession(objectId, title, objectId, projectName);
      setStudySessions((current) => [session, ...current]);
      studySessionsLoaded.current = true;
      setFocusedStudySessionId(session.id);
      pushToast('Study session started', `${session.track_title} · linked to a verified Research finding.`);
      handleSidebarNavigate('study');
    } catch (error) {
      pushToast('Study session was not started', executionErrorText(error));
    }
  }, [handleSidebarNavigate, pushToast]);

  const completeStudySession = useCallback(async (sessionId: string) => {
    try {
      const session = await api.completeStudySession(sessionId);
      setStudySessions((current) => current.map((item) => item.id === session.id ? session : item));
      pushToast('Study session completed', `${session.track_title} · saved to your workspace.`);
    } catch (error) {
      pushToast('Study session was not updated', executionErrorText(error));
    }
  }, [pushToast]);

  const saveStudyReflection = useCallback(async (sessionId: string, reflection: string, expectedRevision: number) => {
    const session = await api.updateStudySessionReflection(sessionId, reflection, expectedRevision);
    setStudySessions((current) => current.map((item) => item.id === session.id ? session : item));
    pushToast('Learning reflection saved', 'It is stored with this Study session and can be reused as workspace context.');
  }, [pushToast]);

  const createStudyCard = useCallback(async (sessionId: string, question: string, answer: string) => {
    const card = await api.createStudyCard(sessionId, question, answer);
    setStudyCards((current) => [...current, card]);
    setDueStudyCards((current) => current.some((item) => item.id === card.id) ? current : [card, ...current]);
    pushToast('Learning card saved', 'It is linked to this session and its source in the workspace graph.');
  }, [pushToast]);

  const updateStudyCard = useCallback(async (cardId: string, sessionId: string, question: string, answer: string, expectedRevision: number) => {
    const card = await api.updateStudyCard(cardId, sessionId, question, answer, expectedRevision);
    setStudyCards((current) => current.map((item) => item.id === card.id ? card : item));
    const isDue = !card.next_review_at || Date.parse(card.next_review_at) <= Date.now();
    setDueStudyCards((current) => isDue
      ? (current.some((item) => item.id === card.id) ? current.map((item) => item.id === card.id ? card : item) : [card, ...current])
      : current.filter((item) => item.id !== card.id));
    pushToast('Learning card updated', 'The user-authored card was saved to the workspace graph.');
  }, [pushToast]);

  const reviewStudyCard = useCallback(async (cardId: string, sessionId: string, rating: StudyCardRating, expectedRevision: number) => {
    const card = await api.reviewStudyCard(cardId, sessionId, rating, expectedRevision);
    setStudyCards((current) => current.map((item) => item.id === card.id ? card : item));
    setDueStudyCards((current) => current.filter((item) => item.id !== card.id));
    return card;
  }, []);

  const deleteStudyCard = useCallback(async (cardId: string, sessionId: string, expectedRevision: number) => {
    await api.deleteStudyCard(cardId, sessionId, expectedRevision);
    setStudyCards((current) => current.filter((item) => item.id !== cardId));
    setDueStudyCards((current) => current.filter((item) => item.id !== cardId));
    pushToast('Learning card deleted', 'Its project links and provenance edge were removed.');
  }, [pushToast]);

  useEffect(() => () => {
    noteSyncTimers.current.forEach((timer) => window.clearTimeout(timer));
    noteSyncTimers.current.clear();
  }, []);

  const handleApprovalDecision = useCallback(
    async (
      decision: 'approved' | 'rejected' | 'edited',
      notes?: string,
      editedInput?: Record<string, any>
    ) => {
      const approval = activeThreadLive.approval;
      if (!approval) return;

      // ── Typed approval thread binding ──────────────────────────────────────
      // `approvalOrigins` maps approval.id → originatingThreadId, set at the
      // moment the approval was raised.  This replaces the `as any` hack and
      // survives the user navigating to a different thread before deciding.
      const originatingThreadId: string =
        approvalOrigins[approval.id] ?? activeThreadId ?? '';
      if (!originatingThreadId) return;

      patchThreadLive(originatingThreadId, { runStatus: 'running' });
      try {
        const decisionResp = await api.submitApproval(
          approval.id,
          decision,
          notes,
          editedInput
        );

        patchThreadLive(originatingThreadId, { runStatus: decisionResp.execution_status });

        if (decisionResp.execution_status === 'waiting_for_approval' && decisionResp.approval_id) {
          const nextApp = await api.fetchApproval(decisionResp.approval_id);
          // Register the next approval in the typed map
          setApprovalOrigins((prev) => ({ ...prev, [nextApp.id]: originatingThreadId }));
          patchThreadLive(originatingThreadId, { approval: nextApp });
        } else {
          patchThreadLive(originatingThreadId, { approval: null });
          if (decisionResp.final_response) {
            let steps: ExecutionStep[] = [];
            let plan = undefined as ReturnType<typeof extractPlanFromRunEvents>;
            let provenance = [] as ReturnType<typeof contextProvenanceFromRunEvents>;
            let contextTokens: number | undefined;
            let memoryUpdates = [] as ReturnType<typeof userMemoryUpdatesFromRunEvents>;
            let projectMemoryUpdates = [] as ReturnType<typeof projectMemoryUpdatesFromRunEvents>;
            let routingSummary = {} as ReturnType<typeof routingSummaryFromRunEvents>;
            if (decisionResp.run_id) {
              try {
                const rDetail = await api.fetchRunDetails(decisionResp.run_id);
                patchThreadLive(originatingThreadId, { runDetail: rDetail });
                steps = mapRunEventsToExecutionSteps(rDetail.events);
                plan = extractPlanFromRunEvents(rDetail.events, { active: false });
                provenance = contextProvenanceFromRunEvents(rDetail.events);
                contextTokens = compiledContextTokenCount(rDetail.events);
                memoryUpdates = userMemoryUpdatesFromRunEvents(rDetail.events);
                projectMemoryUpdates = projectMemoryUpdatesFromRunEvents(rDetail.events);
                routingSummary = routingSummaryFromRunEvents(rDetail.events);
              } catch (e) {
                console.warn('Failed to fetch run details after approval', e);
              }
            }

            const nonce = Date.now();
            const assistantMsg: ChatMessage = {
              id: `live-approval-assistant-${nonce}`,
              runId: decisionResp.run_id,
              role: 'assistant',
              branch: 'Root',
              nodeId: `live-approval-assistant-node-${nonce}`,
              content: decisionResp.final_response,
              rich_content: decisionResp.rich_content,
              timestamp: 'just now',
              created_at: new Date().toISOString(),
              status: decisionResp.execution_status === 'failed' ? 'Failed' : decisionResp.execution_status === 'cancelled' ? 'Cancelled' : 'Completed',
              executionLabel: steps.length > 0 ? `Kuractus · ${steps.length} steps` : undefined,
              execution: steps.length > 0 ? steps : undefined,
              plan,
              provenance,
              contextTokens,
              memoryUpdates,
              projectMemoryUpdates,
              ...routingSummary,
            };
            // Append to ORIGINATING thread, not the currently active one
            updateThreadMessages(originatingThreadId, (prev) => [...prev, assistantMsg]);
            if (activeProject?.name) notifyWorkspaceGraphChanged(activeProject.name);
          }
        }

        // Fix 5: use decisionResp.run_id as the authoritative ID for this refresh;
        // fall back to the thread's stored runId only if the response omits it.
        const runId = decisionResp.run_id ?? threadLiveStates[originatingThreadId]?.runId;
        if (runId) {
          void refreshInspectorData(originatingThreadId, runId);
        }
        if (activeProject?.name) {
          void loadMemoryPage(activeProject.name);
        }
      } catch (err: any) {
        patchThreadLive(originatingThreadId, { runStatus: 'failed' });
        console.error('Approval decision error:', err);
      }
    },
    [
      activeThreadLive.approval,
      activeThreadId,
      approvalOrigins,
      threadLiveStates,
      updateThreadMessages,
      refreshInspectorData,
      activeProject?.name,
      loadMemoryPage,
    ]
  );

  const handleRoutingConfirmationDecision = useCallback(async (decision: 'approved' | 'rejected') => {
    const confirmation = activeThreadLive.routingConfirmation;
    const originatingThreadId = activeThreadId;
    const originatingRunId = activeThreadLive.runId;
    if (!confirmation || !originatingThreadId) return;

    patchThreadLive(originatingThreadId, { runStatus: 'resuming_routing' });
    try {
      const result = await api.decideRoutingConfirmation(confirmation.id, decision);
      patchThreadLive(originatingThreadId, {
        runId: result.run_id,
        runStatus: result.execution_status,
        routingConfirmation: null,
      });

      if (result.execution_status === 'waiting_for_routing_confirmation' && result.next_routing_confirmation_id) {
        const next = await api.fetchRoutingConfirmation(result.next_routing_confirmation_id);
        patchThreadLive(originatingThreadId, {
          routingConfirmation: { id: next.id, provider: next.proposed_provider, model: next.proposed_model },
        });
      } else if (result.execution_status === 'waiting_for_approval' && result.approval_id) {
        const approval = await api.fetchApproval(result.approval_id);
        setApprovalOrigins((current) => ({ ...current, [approval.id]: originatingThreadId }));
        patchThreadLive(originatingThreadId, { approval });
      } else if (result.final_response) {
        const detail = await api.fetchRunDetails(result.run_id).catch(() => null);
        if (detail) patchThreadLive(originatingThreadId, { runDetail: detail });
        const events = detail?.events ?? [];
        const steps = events.length ? mapRunEventsToExecutionSteps(events) : [];
        const assistantMsg: ChatMessage = {
          id: `live-routing-confirmation-${Date.now()}`,
          runId: result.run_id,
          role: 'assistant',
          branch: 'Root',
          content: result.final_response,
          rich_content: result.rich_content,
          timestamp: 'just now',
          created_at: new Date().toISOString(),
          status: result.execution_status === 'failed' ? 'Failed' : result.execution_status === 'cancelled' ? 'Cancelled' : 'Completed',
          executionLabel: steps.length > 0 ? `Kuractus · ${steps.length} steps` : undefined,
          execution: steps.length > 0 ? steps : undefined,
          plan: extractPlanFromRunEvents(events, { active: false }),
          provenance: contextProvenanceFromRunEvents(events),
          contextTokens: compiledContextTokenCount(events),
          memoryUpdates: userMemoryUpdatesFromRunEvents(events),
          projectMemoryUpdates: projectMemoryUpdatesFromRunEvents(events),
          ...routingSummaryFromRunEvents(events),
        };
        updateThreadMessages(originatingThreadId, (prev) => [...prev, assistantMsg]);
        if (activeProject?.name) notifyWorkspaceGraphChanged(activeProject.name);
      }
      if (result.execution_status !== 'waiting_for_approval') {
        const thread = chatThreads.find((item) => item.id === originatingThreadId);
        if (thread?.sessionId) {
          const { items } = await api.fetchPendingRoutingConfirmations(thread.sessionId, 1);
          const nextConfirmation = items[0];
          patchThreadLive(originatingThreadId, nextConfirmation ? {
            runId: nextConfirmation.root_run_id,
            runStatus: 'waiting_for_routing_confirmation',
            routingConfirmation: { id: nextConfirmation.id, provider: nextConfirmation.proposed_provider, model: nextConfirmation.proposed_model },
          } : { routingConfirmation: null });
        }
      }
      void refreshInspectorData(originatingThreadId, result.run_id);
    } catch (error) {
      if (error instanceof ApiError && error.status >= 500) {
        patchThreadLive(originatingThreadId, { runStatus: 'failed', routingConfirmation: null });
        updateThreadMessages(originatingThreadId, (prev) => [...prev, {
          id: `live-routing-err-${Date.now()}`,
          runId: originatingRunId ?? undefined,
          role: 'assistant',
          branch: 'Root',
          content: `Error: ${executionErrorText(error)}`,
          timestamp: 'just now',
          created_at: new Date().toISOString(),
          status: 'Failed',
        }]);
        if (originatingRunId) void refreshInspectorData(originatingThreadId, originatingRunId);
        if (activeProject?.name) notifyWorkspaceGraphChanged(activeProject.name);
      } else {
        patchThreadLive(originatingThreadId, { runStatus: 'waiting_for_routing_confirmation' });
      }
      pushToast('Routing decision failed', executionErrorText(error));
    }
  }, [activeProject?.name, activeThreadLive.routingConfirmation, activeThreadLive.runId, activeThreadId, chatThreads, notifyWorkspaceGraphChanged, updateThreadMessages, refreshInspectorData, pushToast]);

  const automationFromRecord = useCallback((record: AutomationRecordResponse, catalog: ProjectRecord[]): AutomationRecord => {
    const project = record.project_name
      ? catalog.find((item) => item.name.toLowerCase() === record.project_name!.toLowerCase())
      : undefined;
    const seconds = record.interval_seconds;
    const schedule = record.schedule ?? { mode: 'interval' as const, local_time: null, weekdays: [], timezone: 'UTC' };
    const weekdayNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const intervalLabel = schedule.mode === 'daily' ? `Daily · ${schedule.local_time} (${schedule.timezone})`
      : schedule.mode === 'weekly' ? `${schedule.weekdays.map((day) => weekdayNames[day]).join(', ')} · ${schedule.local_time} (${schedule.timezone})`
      : seconds % 86400 === 0 ? `Every ${seconds / 86400} day${seconds / 86400 === 1 ? '' : 's'}`
      : seconds % 3600 === 0 ? `Every ${seconds / 3600} hour${seconds / 3600 === 1 ? '' : 's'}`
      : seconds % 60 === 0 ? `Every ${seconds / 60} minute${seconds / 60 === 1 ? '' : 's'}`
      : `Every ${seconds} second${seconds === 1 ? '' : 's'}`;
    const latest = record.latest_execution;
    const lastAt = latest?.queued_at ?? record.last_run_at;
    return {
      id: record.id, name: record.name, description: record.description, instruction: record.instruction, schedule,
      revision: record.revision,
      enabled: record.enabled, scope: record.scope, projectId: project?.id, projectName: record.project_name ?? undefined, intervalSeconds: seconds,
      webhookEnabled: record.webhook_enabled, webhookPath: record.webhook_path, webhookSecret: record.webhook_secret,
      archived: record.archived,
      trigger: intervalLabel, actions: ['Run through Kuractus'],
      lastRun: lastAt ? new Date(lastAt).toLocaleString() : 'Never',
      nextRun: record.enabled ? new Date(record.next_run_at).toLocaleString() : 'Paused',
      lastRunAt: record.last_run_at, nextRunAt: record.next_run_at,
      latestExecution: latest ? { eventId: latest.event_id, runId: latest.run_id, queuedAt: latest.queued_at, status: latest.status, retryCount: latest.retry_count, triggerType: latest.trigger_type } : null,
      status: record.enabled ? latest?.status as AutomationRecord['status'] ?? 'ready' : 'paused', source: 'live',
    };
  }, []);

  const createAutomation = useCallback(async (input: {
    name: string; description: string; instruction: string; scope: 'global' | 'project';
    project_name?: string; interval_seconds: number;
    schedule: { mode: 'interval' | 'daily' | 'weekly'; local_time: string | null; weekdays: number[]; timezone: string };
    webhook_enabled?: boolean;
  }) => {
    const record = await api.createAutomation(input);
    const item = automationFromRecord(record, projectCatalog);
    const savedItem = { ...item, webhookSecret: null };
    setAutomations((current) => [savedItem, ...current.filter((entry) => entry.id !== item.id)]);
    setAutomationSummary((current) => ({ total: current.total + 1, enabled: current.enabled + (item.enabled ? 1 : 0) }));
    return item;
  }, [automationFromRecord, projectCatalog]);

  const updateAutomation = useCallback(async (automationId: string, input: {
    name: string; description: string; instruction: string; interval_seconds: number;
    schedule: { mode: 'interval' | 'daily' | 'weekly'; local_time: string | null; weekdays: number[]; timezone: string };
    webhook_enabled?: boolean;
  }, expectedRevision: number) => {
    const record = await api.updateAutomation(automationId, { ...input, expected_revision: expectedRevision });
    const updated = automationFromRecord(record, projectCatalog);
    setAutomations((current) => current.map((item) => item.id === automationId ? { ...updated, webhookSecret: null } : item));
    pushToast('Automation updated', 'Future scheduled runs will use the saved routine settings.');
    return updated;
  }, [automationFromRecord, projectCatalog, pushToast]);

  const setAutomationArchived = useCallback(async (automation: AutomationRecord, archived: boolean) => {
    if (automation.source !== 'live' || automationArchiveRequests.current.has(automation.id)) return;
    automationArchiveRequests.current.add(automation.id);
    try {
      if (automation.revision === undefined) throw new Error('Reload this automation before changing it.');
      const record = await api.setAutomationArchived(automation.id, archived, automation.revision);
      const updated = automationFromRecord(record, projectCatalog);
      setAutomations((current) => {
        if (archived && !includeArchivedAutomations) return current.filter((item) => item.id !== automation.id);
        return current.map((item) => item.id === automation.id ? updated : item);
      });
      if (archived) {
        setAutomationSummary((current) => ({ total: Math.max(0, current.total - 1), enabled: Math.max(0, current.enabled - (automation.enabled ? 1 : 0)) }));
        pushToast('Automation archived', 'Future scheduled runs are paused. Its run history is preserved.');
      } else {
        setAutomationSummary((current) => ({ ...current, total: current.total + 1 }));
        pushToast('Automation restored', 'It remains paused until you resume it. Its run history is preserved.');
      }
    } catch (error) {
      pushToast(archived ? 'Could not archive automation' : 'Could not restore automation', executionErrorText(error));
    } finally {
      automationArchiveRequests.current.delete(automation.id);
    }
  }, [automationFromRecord, includeArchivedAutomations, projectCatalog, pushToast]);

  const duplicateAutomation = useCallback(async (automation: AutomationRecord) => {
    if (automation.source !== 'live') return;
    try {
      const record = await api.duplicateAutomation(automation.id);
      const duplicate = automationFromRecord(record, projectCatalog);
      setAutomations((current) => [duplicate, ...current.filter((item) => item.id !== duplicate.id)]);
      setAutomationSummary((current) => ({ ...current, total: current.total + 1 }));
      pushToast('Automation duplicated', 'The new copy is paused and has separate run history.');
    } catch (error) {
      pushToast('Could not duplicate automation', executionErrorText(error));
    }
  }, [automationFromRecord, projectCatalog, pushToast]);

  const setAutomationEnabled = useCallback(async (automation: AutomationRecord, enabled: boolean) => {
    if (automation.source !== 'live') return;
    try {
      if (automation.revision === undefined) throw new Error('Reload this automation before changing it.');
      const record = await api.setAutomationEnabled(automation.id, enabled, automation.revision);
      const updated = automationFromRecord(record, projectCatalog);
      setAutomations((current) => current.map((item) => item.id === updated.id ? updated : item));
      if (updated.enabled !== automation.enabled) {
        setAutomationSummary((current) => ({ ...current, enabled: Math.max(0, current.enabled + (updated.enabled ? 1 : -1)) }));
      }
    } catch (error) {
      pushToast('Could not update automation', executionErrorText(error));
    }
  }, [automationFromRecord, projectCatalog, pushToast]);

  const runAutomation = useCallback(async (automation: AutomationRecord) => {
    if (automation.source !== 'live' || !automation.enabled) return;
    try {
      const result = await api.runAutomation(automation.id);
      void api.fetchAutomationStatuses([automation.id]).then((records) => {
        const updated = records[0];
        if (updated?.latest_execution?.event_id !== result.event_id) return;
        const item = automationFromRecord(updated, projectCatalog);
        setAutomations((current) => current.map((entry) => entry.id === item.id ? item : entry));
      }).catch(() => {});
      pushToast(`Queued · ${automation.name}`, `Kuractus accepted the run (${result.event_id.slice(0, 8)}).`);
    } catch (error) {
      pushToast('Could not queue automation', executionErrorText(error));
    }
  }, [automationFromRecord, projectCatalog, pushToast]);

  const cancelAutomationRun = useCallback(async (automationId: string, eventId: string) => {
    const cancelled = await api.cancelAutomationRun(automationId, eventId);
    setAutomations((current) => current.map((item) => item.id === automationId && item.latestExecution?.eventId === eventId
      ? {
        ...item,
        latestExecution: { ...item.latestExecution, status: cancelled.status },
        status: cancelled.status === 'cancelled' ? 'ready' : cancelled.status as AutomationRecord['status'],
      }
      : item));
    pushToast(
      cancelled.status === 'cancelled' ? 'Queued run cancelled' : 'Stop requested',
      cancelled.status === 'cancelled'
        ? 'Kuractus had not started this run. Its history is preserved.'
        : 'Kuractus will stop at the next safe execution boundary; an operation already in progress may finish.',
    );
    return cancelled;
  }, [pushToast]);

  const reloadStudyContent = useCallback(async () => {
    const [sessions, cards, duePage] = await Promise.all([
      api.fetchStudySessions(),
      api.fetchStudyCards(),
      api.fetchStudyReviewQueuePage(),
    ]);
    setStudySessions(sessions);
    setStudySessionsNextCursor(null);
    setStudySessionsLoadError(null);
    setStudyCards(cards);
    setStudyCardsNextCursor(null);
    setStudyCardsLoadError(null);
    setDueStudyCards(duePage.items);
    setDueStudyCardsNextCursor(duePage.nextCursor);
    setDueStudyCardsLoadError(null);
    studySessionsLoaded.current = true;
  }, []);

  const retryAutomationRun = useCallback(async (automationId: string, eventId: string) => {
    const retried = await api.retryAutomationRun(automationId, eventId);
    setAutomations((current) => current.map((item) => item.id === automationId
      ? {
        ...item,
        latestExecution: {
          eventId: retried.event_id,
          runId: retried.run_id,
          queuedAt: retried.queued_at,
          status: retried.status,
          retryCount: retried.retry_count,
          triggerType: retried.trigger_type,
        },
        status: 'queued',
      }
      : item));
    pushToast('Retry queued', 'Kuractus created a fresh run using the saved Automation instruction.');
    return retried;
  }, [pushToast]);

  const refreshAutomationAfterApproval = useCallback(async (automationId: string) => {
    try {
      const records = await api.fetchAutomationStatuses([automationId]);
      const record = records[0];
      if (!record) return;
      const updated = automationFromRecord(record, projectCatalog);
      setAutomations((current) => current.map((item) => item.id === automationId ? updated : item));
    } catch (error) {
      pushToast('Could not refresh automation status', executionErrorText(error));
    }
  }, [automationFromRecord, projectCatalog, pushToast]);

  const loadAutomationPage = useCallback(async (cursor?: string | null, includeArchived = includeArchivedAutomations) => {
    if (automationPageRequest.current) return;
    automationPageRequest.current = true;
    setAutomationPageLoading(true);
    setAutomationPageError(null);
    try {
      const page = await api.fetchAutomations(cursor, 50, includeArchived);
      const records = page.automations.map((record) => automationFromRecord(record, projectCatalog));
      setAutomations((current) => {
        const examples = current.filter((item) => item.source !== 'live');
        if (!cursor) return [...records, ...examples];
        const merged = new Map(current.map((item) => [item.id, item]));
        records.forEach((item) => merged.set(item.id, item));
        return [...merged.values()];
      });
      setAutomationCursor(page.nextCursor);
      automationsLoaded.current = true;
    } catch (error) {
      const detail = executionErrorText(error);
      setAutomationPageError(error instanceof ApiError && error.status >= 500
        ? `HTTP ${error.status} while reading saved automations. This read-only request did not start or change any automation. ${isDesktopApp
          ? `Check Desktop Runtime → Runtime log for details, then retry. (${detail})`
          : `The web preview's API proxy cannot reach the backend at 127.0.0.1:8000; check that service, then retry. (${detail})`}`
        : `The saved automation list could not be reached. This request did not run or change any automations. ${detail}`);
    } finally {
      automationPageRequest.current = false;
      setAutomationPageLoading(false);
    }
  }, [automationFromRecord, includeArchivedAutomations, isDesktopApp, projectCatalog]);

  const toggleArchivedAutomations = useCallback(() => {
    const next = !includeArchivedAutomations;
    setIncludeArchivedAutomations(next);
    setAutomationCursor(null);
    setAutomations((current) => current.filter((item) => item.source !== 'live'));
    automationsLoaded.current = false;
    void loadAutomationPage(undefined, next);
  }, [includeArchivedAutomations, loadAutomationPage]);

  useEffect(() => {
    const waitingForDesktopApi = isDesktopApp && runtimePhase !== 'ready';
    if (waitingForDesktopApi || (!isDesktopApp && surface !== 'automations') || automationsLoaded.current || automationInitialAttempted.current || automationPageLoading) return;
    automationInitialAttempted.current = true;
    void loadAutomationPage();
  }, [automationPageLoading, loadAutomationPage, runtimePhase, surface]);

  const inFlightAutomationIds = automations
    .filter((item) => item.source === 'live' && ['queued', 'running'].includes(item.latestExecution?.status ?? ''))
    .map((item) => item.id);
  const inFlightAutomationKey = inFlightAutomationIds.join('|');
  useEffect(() => {
    const waitingForDesktopApi = isDesktopApp && runtimePhase !== 'ready';
    if (waitingForDesktopApi || (!isDesktopApp && surface !== 'automations') || !automationsLoaded.current || !inFlightAutomationKey) return;
    const timer = window.setInterval(() => {
      void api.fetchAutomationStatuses(inFlightAutomationKey.split('|')).then((records) => {
        const updates = new Map(records.map((record) => [record.id, automationFromRecord(record, projectCatalog)]));
        setAutomations((current) => {
          return current.map((item) => updates.get(item.id) ?? item);
        });
      }).catch(() => {});
    }, 3000);
    return () => window.clearInterval(timer);
  }, [automationFromRecord, inFlightAutomationKey, projectCatalog, surface]);

  const activeConnection = directoryConnections.find((item) => item.id === activeConnectionId) ?? null;
  const title = surface === 'global-home' ? 'Home'
    : surface === 'conversation' ? 'Conversation'
    : surface === 'preferences' ? 'Preferences'
    : surface === 'search-results' ? 'Workspace Search'
    : surface === 'library' ? 'Library'
    : surface === 'notes' ? 'Notes'
    : surface === 'study' ? 'Study'
    : surface === 'automations' ? 'Automations'
    : surface === 'projects' ? 'Projects'
    : surface === 'project-overview' ? 'Overview'
    : surface === 'project-files' ? 'Files'
    : surface === 'project-memory' ? 'Memory'
    : surface === 'workspace' ? mode === 'chat' ? 'Conversations' : mode === 'board' ? 'Board' : 'Split'
    : surface === 'folder-viewer' ? activeConnection?.name ?? 'Connected folder'
    : surface === 'file-viewer' ? activeFilePreview?.name ?? 'File'
    : 'Home';

  const homeConversations = useMemo(() => chatThreads.flatMap((thread) => {
    if (thread.source === 'demo') return [];
    const project = activeProjectCatalog.find((item) => item.id === thread.projectId);
    return project ? [{ thread, project }] : [];
  }), [activeProjectCatalog, chatThreads]);
  const conversationList = useMemo(() => chatThreads.flatMap((thread) => {
    if (thread.source === 'demo') return [];
    const project = activeProjectCatalog.find((item) => item.id === thread.projectId) ?? null;
    return !thread.projectId || project ? [{ thread, project }] : [];
  }), [activeProjectCatalog, chatThreads]);
  const sidebarThreads = useMemo(() => conversationList.map(({ thread }) => thread), [conversationList]);

  const loadMoreWorkspaceSearch = async () => {
    if (!workspaceSearch.query || !workspaceSearch.nextCursor || workspaceSearch.loading || workspaceSearch.loadingMore) return;
    const requestId = ++workspaceSearchRequest.current;
    const { query, projectName, nextCursor } = workspaceSearch;
    setWorkspaceSearch((current) => ({ ...current, loadingMore: true, error: null }));
    try {
      const page = await api.searchWorkspace(query, projectName ?? undefined, nextCursor);
      if (workspaceSearchRequest.current !== requestId) return;
      setWorkspaceSearch((current) => {
        if (current.query !== query || current.projectName !== projectName) return current;
        const seen = new Set(current.results.map((item) => item.object_id));
        return {
          ...current,
          results: [...current.results, ...page.items.filter((item) => !seen.has(item.object_id))],
          nextCursor: page.nextCursor,
          loadingMore: false,
        };
      });
    } catch (error) {
      if (workspaceSearchRequest.current !== requestId) return;
      setWorkspaceSearch((current) => current.query === query
        ? { ...current, loadingMore: false, error: executionErrorText(error) }
        : current);
    }
  };

  const retryWorkspaceSearch = () => {
    const query = workspaceSearch.query.trim();
    if (!query) return;
    const projectName = workspaceSearch.projectName;
    const requestId = ++workspaceSearchRequest.current;
    setWorkspaceSearch((current) => ({ ...current, loading: true, loadingMore: false, error: null }));
    void Promise.allSettled([
      api.searchWorkspace(query, projectName ?? undefined),
      projectName ? Promise.resolve([] as IndexedFolderFile[]) : searchDirectoryIndexes(query),
    ]).then(([workspace, folderFiles]) => {
      if (workspaceSearchRequest.current !== requestId) return;
      const results: WorkspaceSearchResult[] = workspace.status === 'fulfilled' ? [...workspace.value.items] : [];
      if (folderFiles.status === 'fulfilled') {
        results.push(...folderFiles.value.map((file) => ({
          object_id: `external:${file.connectionId}:${file.relativePath}`,
          object_type: 'file_reference',
          title: file.name,
          excerpt: `${file.connectionName} / ${file.relativePath}`,
          project_name: null,
          created_by: 'external',
          updated_at: new Date(file.lastModified).toISOString(),
          source: 'connected-folder' as const,
          connection_id: file.connectionId,
          connection_name: file.connectionName,
          relative_path: file.relativePath,
          size: file.size,
          mime_type: file.mimeType,
        })));
      }
      const errors = [
        ...(workspace.status === 'rejected' ? [executionErrorText(workspace.reason)] : []),
        ...(folderFiles.status === 'rejected' ? ['Connected-folder search is unavailable in this browser.'] : []),
      ];
      setWorkspaceSearch({ query, projectName, results, nextCursor: workspace.status === 'fulfilled' ? workspace.value.nextCursor : null, loading: false, loadingMore: false, error: errors.length ? errors.join(' ') : null });
    });
  };

  const handleOpenWorkspaceSearchResult = (projectName: string, objectId: string) => {
    const project = projectCatalog.find((item) => item.name === projectName);
    if (!project) return;
    setInspectorOpen(false);
    setConversationDirectoryOpen(false);
    requestBoardNodeFocus(objectId);
    openOrActivateTab({ id: `conversation-${project.id}`, title: 'Conversation', subtitle: project.name, kind: 'project', surface: 'conversation', projectId: project.id, mode: 'board' });
  };

  const handleOpenWorkspaceSearchNote = (objectId: string) => {
    setFocusedWorkspaceNoteId(objectId);
    handleSidebarNavigate('notes');
  };

  const handleOpenWorkspaceSearchLibraryItem = (objectId: string) => {
    setFocusedLibraryItemId(objectId);
    handleSidebarNavigate('library');
  };

  const handleOpenWorkspaceSearchStudySession = (objectId: string) => {
    setFocusedStudySessionId(objectId);
    handleSidebarNavigate('study');
  };

  const handleOpenConnectedSearchResult = (result: WorkspaceSearchResult) => {
    if (!result.connection_id || !result.relative_path || !result.connection_name) {
      pushToast('Could not open connected file', 'The original connection is missing. Refresh the folder index and try again.');
      return;
    }
    const indexedFile: IndexedFolderFile = {
      connectionId: result.connection_id,
      connectionName: result.connection_name,
      relativePath: result.relative_path,
      name: result.title,
      size: result.size ?? 0,
      lastModified: Date.parse(result.updated_at) || 0,
      mimeType: result.mime_type ?? '',
    };
    if (isDesktopApp && indexedFile.size > 25 * 1024 * 1024 && canOpenConnectedFileInWindows(indexedFile.name)) {
      void openConnectedFileInWindows(indexedFile).catch((error) => pushToast('Could not open connected file', executionErrorText(error)));
      return;
    }
    void openIndexedFolderFile(indexedFile).then((file) => handleConnectedFile(file, `${result.connection_name} / ${result.relative_path}`, indexedFile))
      .catch((error: unknown) => pushToast('Could not open connected file', executionErrorText(error)));
  };

  const handleOpenQuickAskResult = (result: WorkspaceSearchResult) => {
    setAuraOpen(false);
    if (result.object_type === 'manual_note' && !result.project_name) {
      handleOpenWorkspaceSearchNote(result.object_id);
    } else if (result.object_type === 'file_reference' && !result.project_name) {
      handleOpenWorkspaceSearchLibraryItem(result.object_id);
    } else if (result.object_type === 'study_session') {
      handleOpenWorkspaceSearchStudySession(result.object_id);
    } else if (result.object_type === 'study_card' && result.related_object_id) {
      handleOpenWorkspaceSearchStudySession(result.related_object_id);
    } else if (result.project_name) {
      handleOpenWorkspaceSearchResult(result.project_name, result.object_id);
    } else {
      setWorkspaceSearch({ query: result.title, projectName: null, results: [result], nextCursor: null, loading: false, loadingMore: false, error: null });
      openOrActivateTab({ ...AURA_TAB, subtitle: 'Search', surface: 'search-results' });
    }
  };

  const hasActiveProjectSummary = Boolean(activeProject && workspaceSummary.project_name === activeProject.name);
  const desktopRunEvents = useMemo(() => Object.entries(threadLiveStates).flatMap(([threadId, live]) => {
    if (!live.runStatus) return [];
    return [{
      eventId: `${threadId}:${live.runId ?? live.clientTurnId ?? 'run'}`,
      status: live.runStatus,
      approvalPending: Boolean(live.approval),
    }];
  }), [threadLiveStates]);
  const desktopAutomationRuns = useMemo(() => automations.flatMap((automation) => {
    if (automation.source !== 'live' || !automation.latestExecution) return [];
    return [{ eventId: automation.latestExecution.eventId, status: automation.latestExecution.status }];
  }), [automations]);
  const projectFileCount = activeProjectId
    ? (hasActiveProjectSummary ? workspaceSummary.project_library_count : 0) + projectArtifacts.filter((item) => item.projectId === activeProjectId).length
    : 0;
  const projectNoteCount = activeProjectId
    ? (hasActiveProjectSummary ? workspaceSummary.project_note_count : 0) + notes.filter((note) => note.source === 'demo' && note.projectIds.includes(activeProjectId)).length
    : 0;
  const projectWorkspaceActive = surface === 'workspace' || (surface === 'conversation' && !conversationDirectoryOpen);
  const projectNavigationActive: 'overview' | 'files' | 'memory' =
    surface === 'project-files' ? 'files' : surface === 'project-memory' ? 'memory' : 'overview';

  return (
    <div className={`app-shell ${inspectorOpen && projectWorkspaceActive ? 'with-inspector' : ''} ${sidebarCollapsed ? 'sidebar-is-collapsed' : ''}`}>
      <Sidebar
        projects={activeProjectCatalog}
        threads={sidebarThreads}
        activeThreadId={conversationDirectoryOpen ? null : activeThreadId}
        creatingConversation={creatingConversation}
        collapsed={sidebarCollapsed}
        runtimePhase={runtimePhase}
        active={activeNav}
        activeProjectId={conversationDirectoryOpen ? null : activeProjectId}
        onCollapsedChange={setSidebarCollapsed}
        onNavigate={handleSidebarNavigate}
        onProjectOpen={openProject}
        onNewProject={() => { handleSidebarNavigate('projects'); setProjectCreateRequest((current) => current + 1); }}
        onSelectConversation={openSidebarConversation}
        onNewStandaloneChat={newStandaloneConversation}
        onNewProjectChat={newProjectConversation}
        onRenameConversation={renameConversationThread}
        onDeleteConversation={deleteConversationThread}
      />

      <Topbar
        projectName={conversationDirectoryOpen ? null : activeProject?.name ?? null}
        globalTitle={title}
        desktop={isDesktopApp}
        projectWorkspace={Boolean(activeProject && surface === 'workspace' && mode === 'chat')}
        createLabel={surface === 'conversation' || (activeProject && surface === 'workspace') ? 'New conversation' : 'New project'}
        onCreate={() => {
          if (conversationDirectoryOpen) newDirectoryConversation(conversationDirectoryFilter === 'all' || conversationDirectoryFilter === 'standalone' ? null : conversationDirectoryFilter);
          else if (activeProject && projectWorkspaceActive) newThread();
          else if (allConversations) newStandaloneConversation();
          else { handleSidebarNavigate('projects'); setProjectCreateRequest((current) => current + 1); }
        }}
        inspectorOpen={inspectorOpen}
        onToggleInspector={() => setInspectorOpen((value) => !value)}
        onOpenSearch={() => setAuraOpen(true)}
        onLockApp={lockApp}
      />
      <ApiAccessDialog
        open={apiAccessOpen}
        tokenConfigured={Boolean(getApiToken())}
        onClose={() => setApiAccessOpen(false)}
        onSave={(token) => {
          if (!setApiToken(token)) {
            pushToast('Could not save API token', 'This browser does not allow session storage.');
            return;
          }
          setApiAccessOpen(false);
          window.location.reload();
        }}
        onForgetToken={() => {
          if (!setApiToken(null)) {
            pushToast('Could not remove API token', 'This browser does not allow session storage.');
            return;
          }
          setApiAccessOpen(false);
          window.location.reload();
        }}
      />
      {activeThreadLive.routingConfirmation ? <RoutingConfirmationNotice
        proposal={{ provider: activeThreadLive.routingConfirmation.provider, model: activeThreadLive.routingConfirmation.model }}
        busy={activeThreadLive.runStatus === 'resuming_routing'}
        onCancel={() => void handleRoutingConfirmationDecision('rejected')}
        onConfirm={() => void handleRoutingConfirmationDecision('approved')}
      /> : null}

      <main className={`workspace workspace--${surface === 'workspace' ? mode : surface}${surface === 'conversation' ? (conversationDirectoryOpen ? ' workspace--conversation-dir' : ' workspace--conversation-shell') : ''}`}>
        <Suspense fallback={<div className="workspace-loading" role="status">Loading workspace…</div>}>
        {surface === 'global-home' ? (
          <GlobalHome
            projects={activeProjectCatalog}
            conversations={homeConversations}
            defaultProjectId={activeProjectId}
            modelCatalog={catalog}
            noteCount={workspaceSummary.note_count}
            automationCount={automationSummary.total}
            onStartConversation={startConversationFromHome}
            onImportContextFiles={async (files, projectId) => (await importFiles(files, projectId)).map(({ id, name }) => ({ id, name }))}
            onOpenConversation={openHomeConversation}
            onOpenProjectConversations={openConversationForProject}
            onOpenConversations={() => handleSidebarNavigate('conversation')}
            onOpenProjects={() => handleSidebarNavigate('projects')}
            onConnectProvider={() => { if (isDesktopApp) setProviderSettingsRequest((current) => current + 1); else handleSidebarNavigate('preferences'); }}
          />
        ) : null}

        {surface === 'conversation' ? (
          <ConversationView
            projects={activeProjectCatalog}
            conversations={conversationList}
            projectId={activeTabId === 'conversations' ? null : activeProjectId}
            activeProjectId={activeProjectId}
            activeThreadId={activeThreadId}
            mode={mode}
            showDirectory={conversationDirectoryOpen}
            directoryFilter={conversationDirectoryFilter}
            onDirectoryFilterChange={setConversationDirectoryFilter}
            onSelectProject={(projectId) => projectId ? openConversationForProject(projectId) : openAllConversations()}
            onOpenProject={openProject}
            onChangeMode={handleModeChange}
            onOpenConversation={openConversationInHub}
            onNewConversation={newDirectoryConversation}
            onBackToList={conversationDirectoryOpen ? undefined : () => {
              setInspectorOpen(false);
              setConversationDirectoryOpen(true);
            }}
            creatingConversation={creatingConversation}
            onRenameConversation={renameConversationThread}
            onDeleteConversation={deleteConversationThread}
            loading={sessionCatalogLoading}
            loadError={sessionCatalogError}
            onRetry={refreshSessionCatalog}
            onUpdateConversationNote={updateConversationNote}
            showInspectorToggle={!conversationDirectoryOpen && mode === 'chat' && Boolean(activeProject || activeThreadId)}
            inspectorOpen={inspectorOpen}
            onToggleInspector={() => setInspectorOpen((value) => !value)}
          >
            {!conversationDirectoryOpen && mode === 'chat' && (activeProject || allConversations) ? (
              <ProjectChatWorkspace
                hideThreadRail
                project={activeProject}
                threads={projectThreads}
                activeThreadId={activeThreadId}
                libraryItems={libraryItems}
                notes={notes}
                focusedMessageId={focusedMessageId}
                focusMessageRequestId={focusMessageRequestId}
                onSelectThread={selectThread}
                onRenameThread={renameConversationThread}
                onDeleteThread={deleteConversationThread}
                onNewThread={newThread}
                onUpdateMessages={updateThreadMessages}
                onLoadOlderMessages={loadOlderMessages}
                onLoadOlderSessions={loadOlderSessions}
                onRetryLoadSessions={retryLoadSessions}
                hasOlderSessions={Boolean(sessionNextCursor)}
                loadingOlderSessions={sessionPageLoading}
                sessionLoadError={sessionPageError}
                onMessageFocus={handleChatMessageFocus}
                onInspectMessage={(message) => { if (activeThreadId) void inspectChatMessage(activeThreadId, message); }}
                onBranchFromMessage={handleBranchFromChat}
                onContextObjectFocus={handleChatContextObjectFocus}
                onAttachRequest={openProjectFiles}
                onOpenAttachment={handleLibraryItem}
                onSendMessage={handleSendMessage}
                onCancelRun={activeThreadLive.clientTurnId ? handleCancelActiveRun : undefined}
                onStartLiveChat={handleStartLiveChat}
                modelCatalog={catalog}
                selectedModel={activeConversationModelSettings?.model ?? null}
                selectedReasoning={activeConversationModelSettings?.reasoning ?? 'auto'}
                onSelectModel={setActiveConversationModel}
                onSelectReasoning={setActiveConversationReasoning}
                onConnectProvider={() => { if (isDesktopApp) setProviderSettingsRequest((current) => current + 1); else handleSidebarNavigate('preferences'); }}
                onContextObjectIdsChange={handleContextObjectIdsChange}
                onContextFileContentIdsChange={handleContextFileContentIdsChange}
                currentApproval={activeThreadLive.approval}
                livePlan={activeThreadLive.runStatus === 'running' || activeThreadLive.runStatus === 'cancellation_requested'
                  ? extractPlanFromRunEvents(activeThreadLive.runDetail?.events ?? [], { active: true })
                  : undefined}
                runInProgress={activeThreadLive.runStatus === 'running' || activeThreadLive.runStatus === 'cancellation_requested'}
                runCancellationRequested={activeThreadLive.runStatus === 'cancellation_requested'}
                runConnection={activeThreadLive.connection}
                onReconnectRun={reconnectActiveTurn}
                onRuntimeSettings={isDesktopApp ? () => setDesktopSettingsRequest((value) => value + 1) : undefined}
                onApprovalDecision={handleApprovalDecision}
              />
            ) : null}

            {!conversationDirectoryOpen && mode === 'board' && activeProject ? (
              <Suspense fallback={<div className="board-canvas board-canvas--loading" role="status">Loading Board…</div>}>
                <BoardCanvas
                  key={activeProject.id}
                  boardKey={activeProject.id}
                  seedNodes={workspaceGraphProjectName || isDesktopApp ? [] : genericBoard?.nodes}
                  seedEdges={workspaceGraphProjectName || isDesktopApp ? [] : genericBoard?.edges}
                  workspaceProjectName={workspaceGraphProjectName}
                  workspaceSessionIds={workspaceSessionIds}
                  workspaceGraphRevision={workspaceGraphRevision}
                  showBranchLabels={!workspaceGraphProjectName && activeProject.id === 'stateful'}
                  focusNodeId={focusNodeId} focusRequestId={focusRequestId}
                  onNodeFocus={handleBoardNodeFocus}
                  onToast={pushToast}
                  onOpenBranch={handleOpenBranch}
                  onBranchChange={handleBoardBranchChange}
                  executionExpanded={params.get('execution') === '1'}
                  onAskWithContext={handleBoardAskWithContext}
                  onUseWorkspaceContext={(objectId) => { void handleStartLiveChat('', [objectId]); }}
                  onOpenExecutionSteps={handleBoardOpenExecutionSteps}
                  onOpenTurnInChat={handleBoardOpenTurnInChat}
                  onNotesChanged={syncWorkspaceNotesFromServer}
                  onOpenNoteInNotes={openBoardNoteInNotes}
                />
              </Suspense>
            ) : null}

            {!conversationDirectoryOpen && mode === 'split' && activeProject ? (
              <div className="split-workspace">
                <div className="split-workspace__chat">
                  <ProjectChatWorkspace
                    compact
                    hideThreadRail
                    project={activeProject}
                    threads={projectThreads}
                    activeThreadId={activeThreadId}
                    libraryItems={libraryItems}
                    notes={notes}
                    focusedMessageId={focusedMessageId}
                    focusMessageRequestId={focusMessageRequestId}
                    onSelectThread={selectThread}
                    onRenameThread={renameConversationThread}
                    onDeleteThread={deleteConversationThread}
                    onNewThread={newThread}
                    onUpdateMessages={updateThreadMessages}
                    onLoadOlderMessages={loadOlderMessages}
                    onLoadOlderSessions={loadOlderSessions}
                    onRetryLoadSessions={retryLoadSessions}
                    hasOlderSessions={Boolean(sessionNextCursor)}
                    loadingOlderSessions={sessionPageLoading}
                    sessionLoadError={sessionPageError}
                    onMessageFocus={handleChatMessageFocus}
                    onInspectMessage={(message) => { if (activeThreadId) void inspectChatMessage(activeThreadId, message); }}
                    onBranchFromMessage={handleBranchFromChat}
                    onContextObjectFocus={handleChatContextObjectFocus}
                    onAttachRequest={openProjectFiles}
                    onOpenAttachment={handleLibraryItem}
                    onSendMessage={handleSendMessage}
                    onCancelRun={activeThreadLive.clientTurnId ? handleCancelActiveRun : undefined}
                    onStartLiveChat={handleStartLiveChat}
                    modelCatalog={catalog}
                    selectedModel={activeConversationModelSettings?.model ?? null}
                    selectedReasoning={activeConversationModelSettings?.reasoning ?? 'auto'}
                    onSelectModel={setActiveConversationModel}
                    onSelectReasoning={setActiveConversationReasoning}
                    onConnectProvider={() => { if (isDesktopApp) setProviderSettingsRequest((current) => current + 1); else handleSidebarNavigate('preferences'); }}
                    onContextObjectIdsChange={handleContextObjectIdsChange}
                    onContextFileContentIdsChange={handleContextFileContentIdsChange}
                    currentApproval={activeThreadLive.approval}
                    livePlan={activeThreadLive.runStatus === 'running' || activeThreadLive.runStatus === 'cancellation_requested'
                      ? extractPlanFromRunEvents(activeThreadLive.runDetail?.events ?? [], { active: true })
                      : undefined}
                    runInProgress={activeThreadLive.runStatus === 'running' || activeThreadLive.runStatus === 'cancellation_requested'}
                    runCancellationRequested={activeThreadLive.runStatus === 'cancellation_requested'}
                    runConnection={activeThreadLive.connection}
                    onReconnectRun={reconnectActiveTurn}
                    onRuntimeSettings={isDesktopApp ? () => setDesktopSettingsRequest((value) => value + 1) : undefined}
                    onApprovalDecision={handleApprovalDecision}
                  />
                </div>
                <div className="split-workspace__board">
                  <Suspense fallback={<div className="board-canvas board-canvas--loading" role="status">Loading Board…</div>}>
                    <BoardCanvas key={`split-${activeProject.id}`} compact boardKey={activeProject.id} seedNodes={workspaceGraphProjectName || isDesktopApp ? [] : genericBoard?.nodes} seedEdges={workspaceGraphProjectName || isDesktopApp ? [] : genericBoard?.edges} workspaceProjectName={workspaceGraphProjectName} workspaceSessionIds={workspaceSessionIds} workspaceGraphRevision={workspaceGraphRevision} showBranchLabels={!workspaceGraphProjectName && activeProject.id === 'stateful'} focusNodeId={focusNodeId} focusRequestId={focusRequestId} onNodeFocus={handleBoardNodeFocus} onToast={pushToast} onOpenBranch={handleOpenBranch} onBranchChange={handleBoardBranchChange} executionExpanded={params.get('execution') === '1'} onAskWithContext={handleBoardAskWithContext} onUseWorkspaceContext={(objectId) => { void handleStartLiveChat('', [objectId]); }} onOpenExecutionSteps={handleBoardOpenExecutionSteps} onOpenTurnInChat={handleBoardOpenTurnInChat} onNotesChanged={syncWorkspaceNotesFromServer} onOpenNoteInNotes={openBoardNoteInNotes} />
                  </Suspense>
                </div>
              </div>
            ) : null}
          </ConversationView>
        ) : null}

        {surface === 'preferences' ? (
          <PreferencesView
            apiTokenConfigured={Boolean(getApiToken())}
            desktop={isDesktopApp}
            onOpenApiAccess={() => setApiAccessOpen(true)}
            onOpenAIProvider={() => setProviderSettingsRequest((current) => current + 1)}
            onOpenDesktopSettings={() => setDesktopSettingsRequest((current) => current + 1)}
          />
        ) : null}

        {activeProject && (surface === 'project-files' || surface === 'project-memory') ? (
          <ProjectNavigation
            project={activeProject}
            showProjectHeading
            active={projectNavigationActive}
            onOverview={openProjectOverview}
            onFiles={openProjectFiles}
            onMemory={openProjectMemory}
            onNewConversation={newThread}
          />
        ) : null}

        {(surface === 'library' || (surface === 'file-viewer' && activeFilePreview?.fromLibrary)) ? (
          <LibraryView
            active={surface === 'library'}
            projects={projectCatalog}
            items={libraryItems}
            hasMoreLibrary={Boolean(libraryNextCursor)}
            loadingMoreLibrary={libraryPageLoading}
            libraryLoadError={libraryPageError}
            onLoadMoreLibrary={loadMoreWorkspaceLibrary}
            searchItems={librarySearch.items}
            searchHasMore={Boolean(librarySearch.nextCursor)}
            searchLoading={librarySearch.loading}
            searchError={librarySearch.error}
            onSearchLibrary={handleLibrarySearch}
            onLoadMoreSearch={() => void loadMoreLibrarySearch()}
            focusItemId={focusedLibraryItemId}
            connections={directoryConnections}
            directoryPickerSupported={supportsDirectoryPicker()}
            onOpenItem={(item) => void handleLibraryItem(item)}
            onImportFiles={(files) => void importFiles(files)}
            onToggleProjectLink={toggleProjectLink}
            onRemoveItem={(item) => void removeLibraryItem(item)}
            onChangePrivacy={(item, privacy) => void changeLibraryPrivacy(item, privacy)}
            onReconnectFile={(item, file) => void reconnectLibraryFile(item, file)}
            onConnectFolder={() => void connectFolder()}
            onOpenConnection={openConnection}
            onDisconnectConnection={(connection) => void disconnectConnection(connection)}
            onOpenStudy={() => handleSidebarNavigate('study')}
            onStudyResearchClaim={(objectId, title, projectName) => void startStudyFromResearchClaim(objectId, title, projectName)}
            onOpenProjectObject={openResearchProjectObject}
          />
        ) : null}
        {surface === 'folder-viewer' && activeConnection ? (
          <ConnectedFolderView
            connection={activeConnection}
            onBackToLibrary={() => handleSidebarNavigate('library')}
            onDisconnect={(connection) => void disconnectConnection(connection)}
            onOpenFile={handleConnectedFile}
          />
        ) : null}
        {surface === 'file-viewer' && activeFilePreview ? (
          <FilePreviewView
            preview={activeFilePreview}
            onOpenExternal={nativePreviewFileName && !canOpenConnectedFileInWindows(nativePreviewFileName) ? undefined : () => void openPreviewExternally(activeFilePreview)}
            externalLabel={nativePreviewFileName ? 'Open in Windows' : 'Open in browser'}
            onBackToLibrary={activeFilePreview.fromLibrary ? () => handleSidebarNavigate('library') : undefined}
            onImportCopy={activeFilePreview.sourceFile ? (file, sourcePath) => void importFiles([file], undefined, sourcePath) : undefined}
          />
        ) : null}
        {surface === 'notes' ? <NotesView projects={projectCatalog} notes={notes} projectId={notesProjectScopeId} focusNoteId={focusedWorkspaceNoteId} onNotesChange={handleWorkspaceNotesChange} onOpenProject={openProject} onDeleteNote={handleDeleteWorkspaceNote} onReloadNote={(id) => void reloadWorkspaceNote(id)} noteConflicts={noteConflicts} onShowAllNotes={() => handleSidebarNavigate('notes')} hasMoreNotes={Boolean(notesNextCursor)} loadingMoreNotes={notesPageLoading} notesLoadError={notesPageError} onLoadMoreNotes={loadMoreWorkspaceNotes} /> : null}
        {surface === 'study' ? <StudyView libraryItems={libraryItems} notes={notes} sessions={studySessions} cards={studyCards} dueCards={dueStudyCards} hasMoreDueCards={Boolean(dueStudyCardsNextCursor)} loadingDueCards={loadingDueStudyCards} loadingMoreDueCards={loadingOlderDueStudyCards} dueCardsLoadError={dueStudyCardsLoadError} onLoadMoreDueCards={loadOlderDueStudyCards} onRefreshDueCards={refreshDueStudyCards} focusSessionId={focusedStudySessionId} hasMoreNotes={Boolean(notesNextCursor)} loadingMoreNotes={notesPageLoading} notesLoadError={notesPageError} onLoadMoreNotes={loadMoreWorkspaceNotes} hasMoreLibrary={Boolean(libraryNextCursor)} loadingMoreLibrary={libraryPageLoading} libraryLoadError={libraryPageError} onLoadMoreLibrary={loadMoreWorkspaceLibrary} hasMoreSessions={Boolean(studySessionsNextCursor)} loadingMoreSessions={loadingOlderStudySessions} sessionsLoadError={studySessionsLoadError} onLoadMoreSessions={loadOlderStudySessions} hasMoreCards={Boolean(studyCardsNextCursor)} loadingMoreCards={loadingOlderStudyCards} cardsLoadError={studyCardsLoadError} onLoadMoreCards={loadOlderStudyCards} onOpenItem={(item) => void handleLibraryItem(item)} onBrowseLibrary={() => handleSidebarNavigate('library')} onStartSession={(item) => void startStudySession(item)} onStartNoteSession={(note) => void startStudyFromNote(note)} onCompleteSession={(sessionId) => void completeStudySession(sessionId)} onCreateCard={createStudyCard} onUpdateCard={updateStudyCard} onReviewCard={reviewStudyCard} onDeleteCard={deleteStudyCard} onSaveReflection={(sessionId, reflection, revision) => saveStudyReflection(sessionId, reflection, revision)} onReloadStudyContent={reloadStudyContent} onOpenResearchFinding={openResearchProjectObject} /> : null}
        {surface === 'automations' ? <AutomationsView projects={projectCatalog} automations={automations} totalCount={automationSummary.total} enabledCount={automationSummary.enabled} hasMore={Boolean(automationCursor)} loadingPage={automationPageLoading} pageError={automationPageError} includeArchived={includeArchivedAutomations} onToggleArchived={toggleArchivedAutomations} onLoadMore={() => void loadAutomationPage(automationCursor)} onCreate={createAutomation} onUpdate={updateAutomation} onDuplicate={duplicateAutomation} onSetArchived={setAutomationArchived} onToggle={setAutomationEnabled} onRunNow={runAutomation} onCancelRun={cancelAutomationRun} onRetryRun={retryAutomationRun} onApprovalResolved={refreshAutomationAfterApproval} /> : null}
        {surface === 'projects' ? <ProjectsView projects={projectCatalog} createRequest={projectCreateRequest} onOpenProject={openProject} onCreateProject={createProject} onSetArchived={setWorkspaceProjectArchived} /> : null}

        {surface === 'project-overview' && activeProject ? (
          <ProjectHome
            projects={projectCatalog}
            projectId={activeProject.id}
            threads={projectThreads}
            chatCount={projectThreads.length}
            fileCount={projectFileCount}
            noteCount={projectNoteCount}
            onOpenChats={openProjectChats}
            onOpenThread={(threadId) => openHomeConversation(activeProject.id, threadId)}
            onNewThread={newThread}
            onOpenBoard={() => handleModeChange('board')}
            onOpenFiles={openProjectFiles}
            onOpenNotes={() => openProjectNotes(activeProject.id)}
            navigation={<ProjectNavigation
              project={activeProject}
              active={projectNavigationActive}
              onOverview={openProjectOverview}
              onFiles={openProjectFiles}
              onMemory={openProjectMemory}
              onNewConversation={newThread}
            />}
          />
        ) : null}

        {surface === 'project-files' && activeProject ? (
          <ProjectFilesView
            project={activeProject}
            libraryItems={libraryItems}
            hasMoreLibrary={Boolean(libraryNextCursor)}
            loadingMoreLibrary={libraryPageLoading}
            libraryLoadError={libraryPageError}
            onLoadMoreLibrary={loadMoreWorkspaceLibrary}
            searchItems={projectFilesSearch.items}
            searchHasMore={Boolean(projectFilesSearch.nextCursor)}
            searchLoading={projectFilesSearch.loading}
            searchError={projectFilesSearch.error}
            onSearchLibrary={handleProjectFilesSearch}
            onLoadMoreSearch={() => void loadMoreProjectFilesSearch()}
            linkCandidates={projectLibraryCandidates.items}
            linkCandidatesHasMore={Boolean(projectLibraryCandidates.nextCursor)}
            linkCandidatesLoading={projectLibraryCandidates.loading}
            linkCandidatesError={projectLibraryCandidates.error}
            onSearchLinkCandidates={searchProjectLibraryCandidates}
            onLoadMoreLinkCandidates={() => void loadMoreProjectLibraryCandidates()}
            onBack={openProjectOverview}
            onOpenItem={(item) => void handleLibraryItem(item)}
            onImportFiles={(files, projectId) => void importFiles(files, projectId)}
            onToggleProjectLink={toggleProjectLink}
          />
        ) : null}

        {surface === 'project-memory' && activeProject ? (
          <ProjectMemoryManager projectName={activeProject.name} />
        ) : null}

        {surface === 'search-results' ? (
          <WorkspaceSearchView
            query={workspaceSearch.query}
            results={workspaceSearch.results}
            loading={workspaceSearch.loading}
            error={workspaceSearch.error}
            hasMore={Boolean(workspaceSearch.nextCursor)}
            loadingMore={workspaceSearch.loadingMore}
            onLoadMore={() => void loadMoreWorkspaceSearch()}
            onRetry={() => retryWorkspaceSearch()}
            onOpenProject={handleOpenWorkspaceSearchResult}
            onOpenNote={handleOpenWorkspaceSearchNote}
            onOpenLibraryItem={handleOpenWorkspaceSearchLibraryItem}
            onOpenStudySession={handleOpenWorkspaceSearchStudySession}
            onStudyResearchClaim={(objectId, title, projectName) => void startStudyFromResearchClaim(objectId, title, projectName)}
            onOpenFile={handleOpenConnectedSearchResult}
          />
        ) : null}
        </Suspense>
      </main>

      {inspectorOpen && projectWorkspaceActive ? (
        <Suspense fallback={<aside className="inspector-panel inspector-panel--loading" role="status">Loading Inspector…</aside>}>
          <InspectorPanel
            selectedNode={selectedNode}
            projectName={activeProject?.name}
            runDetail={activeThreadLive.runDetail}
            focusRunId={inspectorFocusRunId}
            focusContextRunId={inspectorFocusContextRunId}
            routingData={activeThreadLive.routingData}
            researchData={activeThreadLive.researchData}
            memories={memories}
            profileMemories={profileMemories}
            memoryNextCursor={memoryNextCursor}
            memoryPageLoading={memoryPageLoading}
            memoryPageError={memoryPageError}
            onLoadMoreMemories={loadMoreMemories}
            profileMemoryNextCursor={profileMemoryNextCursor}
            profileMemoryLoading={profileMemoryLoading}
            profileMemoryError={profileMemoryError}
            onLoadProfileMemories={() => loadProfileMemoryPage()}
            onLoadMoreProfileMemories={() => loadProfileMemoryPage(profileMemoryNextCursor, true)}
            onSetMemoryActive={setMemoryActive}
            onEditProjectMemory={editProjectMemory}
            onOpenSourceChat={(sessionId) => { void openMemorySourceChat(sessionId); }}
            onOpenSourceRun={(runId) => { void openMemorySourceRun(runId); }}
            onClose={() => setInspectorOpen(false)}
            onContextSelect={openBoardNode}
          />
        </Suspense>
      ) : null}
      {auraOpen ? (
        <AuraCommandPalette
          projectName={activeProject?.name ?? null}
            onClose={() => setAuraOpen(false)}
            onOpenResult={handleOpenQuickAskResult}
            onOpenFile={handleOpenConnectedSearchResult}
          />
      ) : null}
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
      <DesktopRuntimeControl
        runEvents={desktopRunEvents}
        automationRuns={desktopAutomationRuns}
        initialPhase={initialRuntimePhase}
        settingsRequest={desktopSettingsRequest}
        providerSettingsRequest={providerSettingsRequest}
        onModelsChanged={setCatalog}
        onRuntimePhaseChange={setRuntimePhase}
        onBackupRestored={() => {
          for (const key of Object.values(STORAGE)) window.localStorage.removeItem(key);
          window.location.reload();
        }}
        onDroppedFiles={(files) => importFiles(files).then(() => undefined)}
        onDropError={(message) => pushToast('Could not import dropped files', message)}
      />
      {appLockOpen ? <AppLockOverlay
        initialStep={hasAppPin() ? 'locked' : 'setup'}
        onUnlock={() => setAppLockOpen(false)}
        onClose={() => setAppLockOpen(false)}
      /> : null}
    </div>
  );
}
