import {
  Background,
  BackgroundVariant,
  MarkerType,
  MiniMap,
  ReactFlow,
  SelectionMode,
  addEdge,
  useEdgesState,
  useNodesState,
  type ReactFlowInstance,
} from '@xyflow/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { initialEdges, initialNodes } from '../../data/mockData';
import { useBoardHistory } from '../../hooks/useBoardHistory';
import type { AuraFlowEdge, AuraFlowNode, LayerKey, NodeDensity, RoutingPrivacy, WorkspaceContextPreview, WorkspaceExecutionTrace } from '../../types';
import { AuraNodeCard } from './AuraNodeCard';
import { BoardToolbar } from './BoardToolbar';
import { BoardObjectInspector } from './BoardObjectInspector';
import { ContextLensBar } from './ContextLensBar';
import { buildMergedContinuation } from './contextActions';
import { SmartEdge } from './SmartEdge';
import { ApiError, api } from '../../services/api';
import { projectExecutionGraph } from './executionProjection';
import { layoutBoardNodes } from './autoLayout';
import { findBoardNodeByTargetId, mapWorkspaceGraphToBoard, pairSeedBoardGraph } from './turnCards';
import type { BoardSnapshot } from '../../hooks/useBoardHistory';

const nodeTypes = { aura: AuraNodeCard };
const edgeTypes = { smart: SmartEdge };
const EMPTY_SESSION_IDS: string[] = [];

function defaultNodeDimensions(node: AuraFlowNode) {
  if (node.data.kind === 'turn') {
    return { width: 396, height: node.data.userExpanded ? 290 : 210 };
  }
  return { width: 296, height: 132 };
}

function nodeCenter(node: AuraFlowNode) {
  const defaults = defaultNodeDimensions(node);
  const width = node.measured?.width ?? defaults.width;
  const height = node.measured?.height ?? defaults.height;
  return { x: node.position.x + width / 2, y: node.position.y + height / 2 };
}

function smartHandles(source: AuraFlowNode | undefined, target: AuraFlowNode | undefined) {
  if (!source || !target) return { sourceHandle: 'source-right', targetHandle: 'target-left' };
  const srcDefaults = defaultNodeDimensions(source);
  const tgtDefaults = defaultNodeDimensions(target);
  const srcWidth = source.measured?.width ?? srcDefaults.width;
  const tgtWidth = target.measured?.width ?? tgtDefaults.width;
  const forwardGap = target.position.x - (source.position.x + srcWidth);
  const reverseGap = source.position.x - (target.position.x + tgtWidth);

  if (forwardGap >= -48) return { sourceHandle: 'source-right', targetHandle: 'target-left' };
  if (reverseGap >= -48) return { sourceHandle: 'source-left', targetHandle: 'target-right' };

  const a = nodeCenter(source);
  const b = nodeCenter(target);
  return b.y >= a.y
    ? { sourceHandle: 'source-bottom', targetHandle: 'target-top' }
    : { sourceHandle: 'source-top', targetHandle: 'target-bottom' };
}

function mapWorkspaceGraph(graph: Awaited<ReturnType<typeof api.fetchWorkspaceGraph>>) {
  return mapWorkspaceGraphToBoard(graph);
}

function layoutSnapshotFor(nodes: AuraFlowNode[], viewport: { x: number; y: number; zoom: number } | null) {
  return JSON.stringify({
    positions: Object.fromEntries(nodes.map((node) => [node.id, node.position])),
    densities: Object.fromEntries(nodes.map((node) => [node.id, node.data.density])),
    viewport,
  });
}

interface BoardCanvasProps {
  compact?: boolean;
  boardKey?: string;
  seedNodes?: AuraFlowNode[];
  seedEdges?: AuraFlowEdge[];
  showBranchLabels?: boolean;
  focusNodeId?: string | null;
  focusRequestId?: number;
  onNodeFocus?: (messageId: string | null, node: AuraFlowNode) => void;
  onToast?: (title: string, detail?: string) => void;
  executionExpanded?: boolean;
  workspaceProjectName?: string | null;
  workspaceSessionIds?: string[];
  workspaceGraphRevision?: number;
  onAskWithContext?: (prompt: string, objectIds: string[]) => void | Promise<void>;
  onUseWorkspaceContext?: (objectId: string) => void;
  onOpenBranch?: (sessionId: string) => void;
  onBranchChange?: (deletedSessionId?: string) => void;
  onOpenExecutionSteps?: (node: AuraFlowNode) => void;
  onOpenTurnInChat?: (node: AuraFlowNode) => void;
  onNotesChanged?: () => void;
  onOpenNoteInNotes?: (noteId: string) => void;
}

const densityOrder: NodeDensity[] = ['collapsed', 'compact', 'full'];

function isUserWorkspaceObject(node: AuraFlowNode) {
  return node.data.workspaceCreatedBy === 'user'
    && ['manual_note', 'context_bridge', 'context_set', 'conversation_branch'].includes(node.data.workspaceObjectType ?? '');
}

function workspaceObjectWrite(node: AuraFlowNode) {
  const bridge = node.data.workspaceObjectType === 'context_bridge';
  const metadata = {
    ...(node.data.workspaceMetadata ?? {}),
    ...(bridge ? {
      bridge_options: node.data.bridgeOptions ?? { conclusions: true, observations: true, failed: false, artifacts: false, constraints: false, decisions: false },
      bridge_sections: node.data.bridgeSections ?? { conclusions: '', observations: '', failed: '', artifacts: '', constraints: '', decisions: '' },
    } : {}),
  };
  return {
    title: node.data.title,
    content: bridge ? (node.data.bridgeNote ?? node.data.body) : node.data.body,
    metadata_json: metadata,
  };
}

export function BoardCanvas({ compact = false, boardKey = 'stateful', seedNodes, seedEdges, showBranchLabels = true, focusNodeId, focusRequestId = 0, onNodeFocus, onToast, executionExpanded, workspaceProjectName = null, workspaceSessionIds = EMPTY_SESSION_IDS, workspaceGraphRevision = 0, onAskWithContext, onUseWorkspaceContext, onOpenBranch, onBranchChange, onOpenExecutionSteps, onOpenTurnInChat, onNotesChanged, onOpenNoteInNotes }: BoardCanvasProps) {
  const [nodes, setNodes, onNodesChange] = useNodesState<AuraFlowNode>(seedNodes ?? initialNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<AuraFlowEdge>(seedEdges ?? initialEdges);
  const [executionNodes, setExecutionNodes] = useState<AuraFlowNode[]>([]);
  const [executionEdges, setExecutionEdges] = useState<AuraFlowEdge[]>([]);
  const [executionHistoryTruncated, setExecutionHistoryTruncated] = useState(false);
  const [executionTraces, setExecutionTraces] = useState<WorkspaceExecutionTrace[]>([]);
  const executionTracesRef = useRef(executionTraces);
  const [executionNextCursor, setExecutionNextCursor] = useState<string | null>(null);
  const hasLoadedOlderExecutionPage = useRef(false);
  const [loadingOlderExecution, setLoadingOlderExecution] = useState(false);
  const [graphObjectCursor, setGraphObjectCursor] = useState<string | null>(null);
  const [graphEdgeCursor, setGraphEdgeCursor] = useState<string | null>(null);
  const [loadingOlderGraph, setLoadingOlderGraph] = useState(false);
  const [activeTool, setActiveTool] = useState<'select' | 'note' | 'link'>('select');
  const [dismissedInspectorNodeId, setDismissedInspectorNodeId] = useState<string | null>(null);
  const [layers, setLayers] = useState<Record<LayerKey, boolean>>({
    conversation: true,
    knowledge: true,
    execution: executionExpanded ?? false,
  });
  const [linkSource, setLinkSource] = useState<string | null>(null);
  const [viewport, setViewport] = useState<{ x: number; y: number; zoom: number } | null>(null);
  const [flowReady, setFlowReady] = useState(false);
  const [canvasSizeReady, setCanvasSizeReady] = useState(false);
  const [contextPreview, setContextPreview] = useState<WorkspaceContextPreview | null>(null);
  const [contextPreviewLoading, setContextPreviewLoading] = useState(false);
  const [contextPreviewError, setContextPreviewError] = useState<string | null>(null);
  const instanceRef = useRef<ReactFlowInstance<AuraFlowNode, AuraFlowEdge> | null>(null);
  const pendingInitialFit = useRef<ReactFlowInstance<AuraFlowNode, AuraFlowEdge> | null>(null);
  const focusNodeIdRef = useRef(focusNodeId);
  const appliedFocusKey = useRef<string | null>(null);
  const compactInitialFitKey = useRef<string | null>(null);
  const initialFitTimer = useRef<number | null>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const idRef = useRef(100);
  const branchWrites = useRef(new Set<string>());
  const nodesRef = useRef(nodes);
  const edgesRef = useRef(edges);
  const workspaceReady = useRef(false);
  const workspaceSessionAttachments = useRef(new Map<string, Promise<void>>());
  const workspaceGraphRevisionRef = useRef(workspaceGraphRevision);
  const lastRefreshedGraphRevision = useRef(workspaceGraphRevision);
  const workspaceSessionKeyRef = useRef('');
  const [workspaceLoadVersion, setWorkspaceLoadVersion] = useState(0);
  const [layoutSaveState, setLayoutSaveState] = useState<'unsaved' | 'conflict' | null>(null);
  const layoutRevision = useRef(0);
  const layoutSnapshot = useRef('');
  const layoutTimer = useRef<number | null>(null);
  const layoutConflict = useRef(false);
  const layoutSync = useRef<Promise<void>>(Promise.resolve());
  const layoutWritesPending = useRef(0);
  const viewportRef = useRef(viewport);
  const workspaceObjectWriteSync = useRef<Map<string, Promise<void>>>(new Map());
  const workspaceObjectRevisions = useRef<Map<string, number>>(new Map());
  const noteSaveTimers = useRef<Map<string, number>>(new Map());
  const bridgeSectionSaveTimers = useRef<Map<string, number>>(new Map());
  const privacySaveVersions = useRef<Map<string, number>>(new Map());
  const historySync = useRef<Promise<void>>(Promise.resolve());
  const resetHistoryRef = useRef<() => void>(() => {});
  nodesRef.current = nodes;
  edgesRef.current = edges;
  viewportRef.current = viewport;
  focusNodeIdRef.current = focusNodeId;
  executionTracesRef.current = executionTraces;
  workspaceGraphRevisionRef.current = workspaceGraphRevision;

  const workspaceSessionKey = useMemo(() => [...new Set(workspaceSessionIds)].sort().join('\u0000'), [workspaceSessionIds]);
  workspaceSessionKeyRef.current = workspaceSessionKey;

  const toast = useCallback((title: string, detail?: string) => onToast?.(title, detail), [onToast]);

  const saveWorkspaceLayout = useCallback((layout: Record<string, any>, snapshot: string) => {
    if (!workspaceProjectName) return Promise.resolve();
    layoutWritesPending.current += 1;
    const save = layoutSync.current.catch(() => undefined).then(async () => {
      try {
        const result = await api.putWorkspaceLayout(workspaceProjectName, layout, layoutRevision.current);
        layoutRevision.current = result.revision;
        layoutSnapshot.current = snapshot;
        if (!layoutConflict.current) setLayoutSaveState(null);
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          layoutConflict.current = true;
          setLayoutSaveState('conflict');
        } else {
          setLayoutSaveState('unsaved');
        }
        throw error;
      } finally {
        layoutWritesPending.current -= 1;
      }
    });
    layoutSync.current = save;
    return save;
  }, [workspaceProjectName]);

  const retryWorkspaceLayoutSave = useCallback(() => {
    if (!workspaceProjectName || layoutConflict.current) return;
    const persistentNodes = nodesRef.current.filter((node) => !node.id.startsWith('branch-') && !node.id.startsWith('note-') && !node.id.startsWith('merge-') && !node.id.startsWith('lens-answer-') && !node.id.startsWith('bridge-'));
    const layout = {
      positions: Object.fromEntries(persistentNodes.map((node) => [node.id, node.position])),
      densities: Object.fromEntries(persistentNodes.map((node) => [node.id, node.data.density])),
      viewport: viewportRef.current,
    };
    void saveWorkspaceLayout(layout, JSON.stringify(layout)).then(
      () => toast('Board layout saved', 'Your latest Board positions and view are saved.'),
      (error) => error instanceof ApiError && error.status === 409
        ? toast('Board layout changed elsewhere', 'Reload the project Board before saving more layout changes.')
        : toast('Board layout retry failed', 'Your current layout remains visible here. Check the connection and retry again.'),
    );
  }, [saveWorkspaceLayout, toast, workspaceProjectName]);

  const queueWorkspaceObjectWrite = useCallback((id: string, snapshot?: AuraFlowNode) => {
    if (!workspaceProjectName) return Promise.resolve();
    const previous = workspaceObjectWriteSync.current.get(id) ?? Promise.resolve();
    const save = previous.catch(() => undefined).then(async () => {
      const node = snapshot ?? nodesRef.current.find((item) => item.id === id);
      if (!node) return;
      const expectedRevision = workspaceObjectRevisions.current.get(id) ?? node.data.workspaceRevision;
      if (typeof expectedRevision !== 'number') throw new Error('Workspace object revision is unavailable. Reload the Board before saving.');
      const saved = await api.updateWorkspaceObject(workspaceProjectName, id, {
        ...workspaceObjectWrite(node),
        expected_revision: expectedRevision,
      });
      workspaceObjectRevisions.current.set(id, saved.revision);
      nodesRef.current = nodesRef.current.map((item) => item.id === id
        ? { ...item, data: { ...item.data, workspaceRevision: saved.revision, workspaceSaveFailed: false } }
        : item);
      setNodes((current) => current.map((item) => item.id === id
        ? { ...item, data: { ...item.data, workspaceRevision: saved.revision, workspaceSaveFailed: false } }
        : item));
      if (node.data.workspaceObjectType === 'manual_note') onNotesChanged?.();
    });
    workspaceObjectWriteSync.current.set(id, save);
    void save.then(
      () => { if (workspaceObjectWriteSync.current.get(id) === save) workspaceObjectWriteSync.current.delete(id); },
      () => { if (workspaceObjectWriteSync.current.get(id) === save) workspaceObjectWriteSync.current.delete(id); },
    );
    return save;
  }, [onNotesChanged, setNodes, workspaceProjectName]);

  const setWorkspaceObjectSaveFailed = useCallback((id: string, failed: boolean) => {
    nodesRef.current = nodesRef.current.map((item) => item.id === id
      ? { ...item, data: { ...item.data, workspaceSaveFailed: failed } }
      : item);
    setNodes((current) => current.map((item) => item.id === id
      ? { ...item, data: { ...item.data, workspaceSaveFailed: failed } }
      : item));
  }, [setNodes]);

  const retryWorkspaceObjectSave = useCallback((id: string) => {
    void queueWorkspaceObjectWrite(id).then(
      () => toast('Workspace object saved', 'Your latest Board changes are saved.'),
      (error) => {
        if (error instanceof ApiError && error.status === 409) {
          setWorkspaceObjectSaveFailed(id, false);
          toast('Workspace object changed elsewhere', 'Copy your visible draft, then reload the Board before editing again.');
          return;
        }
        setWorkspaceObjectSaveFailed(id, true);
        toast('Save retry failed', 'Your text is still visible in this Board. Check the connection and retry again.');
      },
    );
  }, [queueWorkspaceObjectWrite, setWorkspaceObjectSaveFailed, toast]);

  const attachWorkspaceSessions = useCallback((projectName: string, sessionIds: string[]) => {
    let scheduledNewAttachment = false;
    const attachments = sessionIds.map((sessionId) => {
      const key = `${projectName}\u0000${sessionId}`;
      const existing = workspaceSessionAttachments.current.get(key);
      if (existing) return existing;
      scheduledNewAttachment = true;
      const attachment = api.attachWorkspaceSession(projectName, sessionId).then(() => undefined).catch((error) => {
        workspaceSessionAttachments.current.delete(key);
        if (error instanceof ApiError && error.status === 404) return;
        throw error;
      });
      workspaceSessionAttachments.current.set(key, attachment);
      return attachment;
    });
    return Promise.all(attachments).then(() => scheduledNewAttachment);
  }, []);

  const fitInitialViewWhenReady = useCallback(() => {
    const bounds = canvasRef.current?.getBoundingClientRect();
    const hasSize = Boolean(bounds && bounds.width > 0 && bounds.height > 0);
    setCanvasSizeReady(hasSize);
    if (!hasSize) return;
    const instance = pendingInitialFit.current;
    if (!instance) return;
    if (!compact && workspaceProjectName && viewportRef.current) {
      pendingInitialFit.current = null;
      return;
    }
    pendingInitialFit.current = null;
    void instance.fitView({ padding: compact ? 0.2 : 0.12, duration: 300 });
  }, [compact, workspaceProjectName]);

  useEffect(() => {
    const element = canvasRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fitInitialViewWhenReady);
    observer.observe(element);
    fitInitialViewWhenReady();
    return () => observer.disconnect();
  }, [fitInitialViewWhenReady]);

  const hasBoardNodes = nodes.length > 0;
  useEffect(() => {
    if (!compact || !flowReady || !canvasSizeReady || !hasBoardNodes) return;
    const fitKey = `${boardKey}:${workspaceLoadVersion}`;
    if (compactInitialFitKey.current === fitKey) return;
    compactInitialFitKey.current = fitKey;
    const frame = window.requestAnimationFrame(() => {
      void instanceRef.current?.fitView({ padding: 0.2, duration: 0 });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [boardKey, canvasSizeReady, compact, flowReady, hasBoardNodes, workspaceLoadVersion]);

  const refreshRecentWorkspacePage = useCallback(async (fitView = true) => {
    if (!workspaceProjectName) return;
    const graph = await api.fetchWorkspaceGraphPage(workspaceProjectName);
    if (graph.layout.revision !== layoutRevision.current && layoutWritesPending.current === 0) {
      layoutConflict.current = true;
      setLayoutSaveState('conflict');
      toast('Board layout changed elsewhere', 'Reload the project Board before saving more layout changes.');
    }
    const projected = mapWorkspaceGraph(graph);
    const savedPositions = graph.layout.layout?.positions ?? {};
    const maxLoadedY = Math.max(0, ...nodesRef.current.map((node) => node.position.y + 210));
    const nodesById = new Map(nodesRef.current.map((node) => [node.id, node]));
    const replacedNodeIds = new Set<string>();
    projected.nodes.forEach((node, index) => {
      const existing = nodesById.get(node.id);
      if (existing) {
        if (existing.data.kind === 'turn' && node.data.kind === 'turn') {
          nodesById.set(node.id, {
            ...node,
            position: existing.position,
            selected: existing.selected,
            data: {
              ...node.data,
              density: existing.data.density,
              userExpanded: existing.data.userExpanded,
            },
          });
        }
        return;
      }
      const unpairedUser = node.data.userObjectId && node.data.userObjectId !== node.id
        ? nodesById.get(node.data.userObjectId)
        : undefined;
      if (unpairedUser) {
        replacedNodeIds.add(unpairedUser.id);
        nodesById.delete(unpairedUser.id);
        nodesById.set(node.id, {
          ...node,
          position: unpairedUser.position,
          selected: unpairedUser.selected,
          data: {
            ...node.data,
            density: unpairedUser.data.density,
            userExpanded: unpairedUser.data.userExpanded,
          },
        });
        return;
      }
      nodesById.set(node.id, savedPositions[node.id] ? { ...node, selected: false } : {
        ...node,
        selected: false,
        position: { x: 120 + (index % 3) * 450, y: maxLoadedY + 100 + Math.floor(index / 3) * 260 },
      });
    });
    const mergedNodes = [...nodesById.values()];
    nodesRef.current = mergedNodes;
    setNodes(mergedNodes);
    const edgesById = new Map(
      edgesRef.current
        .filter((edge) => !replacedNodeIds.has(edge.source) && !replacedNodeIds.has(edge.target))
        .map((edge) => [edge.id, edge]),
    );
    for (const edge of projected.edges) if (!edgesById.has(edge.id)) edgesById.set(edge.id, edge);
    const mergedEdges = [...edgesById.values()];
    edgesRef.current = mergedEdges;
    setEdges(mergedEdges);
    const tracesByRun = new Map(executionTracesRef.current.map((trace) => [trace.run_id, trace]));
    for (const trace of projected.executionTraces) {
      const existing = tracesByRun.get(trace.run_id);
      const eventsById = new Map((existing?.events ?? []).map((event) => [event.id, event]));
      for (const event of trace.events) eventsById.set(event.id, event);
      tracesByRun.set(trace.run_id, { ...existing, ...trace, events: [...eventsById.values()] });
    }
    const mergedTraces = [...tracesByRun.values()];
    executionTracesRef.current = mergedTraces;
    setExecutionTraces(mergedTraces);
    const execution = projectExecutionGraph(mergedTraces, mergedNodes);
    setExecutionNodes(execution.nodes);
    setExecutionEdges(execution.edges);
    setExecutionHistoryTruncated((current) => current || projected.executionHistoryTruncated);
    if (!hasLoadedOlderExecutionPage.current) {
      setExecutionNextCursor((current) => current ?? projected.executionNextCursor);
    }
    if (fitView) requestAnimationFrame(() => instanceRef.current?.fitView({ padding: compact ? 0.2 : 0.12, duration: 350 }));
  }, [compact, setEdges, setNodes, toast, workspaceProjectName]);

  useEffect(() => {
    if (!workspaceProjectName || !workspaceReady.current || lastRefreshedGraphRevision.current === workspaceGraphRevision) return;
    lastRefreshedGraphRevision.current = workspaceGraphRevision;
    void refreshRecentWorkspacePage(false).catch(() => {
      toast('Could not refresh saved Board', 'The latest chat turn could not be added to the project graph.');
    });
  }, [refreshRecentWorkspacePage, toast, workspaceGraphRevision, workspaceLoadVersion, workspaceProjectName]);

  const persistHistoryChange = useCallback((current: BoardSnapshot, target: BoardSnapshot) => {
    if (!workspaceProjectName || !workspaceReady.current) return;
    historySync.current = historySync.current.then(async () => {
      for (const timer of noteSaveTimers.current.values()) window.clearTimeout(timer);
      for (const timer of bridgeSectionSaveTimers.current.values()) window.clearTimeout(timer);
      noteSaveTimers.current.clear();
      bridgeSectionSaveTimers.current.clear();

      const currentObjects = new Map(current.nodes.filter(isUserWorkspaceObject).map((node) => [node.id, node]));
      const targetObjects = new Map(target.nodes.filter(isUserWorkspaceObject).map((node) => [node.id, node]));
      const deletedObjectIds = new Set([...currentObjects.keys()].filter((id) => !targetObjects.has(id)));
      const currentKeys = new Set(current.edges.map((edge) => edge.id));
      const targetKeys = new Set(target.edges.map((edge) => edge.id));

      const removedUserEdges = current.edges.filter((edge) =>
        edge.data?.workspaceCreatedBy === 'user'
        && !targetKeys.has(edge.id)
        && !deletedObjectIds.has(edge.source)
        && !deletedObjectIds.has(edge.target),
      );
      if (removedUserEdges.length > 0) {
        await api.deleteWorkspaceEdges(workspaceProjectName, removedUserEdges.map((edge) => edge.id));
      }
      for (const id of deletedObjectIds) {
        const node = currentObjects.get(id);
        const revision = workspaceObjectRevisions.current.get(id) ?? node?.data.workspaceRevision;
        if (typeof revision !== 'number') throw new Error('Workspace object revision is unavailable. Reload the Board before deleting it.');
        await api.deleteWorkspaceObject(workspaceProjectName, id, revision);
        workspaceObjectRevisions.current.delete(id);
      }

      for (const [id, node] of targetObjects) {
        const before = currentObjects.get(id);
        if (!before) {
          if (node.data.workspaceObjectType === 'manual_note') {
            try {
              const saved = await api.createWorkspaceNote({
                id,
                title: node.data.title,
                body: node.data.body,
                tags: Array.isArray(node.data.workspaceMetadata?.tags)
                  ? node.data.workspaceMetadata.tags.filter((tag): tag is string => typeof tag === 'string')
                  : [],
                pinned: node.data.workspaceMetadata?.pinned === true,
                privacy_policy: typeof node.data.workspaceMetadata?.privacy_policy === 'string'
                  ? (node.data.workspaceMetadata.privacy_policy as RoutingPrivacy)
                  : undefined,
                project_names: [workspaceProjectName],
              });
              workspaceObjectRevisions.current.set(id, saved.revision);
              onNotesChanged?.();
            } catch (error) {
              if (error instanceof ApiError && error.status === 409) {
                const existing = await api.fetchWorkspaceNote(id);
                const nextProjects = [...new Set([...existing.project_names, workspaceProjectName])];
                const relinked = await api.updateWorkspaceNote(id, {
                  title: node.data.title,
                  body: node.data.body,
                  tags: existing.tags,
                  pinned: existing.pinned,
                  privacy_policy: existing.privacy_policy ?? undefined,
                  project_names: nextProjects,
                  expected_revision: existing.revision,
                });
                workspaceObjectRevisions.current.set(id, relinked.revision);
                onNotesChanged?.();
              } else {
                throw error;
              }
            }
            continue;
          }
          const sourceIds = target.edges.filter((edge) => edge.target === id && edge.data?.edgeFamily === 'context').map((edge) => edge.source);
          const created = await api.createWorkspaceObject(workspaceProjectName, {
            id,
            object_type: node.data.workspaceObjectType as 'manual_note' | 'context_bridge' | 'context_set' | 'conversation_branch',
            ...workspaceObjectWrite(node),
            source_object_ids: sourceIds,
          });
          workspaceObjectRevisions.current.set(id, created.revision);
          continue;
        }
        if (['manual_note', 'context_bridge'].includes(node.data.workspaceObjectType ?? '')
          && JSON.stringify(workspaceObjectWrite(before)) !== JSON.stringify(workspaceObjectWrite(node))) {
          await queueWorkspaceObjectWrite(id, node);
        }
      }

      const newObjectIds = new Set([...targetObjects.keys()].filter((id) => !currentObjects.has(id)));
      const restoredEdges = target.edges.filter((edge) => {
        if (edge.data?.workspaceCreatedBy !== 'user' || currentKeys.has(edge.id)) return false;
        const targetNode = targetObjects.get(edge.target);
        const autoCreatedContextRelation = newObjectIds.has(edge.target)
          && edge.data.edgeFamily === 'context'
          && ['context_bridge', 'context_set', 'conversation_branch'].includes(targetNode?.data.workspaceObjectType ?? '');
        return !autoCreatedContextRelation;
      });
      if (restoredEdges.length > 0) {
        await api.restoreWorkspaceEdges(workspaceProjectName, restoredEdges.map((edge) => ({
          id: edge.id,
          source_object_id: edge.source,
          target_object_id: edge.target,
          relation_type: edge.data?.relationType ?? (edge.data?.edgeKind === 'context' ? 'bridges_to' : 'related_to'),
          edge_family: edge.data?.edgeFamily ?? (edge.data?.edgeKind === 'context' ? 'context' : 'semantic'),
          metadata_json: edge.data?.workspaceMetadata ?? {},
        })));
      }

      if (layoutTimer.current !== null) window.clearTimeout(layoutTimer.current);
      const targetLayout = {
        positions: Object.fromEntries(target.nodes.map((node) => [node.id, node.position])),
        densities: Object.fromEntries(target.nodes.map((node) => [node.id, node.data.density])),
        viewport: viewportRef.current,
      };
      await saveWorkspaceLayout(targetLayout, JSON.stringify(targetLayout));
    }).catch(async () => {
      resetHistoryRef.current();
      toast('Undo/redo could not be saved', 'The Board will reload the latest project graph before further edits.');
      try {
        const graph = await api.fetchWorkspaceGraph(workspaceProjectName);
        const projected = mapWorkspaceGraph(graph);
        setGraphObjectCursor(graph.objects_next_cursor ?? null);
        setGraphEdgeCursor(graph.edges_next_cursor ?? null);
        setExecutionHistoryTruncated(projected.executionHistoryTruncated);
        setExecutionTraces(projected.executionTraces);
        executionTracesRef.current = projected.executionTraces;
        setExecutionNextCursor(projected.executionNextCursor);
        hasLoadedOlderExecutionPage.current = false;
        layoutRevision.current = graph.layout.revision;
        nodesRef.current = projected.nodes;
        edgesRef.current = projected.edges;
        setNodes(projected.nodes);
        setEdges(projected.edges);
        setExecutionNodes(projected.executionNodes);
        setExecutionEdges(projected.executionEdges);
      } catch {
        toast('Board reload failed', 'Reopen the Board to reconcile it with the saved project graph.');
      }
    });
  }, [queueWorkspaceObjectWrite, saveWorkspaceLayout, setEdges, setNodes, toast, workspaceProjectName]);

  const { record: recordHistory, undo, redo, clear: clearHistory, canUndo, canRedo } = useBoardHistory({
    nodesRef,
    edgesRef,
    setNodes,
    setEdges,
    onHistoryChange: persistHistoryChange,
  });
  resetHistoryRef.current = clearHistory;

  useEffect(() => {
    if (workspaceProjectName) return;
    const paired = pairSeedBoardGraph(seedNodes ?? initialNodes, seedEdges ?? initialEdges);
    const nextNodes = paired.nodes.map((node) => ({ ...node, data: { ...node.data }, selected: false }));
    const nextEdges = paired.edges.map((edge) => ({ ...edge, data: edge.data ? { ...edge.data } : edge.data, selected: false }));
    setNodes(nextNodes);
    setEdges(nextEdges);
    nodesRef.current = nextNodes;
    edgesRef.current = nextEdges;
  }, [boardKey, seedEdges, seedNodes, setEdges, setNodes, workspaceProjectName]);

  useEffect(() => {
    workspaceReady.current = false;
    layoutConflict.current = false;
    setExecutionNodes([]);
    setExecutionEdges([]);
    setExecutionHistoryTruncated(false);
    setExecutionTraces([]);
    executionTracesRef.current = [];
    setExecutionNextCursor(null);
    hasLoadedOlderExecutionPage.current = false;
    setGraphObjectCursor(null);
    setGraphEdgeCursor(null);
    if (!workspaceProjectName) return;
    const revisionAtLoadStart = workspaceGraphRevisionRef.current;
    let cancelled = false;
    const sessionIds = workspaceSessionKeyRef.current ? workspaceSessionKeyRef.current.split('\u0000') : [];
    void attachWorkspaceSessions(workspaceProjectName, sessionIds).then(() => api.fetchWorkspaceGraphPage(workspaceProjectName)).then(async (graph) => {
      if (cancelled) return;
      let loadedGraph = graph;
      const requestedFocusId = focusNodeIdRef.current;
      let objects = [...graph.objects];
      let edges = [...graph.edges];
      let objectCursor = graph.objects_next_cursor ?? null;
      let edgeCursor = graph.edges_next_cursor ?? null;
      while (requestedFocusId && objectCursor && !objects.some((object) => object.id === requestedFocusId)) {
        const page = await api.fetchWorkspaceGraphPage(workspaceProjectName, { object: objectCursor, edge: edgeCursor });
        if (cancelled) return;
        objects = [...objects, ...page.objects];
        edges = [...edges, ...page.edges];
        objectCursor = page.objects_next_cursor ?? null;
        edgeCursor = page.edges_next_cursor ?? null;
        loadedGraph = { ...loadedGraph, layout: page.layout };
      }
      loadedGraph = { ...loadedGraph, objects, edges, objects_next_cursor: objectCursor, edges_next_cursor: edgeCursor };
      const mappedGraph = mapWorkspaceGraph(loadedGraph);
      let nextNodes = mappedGraph.nodes;
      const nextEdges = mappedGraph.edges;
      const nextExecutionNodes = mappedGraph.executionNodes;
      const nextExecutionEdges = mappedGraph.executionEdges;
      const nextExecutionHistoryTruncated = mappedGraph.executionHistoryTruncated;
      const nextExecutionTraces = mappedGraph.executionTraces;
      const nextExecutionNextCursor = mappedGraph.executionNextCursor;
      const savedViewport = loadedGraph.layout.layout?.viewport ?? null;
      let revision = loadedGraph.layout.revision;
      const persistedPositions = loadedGraph.layout.layout?.positions ?? {};
      const persistedDensities = loadedGraph.layout.layout?.densities ?? {};
      const hasPersistedPosition = (node: AuraFlowNode) => Boolean(
        persistedPositions[node.id] || (node.data.userObjectId && persistedPositions[node.data.userObjectId]),
      );
      const unpositionedCount = nextNodes.filter((node) => !hasPersistedPosition(node)).length;
      if (unpositionedCount > 0 && nextNodes.length > 0) {
        const laidOut = layoutBoardNodes(nextNodes, nextEdges);
        const laidOutById = new Map(laidOut.map((node) => [node.id, node.position]));
        if (unpositionedCount === nextNodes.length) {
          nextNodes = laidOut.map((node) => ({
            ...node,
            position: { x: node.position.x + 80, y: node.position.y + 80 },
          }));
        } else {
          const siblingSlots = new Map<string, number>();
          nextNodes = nextNodes.map((node) => {
            if (hasPersistedPosition(node)) return node;
            const incomingEdge = nextEdges.find((edge) => edge.target === node.id);
            const parent = incomingEdge ? nextNodes.find((candidate) => candidate.id === incomingEdge.source) : undefined;
            if (parent && hasPersistedPosition(parent)) {
              const slot = siblingSlots.get(parent.id) ?? 0;
              siblingSlots.set(parent.id, slot + 1);
              return { ...node, position: { x: parent.position.x + 560, y: parent.position.y + slot * 260 } };
            }
            const autoPos = laidOutById.get(node.id);
            return autoPos ? { ...node, position: { x: autoPos.x + 80, y: autoPos.y + 80 } } : node;
          });
        }
      }
      const missingLayout = nextNodes.some((node) => !hasPersistedPosition(node) || !persistedDensities[node.id]);
      if (missingLayout) {
        const initialLayout = {
          positions: Object.fromEntries(nextNodes.map((node) => [node.id, node.position])),
          densities: Object.fromEntries(nextNodes.map((node) => [node.id, node.data.density])),
          viewport: savedViewport,
        };
        layoutRevision.current = revision;
        try {
          await saveWorkspaceLayout(initialLayout, JSON.stringify(initialLayout));
          revision = layoutRevision.current;
        } catch (error) {
          if (error instanceof ApiError && error.status === 409) {
            layoutConflict.current = true;
            setLayoutSaveState('conflict');
          }
          toast('Some Board positions were not saved', 'The current layout remains visible here. Click Retry save to try again.');
        }
      }
      if (cancelled) return;
      layoutRevision.current = revision;
      viewportRef.current = savedViewport;
      setViewport(savedViewport);
      layoutSnapshot.current = layoutSnapshotFor(nextNodes, savedViewport);
      setNodes(nextNodes);
      setEdges(nextEdges);
      setExecutionNodes(nextExecutionNodes);
      setExecutionEdges(nextExecutionEdges);
      setExecutionHistoryTruncated(nextExecutionHistoryTruncated);
      setExecutionTraces(nextExecutionTraces);
      executionTracesRef.current = nextExecutionTraces;
      setExecutionNextCursor(nextExecutionNextCursor);
      hasLoadedOlderExecutionPage.current = false;
      setGraphObjectCursor(loadedGraph.objects_next_cursor ?? null);
      setGraphEdgeCursor(loadedGraph.edges_next_cursor ?? null);
      nodesRef.current = nextNodes;
      edgesRef.current = nextEdges;
      if (savedViewport) {
        requestAnimationFrame(() => instanceRef.current?.setViewport(savedViewport, { duration: 0 }));
      }
      workspaceReady.current = true;
      lastRefreshedGraphRevision.current = revisionAtLoadStart;
      setWorkspaceLoadVersion((current) => current + 1);
    }).catch(() => {
      if (!cancelled) toast('Could not load saved Board', 'The workspace graph could not be loaded from Kuractus.');
    });
    return () => { cancelled = true; };
  }, [attachWorkspaceSessions, saveWorkspaceLayout, workspaceProjectName, setEdges, setNodes, toast]);

  useEffect(() => {
    if (!workspaceProjectName || !workspaceSessionKey) return;
    const sessionIds = workspaceSessionKey.split('\u0000');
    void attachWorkspaceSessions(workspaceProjectName, sessionIds).then((scheduledNewAttachment) => {
      if (scheduledNewAttachment && workspaceReady.current) return refreshRecentWorkspacePage(false);
      return undefined;
    }).catch(() => {
      toast('Could not connect live chat to Board', 'The project graph could not attach this live session.');
    });
  }, [attachWorkspaceSessions, refreshRecentWorkspacePage, toast, workspaceProjectName, workspaceSessionKey]);

  const loadOlderGraphPage = useCallback(async () => {
    if (!workspaceProjectName || loadingOlderGraph || (!graphObjectCursor && !graphEdgeCursor)) return;
    setLoadingOlderGraph(true);
    try {
      const graph = await api.fetchWorkspaceGraphPage(workspaceProjectName, {
        object: graphObjectCursor,
        edge: graphEdgeCursor,
      });
      if (graph.layout.revision !== layoutRevision.current && layoutWritesPending.current === 0) {
        layoutConflict.current = true;
        setLayoutSaveState('conflict');
        toast('Board layout changed elsewhere', 'Reload the project Board before saving more layout changes.');
      }
      const projected = mapWorkspaceGraph(graph);
      const maxLoadedY = Math.max(0, ...nodesRef.current.map((node) => node.position.y + 190));
      const persistedPositions = graph.layout.layout?.positions ?? {};
      const pageNodes = projected.nodes.map((node, index) => persistedPositions[node.id] ? node : {
        ...node,
        position: {
          x: 120 + (index % 3) * 450,
          y: maxLoadedY + 100 + Math.floor(index / 3) * 260,
        },
      });
      setNodes((current) => {
        const byId = new Map(current.map((node) => [node.id, node]));
        for (const node of pageNodes) if (!byId.has(node.id)) byId.set(node.id, node);
        const next = [...byId.values()];
        nodesRef.current = next;
        return next;
      });
      setEdges((current) => {
        const byId = new Map(current.map((edge) => [edge.id, edge]));
        for (const edge of projected.edges) if (!byId.has(edge.id)) byId.set(edge.id, edge);
        const next = [...byId.values()];
        edgesRef.current = next;
        return next;
      });
      setGraphObjectCursor(graph.objects_next_cursor ?? null);
      setGraphEdgeCursor(graph.edges_next_cursor ?? null);
      requestAnimationFrame(() => instanceRef.current?.fitView({ padding: compact ? 0.2 : 0.12, duration: 350 }));
    } catch {
      toast('Older Board objects could not be loaded', 'Retry to continue browsing this project graph.');
    } finally {
      setLoadingOlderGraph(false);
    }
  }, [compact, graphEdgeCursor, graphObjectCursor, loadingOlderGraph, setEdges, setNodes, toast, workspaceProjectName]);

  useEffect(() => () => {
    if (initialFitTimer.current !== null) window.clearTimeout(initialFitTimer.current);
    if (layoutTimer.current !== null) window.clearTimeout(layoutTimer.current);
    noteSaveTimers.current.forEach((timer) => window.clearTimeout(timer));
    bridgeSectionSaveTimers.current.forEach((timer) => window.clearTimeout(timer));
  }, []);

  useEffect(() => {
    if (!workspaceProjectName || !workspaceReady.current || layoutConflict.current) return;
    const persistentNodes = nodes.filter((node) => !node.id.startsWith('branch-') && !node.id.startsWith('note-') && !node.id.startsWith('merge-') && !node.id.startsWith('lens-answer-') && !node.id.startsWith('bridge-'));
    const layout = {
      positions: Object.fromEntries(persistentNodes.map((node) => [node.id, node.position])),
      densities: Object.fromEntries(persistentNodes.map((node) => [node.id, node.data.density])),
      viewport,
    };
    const snapshot = JSON.stringify(layout);
    if (snapshot === layoutSnapshot.current) return;
    if (layoutTimer.current !== null) window.clearTimeout(layoutTimer.current);
    layoutTimer.current = window.setTimeout(() => {
      void saveWorkspaceLayout(layout, snapshot).catch((error) => {
        if (error instanceof ApiError && error.status === 409) {
          layoutConflict.current = true;
          setLayoutSaveState('conflict');
          toast('Board layout changed elsewhere', 'Reload the project Board before saving more layout changes.');
        } else {
          setLayoutSaveState('unsaved');
          toast('Board layout was not saved', 'Your current layout remains visible here. Click Retry save to try again.');
        }
      });
    }, 450);
  }, [nodes, viewport, saveWorkspaceLayout, workspaceProjectName, toast]);

  useEffect(() => {
    if (typeof executionExpanded === 'boolean') {
      setLayers((current) => ({ ...current, execution: executionExpanded }));
    }
  }, [executionExpanded]);

  const cycleDensity = useCallback(
    (id: string) => {
      recordHistory();
      setNodes((current) =>
        current.map((node) => {
          if (node.id !== id) return node;
          const next = densityOrder[(densityOrder.indexOf(node.data.density) + 1) % densityOrder.length];
          return { ...node, data: { ...node.data, density: next } };
        }),
      );
    },
    [recordHistory, setNodes],
  );

  const toggleUserPrompt = useCallback(
    (id: string) => {
      setNodes((current) =>
        current.map((node) => (node.id === id ? {
          ...node,
          data: { ...node.data, userExpanded: !node.data.userExpanded },
        } : node)),
      );
    },
    [setNodes],
  );

  const hasPromptTrays = useMemo(
    () => nodes.some((node) => node.data.kind === 'turn' && Boolean(node.data.userPrompt?.trim())),
    [nodes],
  );

  const allPromptsExpanded = useMemo(() => {
    const trays = nodes.filter((node) => node.data.kind === 'turn' && Boolean(node.data.userPrompt?.trim()));
    return trays.length > 0 && trays.every((node) => Boolean(node.data.userExpanded));
  }, [nodes]);

  const toggleAllPrompts = useCallback(() => {
    const nextExpanded = !allPromptsExpanded;
    setNodes((current) =>
      current.map((node) => (node.data.kind === 'turn' && node.data.userPrompt?.trim()
        ? { ...node, data: { ...node.data, userExpanded: nextExpanded } }
        : node)),
    );
  }, [allPromptsExpanded, setNodes]);

  const inspectTurnNode = useCallback((id: string) => {
    setDismissedInspectorNodeId(null);
    setNodes((current) => current.map((node) => ({ ...node, selected: node.id === id })));
    setEdges((current) => current.map((edge) => ({ ...edge, selected: false })));
    const target = nodesRef.current.find((node) => node.id === id);
    if (target) onNodeFocus?.(target.data.messageId ?? null, target);
  }, [onNodeFocus, setEdges, setNodes]);

  const openExecutionStepsForNode = useCallback((id: string) => {
    const target = nodesRef.current.find((node) => node.id === id);
    if (!target) return;
    if (onOpenExecutionSteps && target.data.workspaceSessionId && (target.data.runId || target.data.messageId)) {
      onOpenExecutionSteps(target);
      return;
    }
    setLayers((current) => ({ ...current, execution: true }));
    inspectTurnNode(id);
  }, [inspectTurnNode, onOpenExecutionSteps]);

  const openTurnInChatForNode = useCallback((id: string) => {
    const target = nodesRef.current.find((node) => node.id === id);
    if (!target || !onOpenTurnInChat) return;
    onOpenTurnInChat(target);
  }, [onOpenTurnInChat]);

  const changeBody = useCallback(
    (id: string, body: string) => {
      const existingNode = nodesRef.current.find((item) => item.id === id);
      const timers = existingNode?.data.kind === 'bridge' ? bridgeSectionSaveTimers.current : noteSaveTimers.current;
      if (workspaceProjectName && (existingNode?.data.manual || existingNode?.data.kind === 'bridge') && !timers.has(id)) recordHistory();
      setNodes((current) => current.map((node) => (node.id === id ? {
        ...node,
        data: { ...node.data, body, ...(node.data.kind === 'bridge' ? { bridgeNote: body } : {}) },
      } : node)));
      if (workspaceProjectName) {
        const node = nodesRef.current.find((item) => item.id === id);
        if (node?.data.manual || node?.data.kind === 'bridge') {
          const timers = node.data.kind === 'bridge' ? bridgeSectionSaveTimers.current : noteSaveTimers.current;
          const previous = timers.get(id);
          if (previous !== undefined) window.clearTimeout(previous);
          const timer = window.setTimeout(() => {
            const latestNode = nodesRef.current.find((item) => item.id === id);
            if (!latestNode) return;
            void queueWorkspaceObjectWrite(id).catch((error) => {
              if (error instanceof ApiError && error.status === 409) {
                setWorkspaceObjectSaveFailed(id, false);
                toast('Workspace object changed elsewhere', 'Copy your visible draft, then reload the Board before editing again.');
                return;
              }
              setWorkspaceObjectSaveFailed(id, true);
              toast(latestNode.data.kind === 'bridge' ? 'Context Bridge was not saved' : 'Manual note was not saved', 'Your text remains in this Board. Click Retry save to try again.');
            });
            timers.delete(id);
          }, 500);
          timers.set(id, timer);
        }
      }
    },
    [queueWorkspaceObjectWrite, recordHistory, setNodes, setWorkspaceObjectSaveFailed, toast, workspaceProjectName],
  );

  const changeTitle = useCallback(
    (id: string, title: string) => {
      const existingNode = nodesRef.current.find((item) => item.id === id);
      if (workspaceProjectName && existingNode?.data.manual && !noteSaveTimers.current.has(id)) recordHistory();
      setNodes((current) => current.map((node) => (node.id === id ? {
        ...node,
        data: { ...node.data, title },
      } : node)));
      if (workspaceProjectName && existingNode?.data.manual) {
        const previous = noteSaveTimers.current.get(id);
        if (previous !== undefined) window.clearTimeout(previous);
        const timer = window.setTimeout(() => {
          const latestNode = nodesRef.current.find((item) => item.id === id);
          if (!latestNode) return;
          void queueWorkspaceObjectWrite(id).catch((error) => {
            if (error instanceof ApiError && error.status === 409) {
              setWorkspaceObjectSaveFailed(id, false);
              toast('Workspace object changed elsewhere', 'Copy your visible draft, then reload the Board before editing again.');
              return;
            }
            setWorkspaceObjectSaveFailed(id, true);
            toast('Manual note was not saved', 'Your text remains in this Board. Click Retry save to try again.');
          });
          noteSaveTimers.current.delete(id);
        }, 500);
        noteSaveTimers.current.set(id, timer);
      }
    },
    [queueWorkspaceObjectWrite, recordHistory, setNodes, setWorkspaceObjectSaveFailed, toast, workspaceProjectName],
  );

  const deleteNote = useCallback(
    async (id: string) => {
      const node = nodesRef.current.find((item) => item.id === id);
      if (!node || node.data.kind !== 'note') return;
      const pendingTimer = noteSaveTimers.current.get(id);
      if (pendingTimer !== undefined) {
        window.clearTimeout(pendingTimer);
        noteSaveTimers.current.delete(id);
      }
      if (workspaceProjectName && node.data.workspaceObjectType === 'manual_note') {
        const expectedRevision = workspaceObjectRevisions.current.get(id) ?? node.data.workspaceRevision;
        if (typeof expectedRevision !== 'number') {
          toast('Note could not be deleted', 'Reload the Board before deleting this note.');
          return;
        }
        const metaProjects = Array.isArray(node.data.workspaceMetadata?.project_names)
          ? node.data.workspaceMetadata.project_names.filter((p): p is string => typeof p === 'string')
          : null;
        let deletedGlobally = false;
        let unlinkedOnly = false;
        try {
          if (metaProjects && metaProjects.length > 1) {
            await api.deleteWorkspaceObject(workspaceProjectName, id, expectedRevision);
            unlinkedOnly = true;
          } else if (metaProjects) {
            try {
              await api.deleteWorkspaceNote(id, expectedRevision);
              deletedGlobally = true;
            } catch (err) {
              if (err instanceof ApiError && err.status === 404) {
                await api.deleteWorkspaceObject(workspaceProjectName, id, expectedRevision);
              } else {
                throw err;
              }
            }
          } else {
            await api.deleteWorkspaceObject(workspaceProjectName, id, expectedRevision);
          }
          workspaceObjectRevisions.current.delete(id);
        } catch (error) {
          toast('Note could not be deleted', error instanceof Error ? error.message : 'Please reload and try again.');
          return;
        }
        setNodes((current) => current.filter((item) => item.id !== id));
        setEdges((current) => current.filter((edge) => edge.source !== id && edge.target !== id));
        resetHistoryRef.current();
        onNotesChanged?.();
        toast(
          unlinkedOnly ? 'Note unlinked from Board' : deletedGlobally ? 'Note deleted' : 'Note removed from Board',
          unlinkedOnly ? 'It remains available in Notes and its other linked projects.' : undefined,
        );
        return;
      }
      recordHistory();
      setNodes((current) => current.filter((item) => item.id !== id));
      setEdges((current) => current.filter((edge) => edge.source !== id && edge.target !== id));
      toast('Note deleted');
    },
    [onNotesChanged, recordHistory, setEdges, setNodes, toast, workspaceProjectName],
  );

  const setPrivacyPolicy = useCallback(
    (id: string, policy: RoutingPrivacy | null) => {
      const node = nodesRef.current.find((item) => item.id === id);
      if (!node || !['manual_note', 'context_bridge'].includes(node.data.workspaceObjectType ?? '')) return;
      recordHistory();
      const metadata = { ...(node.data.workspaceMetadata ?? {}) };
      const previousPolicy = metadata.privacy_policy;
      if (policy) metadata.privacy_policy = policy;
      else delete metadata.privacy_policy;
      const saveVersion = (privacySaveVersions.current.get(id) ?? 0) + 1;
      privacySaveVersions.current.set(id, saveVersion);
      const updatedNode = { ...node, data: { ...node.data, workspaceMetadata: metadata } };
      setNodes((current) => current.map((item) => item.id === id ? updatedNode : item));
      if (workspaceProjectName) {
        void queueWorkspaceObjectWrite(id, updatedNode)
          .catch((error) => {
            if (privacySaveVersions.current.get(id) !== saveVersion) return;
            setWorkspaceObjectSaveFailed(id, false);
            setNodes((current) => current.map((item) => {
              if (item.id !== id) return item;
              const currentMetadata = { ...(item.data.workspaceMetadata ?? {}) };
              if (currentMetadata.privacy_policy !== (policy ?? undefined)) return item;
              if (previousPolicy === undefined) delete currentMetadata.privacy_policy;
              else currentMetadata.privacy_policy = previousPolicy;
              return { ...item, data: { ...item.data, workspaceMetadata: currentMetadata } };
            }));
            toast('Privacy setting was not saved', error instanceof ApiError && error.status === 409
              ? 'This object changed in another view. Reload the Board before changing its classification.'
              : 'The previous saved classification remains active.');
          });
      }
    },
    [queueWorkspaceObjectWrite, recordHistory, setNodes, setWorkspaceObjectSaveFailed, toast, workspaceProjectName],
  );

  const updateBridgeOption = useCallback(
    (id: string, key: 'conclusions' | 'observations' | 'failed' | 'artifacts' | 'constraints' | 'decisions', value: boolean) => {
      if (!bridgeSectionSaveTimers.current.has(id)) recordHistory();
      const node = nodesRef.current.find((item) => item.id === id);
      const bridgeOptions = {
        ...(node?.data.bridgeOptions ?? { conclusions: true, observations: true, failed: false, artifacts: false, constraints: false, decisions: false }),
        [key]: value,
      };
      setNodes((current) =>
        current.map((node) => {
          if (node.id !== id) return node;
          return {
            ...node,
            data: { ...node.data, bridgeOptions: { ...bridgeOptions, [key]: value } },
          };
        }),
      );
      if (workspaceProjectName && node?.data.kind === 'bridge') {
        const previous = bridgeSectionSaveTimers.current.get(id);
        if (previous !== undefined) window.clearTimeout(previous);
        const timer = window.setTimeout(() => {
          const latestNode = nodesRef.current.find((item) => item.id === id);
          if (!latestNode || latestNode.data.kind !== 'bridge') return;
          void queueWorkspaceObjectWrite(id).catch((error) => {
            if (error instanceof ApiError && error.status === 409) {
              setWorkspaceObjectSaveFailed(id, false);
              toast('Workspace object changed elsewhere', 'Copy your visible draft, then reload the Board before editing again.');
              return;
            }
            setWorkspaceObjectSaveFailed(id, true);
            toast('Bridge options were not saved', 'Your selection remains in this Board. Click Retry save to try again.');
          });
          bridgeSectionSaveTimers.current.delete(id);
        }, 500);
        bridgeSectionSaveTimers.current.set(id, timer);
      }
    },
    [queueWorkspaceObjectWrite, recordHistory, setNodes, setWorkspaceObjectSaveFailed, toast, workspaceProjectName],
  );

  const updateBridgeSection = useCallback(
    (id: string, key: 'conclusions' | 'observations' | 'failed' | 'artifacts' | 'constraints' | 'decisions', value: string) => {
      if (!bridgeSectionSaveTimers.current.has(id)) recordHistory();
      setNodes((current) => current.map((node) => node.id === id ? {
        ...node,
        data: { ...node.data, bridgeSections: { ...(node.data.bridgeSections ?? { conclusions: '', observations: '', failed: '', artifacts: '', constraints: '', decisions: '' }), [key]: value } },
      } : node));
      if (workspaceProjectName) {
        const previous = bridgeSectionSaveTimers.current.get(id);
        if (previous !== undefined) window.clearTimeout(previous);
        const timer = window.setTimeout(() => {
          const node = nodesRef.current.find((item) => item.id === id);
          if (!node || node.data.kind !== 'bridge') return;
          void queueWorkspaceObjectWrite(id).catch((error) => {
            if (error instanceof ApiError && error.status === 409) {
              setWorkspaceObjectSaveFailed(id, false);
              toast('Workspace object changed elsewhere', 'Copy your visible draft, then reload the Board before editing again.');
              return;
            }
            setWorkspaceObjectSaveFailed(id, true);
            toast('Context Bridge section was not saved', 'Your text remains in this Board. Click Retry save to try again.');
          });
          bridgeSectionSaveTimers.current.delete(id);
        }, 500);
        bridgeSectionSaveTimers.current.set(id, timer);
      }
    },
    [queueWorkspaceObjectWrite, recordHistory, setNodes, setWorkspaceObjectSaveFailed, toast, workspaceProjectName],
  );

  const addBranch = useCallback(
    (sourceId: string) => {
      const source = findBoardNodeByTargetId(nodesRef.current, sourceId);
      if (!source || branchWrites.current.has(source.id)) return;
      if (workspaceProjectName) {
        if (!source.data.workspaceSessionId || !source.data.messageId) return;
        const { workspaceSessionId, messageId } = source.data;
        const branchKey = source.id;
        branchWrites.current.add(branchKey);
        void (async () => {
          try {
            await api.branchConversation(workspaceSessionId, messageId);
            onBranchChange?.();
            try {
              await refreshRecentWorkspacePage();
              toast('Branch conversation saved', 'Open the branch on the Board to continue.');
            } catch {
              resetHistoryRef.current();
              toast('Branch saved, but Board could not refresh', 'Reopen the Board to load the saved branch.');
            }
          } catch (error) {
            toast('Branch was not saved', error instanceof Error ? error.message : undefined);
          } finally {
            branchWrites.current.delete(branchKey);
          }
        })();
        return;
      }
      recordHistory();
      const id = `branch-${idRef.current++}`;
      const newNode: AuraFlowNode = {
        id,
        type: 'aura',
        position: { x: source.position.x + 455, y: source.position.y + 145 },
        data: {
          kind: 'user',
          branch: source.data.branch ?? 'Root',
          eyebrow: 'NEW BRANCH',
          title: 'Continue from this point…',
          body: 'Type a new branch prompt here. This is a mock conversation placeholder.',
          summary: 'New branch prompt…',
          density: 'compact',
          accent: 'slate',
          layer: 'conversation',
        },
      };
      const newEdge: AuraFlowEdge = {
        id: `edge-${idRef.current++}`,
        source: sourceId,
        target: id,
        type: 'smoothstep',
        data: { edgeKind: 'reply' },
      };
      setNodes((current) => [...current, newNode]);
      setEdges((current) => [...current, newEdge]);
      toast('Branch created', 'A user placeholder was added from the selected Kuractus turn.');
    },
    [onBranchChange, recordHistory, refreshRecentWorkspacePage, setEdges, setNodes, toast, workspaceProjectName],
  );

  const deleteBranch = useCallback(async (id: string) => {
    const node = nodesRef.current.find((item) => item.id === id);
    if (!workspaceProjectName || node?.data.workspaceObjectType !== 'conversation_branch'
      || branchWrites.current.has(id) || typeof node.data.workspaceRevision !== 'number') return;
    const sessionId = node.data.workspaceSessionId;
    const prompt = sessionId ? 'Delete this branch conversation and its messages?' : 'Delete this saved branch point?';
    if (!window.confirm(prompt)) return;
    branchWrites.current.add(id);
    try {
      await api.deleteWorkspaceObject(workspaceProjectName, id, node.data.workspaceRevision);
      const removed = new Set(nodesRef.current.filter((item) => item.id === id
        || (sessionId && item.data.workspaceSessionId === sessionId)).map((item) => item.id));
      setNodes((items) => items.filter((item) => !removed.has(item.id)));
      setEdges((items) => items.filter((edge) => !removed.has(edge.source) && !removed.has(edge.target)));
      resetHistoryRef.current();
      onBranchChange?.(sessionId);
      toast('Branch deleted');
    } catch (error) {
      toast('Branch could not be deleted', error instanceof Error ? error.message : undefined);
    } finally {
      branchWrites.current.delete(id);
    }
  }, [onBranchChange, setEdges, setNodes, toast, workspaceProjectName]);

  const applyBridge = useCallback(
    (id: string) => {
      recordHistory();
      toast('Context applied', 'Selected Branch A context is now mocked as available to Branch C.');
      setNodes((current) =>
        current.map((node) =>
          node.id === id ? { ...node, data: { ...node.data, eyebrow: 'CONTEXT BRIDGE · APPLIED' } } : node,
        ),
      );
    },
    [recordHistory, setNodes, toast],
  );

  const continueMerge = useCallback(
    (id: string) => {
      addBranch(id);
      toast('Merged continuation ready', 'A continuation node was created from the merged context.');
    },
    [addBranch, toast],
  );

  const actionNodes = useMemo(() => {
    const connectedSources = new Set<string>();
    const connectedTargets = new Set<string>();
    for (const edge of edges) {
      if (edge.data?.edgeKind === 'execution') continue;
      connectedSources.add(edge.source);
      connectedTargets.add(edge.target);
    }
    return [...nodes, ...(layers.execution ? executionNodes : [])].map((node) => ({
      ...node,
      hidden: !layers[node.data.layer],
      data: {
        ...node.data,
        hasParentTurn: connectedTargets.has(node.id),
        hasChildTurn: connectedSources.has(node.id),
        onCycleDensity: cycleDensity,
        onToggleUserPrompt: toggleUserPrompt,
        onInspectTurn: inspectTurnNode,
        onOpenExecutionSteps: openExecutionStepsForNode,
        onOpenTurnInChat: workspaceProjectName && onOpenTurnInChat ? openTurnInChatForNode : undefined,
        onBranch: !workspaceProjectName || node.data.workspaceObjectType === 'conversation_turn' ? addBranch : undefined,
        onChangeBody: changeBody,
        onChangeTitle: changeTitle,
        onDeleteNote: deleteNote,
        onOpenNoteInNotes: workspaceProjectName && onOpenNoteInNotes ? onOpenNoteInNotes : undefined,
        onRetryWorkspaceSave: retryWorkspaceObjectSave,
        onSetPrivacyPolicy: setPrivacyPolicy,
        onBridgeApply: workspaceProjectName ? undefined : applyBridge,
        onBridgeOption: updateBridgeOption,
        onBridgeSection: updateBridgeSection,
        onContinueMerge: continueMerge,
        onUseWorkspaceContext: workspaceProjectName ? onUseWorkspaceContext : undefined,
        onOpenBranch: workspaceProjectName ? onOpenBranch : undefined,
        onDeleteBranch: workspaceProjectName ? deleteBranch : undefined,
      },
    }));
  }, [addBranch, applyBridge, changeBody, changeTitle, continueMerge, cycleDensity, deleteBranch, deleteNote, edges, executionNodes, inspectTurnNode, layers, nodes, onOpenBranch, onOpenNoteInNotes, onOpenTurnInChat, onUseWorkspaceContext, openExecutionStepsForNode, openTurnInChatForNode, retryWorkspaceObjectSave, setPrivacyPolicy, toggleUserPrompt, updateBridgeOption, updateBridgeSection, workspaceProjectName]);

  const deleteEdges = useCallback(
    async (edgeIds: string[]) => {
      const ids = new Set(edgeIds);
      if (ids.size === 0) return;
      const selected = edgesRef.current.filter((edge) => ids.has(edge.id));
      const persisted = workspaceProjectName
        ? selected.filter((edge) => !edge.id.startsWith('edge-') && !edge.id.startsWith('semantic-'))
        : [];
      const protectedIds = new Set(
        persisted.filter((edge) => edge.data?.workspaceCreatedBy !== 'user').map((edge) => edge.id),
      );
      const deletableIds = new Set([...ids].filter((id) => !protectedIds.has(id)));
      if (deletableIds.size === 0) {
        toast('System link protected', 'Kuractus-owned graph links cannot be deleted.');
        return;
      }
      if (workspaceProjectName) {
        const persistedUserEdges = persisted.filter((edge) => deletableIds.has(edge.id));
        try {
          if (persistedUserEdges.length > 0) {
            await api.deleteWorkspaceEdges(workspaceProjectName, persistedUserEdges.map((edge) => edge.id));
          }
        } catch {
          toast('Link was not deleted', 'Kuractus could not update the saved workspace graph.');
          return;
        }
      }
      recordHistory();
      setEdges((current) => current.filter((edge) => !deletableIds.has(edge.id)));
      const protectedCount = protectedIds.size;
      if (protectedCount > 0) {
        toast(
          'User links deleted',
          `${protectedCount} Kuractus-owned ${protectedCount === 1 ? 'link was' : 'links were'} kept in the graph.`,
        );
      } else {
        toast(deletableIds.size === 1 ? 'Link deleted' : `${deletableIds.size} links deleted`, 'Ctrl+Z restores the removed relation.');
      }
    },
    [recordHistory, setEdges, toast, workspaceProjectName],
  );

  const styledEdges = useMemo(() => {
    const nodeMap = new Map([...nodes, ...executionNodes].map((node) => [node.id, node]));
    const selectedNodeIds = new Set(nodes.filter((node) => node.selected).map((node) => node.id));
    return [...edges, ...(layers.execution ? executionEdges : [])].map((edge) => {
      const kind = edge.data?.edgeKind ?? 'reply';
      const isContext = kind === 'context';
      const isExecution = kind === 'execution';
      const activePath = !isExecution && (Boolean(edge.selected) || selectedNodeIds.has(edge.source) || selectedNodeIds.has(edge.target));
      const handles = smartHandles(nodeMap.get(edge.source), nodeMap.get(edge.target));
      return {
        ...edge,
        ...handles,
        type: 'smart',
        hidden: isExecution && !layers.execution,
        animated: isContext || isExecution,
        markerEnd: isContext ? { type: MarkerType.ArrowClosed, color: '#818CF8' } : undefined,
        data: {
          ...edge.data,
          edgeKind: kind,
          activePath,
          onDelete: isExecution || (workspaceProjectName && !edge.id.startsWith('edge-') && !edge.id.startsWith('semantic-') && edge.data?.workspaceCreatedBy !== 'user') ? undefined : (id: string) => deleteEdges([id]),
        },
      };
    });
  }, [deleteEdges, edges, executionEdges, executionNodes, layers.execution, nodes, workspaceProjectName]);

  const loadOlderExecution = useCallback(async () => {
    if (!workspaceProjectName || !executionNextCursor || loadingOlderExecution) return;
    setLoadingOlderExecution(true);
    try {
      const page = await api.fetchWorkspaceExecutionHistory(workspaceProjectName, executionNextCursor);
      const byRun = new Map([...executionTraces, ...(page.execution_traces ?? [])].map((trace) => [trace.run_id, trace]));
      const combinedTraces = [...byRun.values()].sort((left, right) => {
        const leftTime = left.events[0]?.created_at ?? '';
        const rightTime = right.events[0]?.created_at ?? '';
        return leftTime.localeCompare(rightTime) || left.run_id.localeCompare(right.run_id);
      });
      const projected = projectExecutionGraph(combinedTraces, nodesRef.current);
      setExecutionTraces(combinedTraces);
      executionTracesRef.current = combinedTraces;
      setExecutionNodes(projected.nodes);
      setExecutionEdges(projected.edges);
      setExecutionNextCursor(page.execution_next_cursor ?? null);
      setExecutionHistoryTruncated((current) => current || (page.execution_history_truncated ?? false));
      hasLoadedOlderExecutionPage.current = true;
    } catch {
      toast('Older execution history could not be loaded', 'The current Board trace is still available. Try again.');
    } finally {
      setLoadingOlderExecution(false);
    }
  }, [executionNextCursor, executionTraces, loadingOlderExecution, toast, workspaceProjectName]);

  const selectedNodes = useMemo(() => nodes.filter((node) => node.selected), [nodes]);
  const inspectedNodeId = selectedNodes.length === 1 && selectedNodes[0].id !== dismissedInspectorNodeId
    ? selectedNodes[0].id
    : null;
  const inspectedNode = inspectedNodeId ? nodes.find((node) => node.id === inspectedNodeId) ?? null : null;
  const inspectorRelationships = useMemo(() => {
    if (!inspectedNodeId) return [];
    return edges.flatMap((edge) => {
      const direction: 'Incoming' | 'Outgoing' | null = edge.source === inspectedNodeId
        ? 'Outgoing'
        : edge.target === inspectedNodeId ? 'Incoming' : null;
      if (!direction) return [];
      const relatedId = direction === 'Outgoing' ? edge.target : edge.source;
      const relatedNode = nodes.find((node) => node.id === relatedId);
      if (!relatedNode) return [];
      return [{
        id: edge.id,
        node: relatedNode,
        direction,
        label: String(edge.data?.relationType ?? edge.data?.edgeFamily ?? edge.data?.edgeKind ?? 'related'),
      }];
    });
  }, [edges, inspectedNodeId, nodes]);
  const focusRelationshipNode = useCallback((node: AuraFlowNode) => {
    setDismissedInspectorNodeId(null);
    setNodes((current) => current.map((item) => ({ ...item, selected: item.id === node.id })));
    setEdges((current) => current.map((edge) => ({ ...edge, selected: false })));
    onNodeFocus?.(node.data.messageId ?? null, node);
    const defaults = defaultNodeDimensions(node);
    const width = node.measured?.width ?? defaults.width;
    const height = node.measured?.height ?? defaults.height;
    requestAnimationFrame(() => instanceRef.current?.setCenter(
      node.position.x + width / 2,
      node.position.y + height / 2,
      { zoom: compact ? 0.78 : 0.96, duration: 260 },
    ));
  }, [compact, onNodeFocus, setEdges, setNodes]);
  const previewSelectedContext = useCallback(async () => {
    if (!workspaceProjectName) return;
    setContextPreviewLoading(true);
    setContextPreviewError(null);
    setContextPreview(null);
    try {
      setContextPreview(await api.previewWorkspaceContext(workspaceProjectName, selectedNodes.map((node) => node.id)));
    } catch (error) {
      setContextPreviewError(error instanceof Error ? error.message : 'Could not preview selected context.');
    } finally {
      setContextPreviewLoading(false);
    }
  }, [selectedNodes, workspaceProjectName]);

  const selectedEdges = useMemo(() => edges.filter((edge) => edge.selected), [edges]);
  const mergeTargets = useMemo(() => nodes
    .filter((node) => workspaceProjectName
      ? node.data.workspaceObjectType === 'conversation_branch'
      : node.data.layer === 'conversation')
    .map((node) => ({ id: node.id, title: node.data.title })), [nodes, workspaceProjectName]);

  const createNoteAt = useCallback(
    async (position: { x: number; y: number }, body = '') => {
      let id = `note-${idRef.current++}`;
      let workspaceRevision: number | undefined;
      let metadata: Record<string, unknown> = {};
      if (workspaceProjectName) {
        try {
          const created = await api.createWorkspaceNote({
            title: 'Untitled note',
            body,
            tags: [],
            pinned: false,
            project_names: [workspaceProjectName],
          });
          id = created.id;
          workspaceRevision = created.revision;
          metadata = {
            tags: created.tags,
            pinned: created.pinned,
            project_names: created.project_names,
            ...(created.privacy_policy ? { privacy_policy: created.privacy_policy } : {}),
          };
          workspaceObjectRevisions.current.set(id, created.revision);
        } catch {
          toast('Manual note was not saved', 'Kuractus could not create this note in the project graph.');
          return null;
        }
      }
      recordHistory();
      const note: AuraFlowNode = {
        id,
        type: 'aura',
        position,
        data: {
          kind: 'note',
          eyebrow: 'MANUAL NOTE',
          title: 'Untitled note',
          body,
          summary: body,
          density: 'compact',
          manual: true,
          accent: 'amber',
          layer: 'knowledge',
          ...(workspaceProjectName ? { workspaceObjectType: 'manual_note', workspaceCreatedBy: 'user', workspaceMetadata: metadata, workspaceRevision } : {}),
        },
      };
      setNodes((current) => [...current, note]);
      if (workspaceProjectName) onNotesChanged?.();
      toast('Manual note created', 'Saved to this Board and synced with Notes.');
      return id;
    },
    [onNotesChanged, recordHistory, setNodes, toast, workspaceProjectName],
  );

  const getSelectionAnchor = useCallback(() => {
    if (selectedNodes.length === 0) return { x: 850, y: 350 };
    const x = selectedNodes.reduce((sum, node) => sum + node.position.x, 0) / selectedNodes.length;
    const y = selectedNodes.reduce((sum, node) => sum + node.position.y, 0) / selectedNodes.length;
    return { x: x + 390, y };
  }, [selectedNodes]);

  const createContextBridge = useCallback(async () => {
    if (selectedNodes.length < 2) return;
    const bridgeOptions = { conclusions: true, observations: true, failed: false, artifacts: false, constraints: false, decisions: false };
    if (workspaceProjectName) {
      try {
        await api.createWorkspaceObject(workspaceProjectName, {
          object_type: 'context_bridge',
          title: 'Context Bridge',
          content: '',
          metadata_json: { bridge_options: bridgeOptions, bridge_sections: { conclusions: '', observations: '', failed: '', artifacts: '', constraints: '', decisions: '' } },
          source_object_ids: selectedNodes.map((node) => node.id),
        });
      } catch (error) {
        toast('Context Bridge was not saved', error instanceof ApiError && error.status === 409
          ? 'This bridge would create a cycle in the context-flow graph.'
          : 'Kuractus could not link all selected objects in the project graph.');
        return;
      }
      recordHistory();
      try {
        await refreshRecentWorkspacePage();
      } catch {
        resetHistoryRef.current();
        toast('Context Bridge saved, but Board could not refresh', 'Reopen the Board to load the saved bridge.');
        return;
      }
      toast('Context Bridge saved', 'Selected source objects are linked. The bridge does not copy their full content.');
      return;
    }
    const anchor = getSelectionAnchor();
    const id = `bridge-${idRef.current++}`;
    recordHistory();
    setNodes((current) => [...current.map((node) => ({ ...node, selected: false })), {
      id,
      type: 'aura',
      position: anchor,
      data: {
        kind: 'bridge', eyebrow: 'CONTEXT BRIDGE', title: 'Context Bridge',
        body: '', summary: 'Selected context handoff', density: 'full', accent: 'cyan',
        layer: 'knowledge', bridgeOptions,
        bridgeNote: 'User-authored handoff note goes here.',
      },
    }]);
    setEdges((current) => [...current, ...selectedNodes.map((node) => ({
      id: `edge-${idRef.current++}`, source: node.id, target: id, type: 'smoothstep' as const,
      data: { edgeKind: 'context' as const },
    }))]);
    toast('Context Bridge created', 'Selected objects are connected as sources for a future context handoff.');
  }, [getSelectionAnchor, recordHistory, refreshRecentWorkspacePage, selectedNodes, setEdges, setNodes, toast, workspaceProjectName]);

  const saveContextSet = useCallback(async () => {
    if (selectedNodes.length < 2) return;
    if (workspaceProjectName) {
      try {
        await api.createWorkspaceObject(workspaceProjectName, {
          object_type: 'context_set',
          title: 'Saved context selection',
          content: '',
          metadata_json: {
            source_count: selectedNodes.length,
            source_titles: selectedNodes.map((node) => node.data.title),
          },
          source_object_ids: selectedNodes.map((node) => node.id),
        });
      } catch (error) {
        toast('Context Set was not saved', error instanceof ApiError && error.status === 409
          ? 'This selection would create a cycle in the context-flow graph.'
          : 'Kuractus could not link all selected objects in the project graph.');
        return;
      }
      recordHistory();
      try {
        await refreshRecentWorkspacePage();
      } catch {
        resetHistoryRef.current();
        toast('Context Set saved, but Board could not refresh', 'Reopen the Board to load the saved Context Set.');
        return;
      }
      toast('Context Set saved', 'Source objects are linked without changing their content or generating a summary.');
      return;
    }
    recordHistory();
    const anchor = getSelectionAnchor();
    const id = `merge-${idRef.current++}`;
    const mergeNode: AuraFlowNode = {
      id,
      type: 'aura',
      position: anchor,
      data: {
        kind: 'merge',
        eyebrow: 'SAVED CONTEXT SET',
        title: 'Saved context selection',
        body: 'Selected objects remain individually inspectable. No summary was generated.',
        summary: `${selectedNodes.length} linked sources`,
        density: 'full',
        accent: 'cyan',
        layer: 'knowledge',
        sourceCount: selectedNodes.length,
        mergeItems: selectedNodes.slice(0, 4).map((node) => node.data.title),
      },
    };
    const mergeEdges: AuraFlowEdge[] = selectedNodes.map((node) => ({
      id: `edge-${idRef.current++}`,
      source: node.id,
      target: id,
      type: 'smoothstep',
      animated: true,
      data: { edgeKind: 'context' },
    }));
    setNodes((current) => [...current.map((node) => ({ ...node, selected: false })), mergeNode]);
    setEdges((current) => [...current, ...mergeEdges]);
    toast('Context Set saved', `${selectedNodes.length} selected objects are linked without changing their content.`);
  }, [getSelectionAnchor, recordHistory, refreshRecentWorkspacePage, selectedNodes, setEdges, setNodes, toast, workspaceProjectName]);

  const mergeIntoBranch = useCallback(async (targetId: string) => {
    const target = nodes.find((node) => node.id === targetId);
    if (!target || selectedNodes.length < 2) return;
    const mergeInput = buildMergedContinuation(
      { id: target.id, title: target.data.title },
      selectedNodes.map((node) => ({ id: node.id, title: node.data.title })),
    );
    const sourceIds = mergeInput.source_object_ids;
    const sourceTitles = mergeInput.metadata_json.source_titles;
    if (workspaceProjectName) {
      try {
        await api.createWorkspaceObject(workspaceProjectName, mergeInput);
      } catch (error) {
        toast('Merge was not saved', error instanceof ApiError && error.status === 409
          ? 'This merge would create a cycle in the context-flow graph.'
          : 'Kuractus could not link the selected objects into a new branch.');
        return;
      }
      recordHistory();
      try {
        await refreshRecentWorkspacePage();
      } catch {
        resetHistoryRef.current();
        toast('Merged continuation saved, but Board could not refresh', 'Reopen the Board to load the saved continuation.');
        return;
      }
      toast('Merged continuation created', `A new branch now links ${sourceIds.length} context objects. “${target.data.title}” remains unchanged.`);
      return;
    }
    recordHistory();
    const id = `merge-${idRef.current++}`;
    const anchor = getSelectionAnchor();
    const mergedNode: AuraFlowNode = {
      id, type: 'aura', position: anchor,
      data: {
        kind: 'merge', eyebrow: 'MERGED CONTINUATION', title: `Merged into ${target.data.title}`,
        body: 'A new continuation links the destination branch and selected context. The source branch remains unchanged.',
        summary: `${sourceIds.length} linked sources`, density: 'full', accent: 'cyan', layer: 'knowledge',
        sourceCount: sourceIds.length, mergeItems: sourceTitles,
      },
    };
    setNodes((current) => [...current.map((node) => ({ ...node, selected: false })), mergedNode]);
    setEdges((current) => [...current, ...sourceIds.map((sourceId) => ({
      id: `edge-${idRef.current++}`, source: sourceId, target: id, type: 'smoothstep' as const,
      data: { edgeKind: 'context' as const },
    }))]);
    toast('Merged continuation created', `A new node links ${sourceIds.length} context objects. “${target.data.title}” remains unchanged.`);
  }, [getSelectionAnchor, nodes, recordHistory, refreshRecentWorkspacePage, selectedNodes, setEdges, setNodes, toast, workspaceProjectName]);

  const askSelected = useCallback(
    (prompt: string) => {
      if (workspaceProjectName && onAskWithContext) {
        void onAskWithContext(prompt, selectedNodes.map((node) => node.id));
        return;
      }
      recordHistory();
      const anchor = getSelectionAnchor();
      const id = `lens-answer-${idRef.current++}`;
      const answerNode: AuraFlowNode = {
        id,
        type: 'aura',
        position: anchor,
        data: {
          kind: 'answer',
          eyebrow: 'Kuractus · CONTEXT LENS',
          title: prompt,
          body: 'Mock synthesis: selected research and coding evidence point toward the fixed-size state representation as the stronger novelty boundary; update dynamics alone overlap existing work.',
          summary: 'Lens synthesis across the selected context.',
          density: 'compact',
          accent: 'cyan',
          chip: `Context lens · ${selectedNodes.length} objects`,
          layer: 'conversation',
        },
      };
      const answerEdges: AuraFlowEdge[] = selectedNodes.map((node) => ({
        id: `edge-${idRef.current++}`,
        source: node.id,
        target: id,
        type: 'smoothstep',
        data: { edgeKind: 'semantic' },
      }));
      setNodes((current) => [...current, answerNode]);
      setEdges((current) => [...current, ...answerEdges]);
      toast('Kuractus answered from the lens', 'The generated node is mock content based on selected objects.');
    },
    [getSelectionAnchor, onAskWithContext, recordHistory, selectedNodes, setEdges, setNodes, toast, workspaceProjectName],
  );

  const autoLayout = useCallback(() => {
    const currentNodes = nodesRef.current;
    if (currentNodes.length < 2) return;
    recordHistory();
    const nextNodes = layoutBoardNodes(currentNodes, edgesRef.current);
    nodesRef.current = nextNodes;
    setNodes(nextNodes);
    requestAnimationFrame(() => instanceRef.current?.fitView({ padding: 0.2, duration: 450 }));
    toast('Board layout optimized', `Arranged ${nextNodes.length} objects using their relationships and measured sizes. Existing content and links were preserved.`);
  }, [recordHistory, setNodes, toast]);

  const clearSelection = useCallback(() => {
    setNodes((current) => current.map((node) => ({ ...node, selected: false })));
    setEdges((current) => current.map((edge) => ({ ...edge, selected: false })));
  }, [setEdges, setNodes]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const editing = Boolean(target?.closest('input, textarea, [contenteditable="true"]'));
      if (editing) return;

      const modifier = event.metaKey || event.ctrlKey;
      if (modifier && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        const changed = event.shiftKey ? redo() : undo();
        if (changed) toast(event.shiftKey ? 'Redone' : 'Undone');
        return;
      }
      if (modifier && event.key.toLowerCase() === 'y') {
        event.preventDefault();
        if (redo()) toast('Redone');
        return;
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedEdges.length > 0) {
        event.preventDefault();
        deleteEdges(selectedEdges.map((edge) => edge.id));
        return;
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedNodes.length === 1 && selectedNodes[0].data.kind === 'note') {
        event.preventDefault();
        void deleteNote(selectedNodes[0].id);
        return;
      }
      if (event.key === 'Escape') {
        setActiveTool('select');
        setLinkSource(null);
        clearSelection();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [clearSelection, deleteEdges, deleteNote, redo, selectedEdges, selectedNodes, toast, undo]);

  useEffect(() => {
    if (!focusNodeId) {
      appliedFocusKey.current = null;
      return;
    }
    const requestKey = `${focusRequestId}:${workspaceLoadVersion}:${focusNodeId}`;
    const node = findBoardNodeByTargetId(nodesRef.current, focusNodeId);
    if (!node) return;
    if (appliedFocusKey.current === requestKey) return;

    if (!node.selected) {
      setNodes((current) => current.map((item) => ({ ...item, selected: item.id === node.id })));
    }
    if (!flowReady || !canvasSizeReady || !instanceRef.current) return;

    appliedFocusKey.current = requestKey;
    const defaults = defaultNodeDimensions(node);
    const width = node.measured?.width ?? defaults.width;
    const height = node.measured?.height ?? defaults.height;
    instanceRef.current.setCenter(node.position.x + width / 2, node.position.y + height / 2, {
      zoom: compact ? 0.85 : 1,
      duration: 450,
    });
  }, [canvasSizeReady, compact, focusNodeId, focusRequestId, flowReady, nodes, setNodes, workspaceLoadVersion]);

  return (
    <div ref={canvasRef} className={`board-canvas ${compact ? 'board-canvas--compact' : ''} ${inspectedNode ? 'board-canvas--inspector-open' : ''}`}>
      {showBranchLabels ? (
        <div className="board-branch-labels" aria-hidden="true">
          <span className="branch-label branch-label--a">A · TTT literature</span>
          <span className="branch-label branch-label--b">B · Recurrent memory</span>
          <span className="branch-label branch-label--c">C · Coding experiment</span>
        </div>
      ) : null}

      <ReactFlow<AuraFlowNode, AuraFlowEdge>
        nodes={actionNodes}
        edges={styledEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeDragStart={() => recordHistory()}
        onConnect={async (connection) => {
          if (workspaceProjectName && connection.source && connection.target) {
            try {
              const persisted = await api.createWorkspaceEdge(workspaceProjectName, {
                source_object_id: connection.source,
                target_object_id: connection.target,
                relation_type: 'related_to',
                edge_family: 'semantic',
              });
              recordHistory();
              setEdges((current) => [...current, {
                id: persisted.id,
                source: persisted.source_object_id,
                target: persisted.target_object_id,
                type: 'smoothstep',
                data: {
                  edgeKind: 'semantic',
                  workspaceCreatedBy: persisted.created_by,
                  relationType: persisted.relation_type,
                  edgeFamily: persisted.edge_family,
                  workspaceMetadata: persisted.metadata_json,
                },
              }]);
              return;
            } catch {
              toast('Link was not saved', 'Semantic links require two objects in this project graph.');
              return;
            }
          }
          recordHistory();
          setEdges((current) => addEdge({ ...connection, type: 'smart', data: { edgeKind: 'semantic' } }, current));
        }}
        onEdgeClick={(event, edge) => {
          event.stopPropagation();
          setNodes((current) => current.map((node) => ({ ...node, selected: false })));
          setEdges((current) => current.map((item) => ({ ...item, selected: item.id === edge.id })));
        }}
        onInit={(instance) => {
          instanceRef.current = instance;
          setFlowReady(true);
          if (compact || !workspaceProjectName || !viewportRef.current) {
            if (initialFitTimer.current !== null) window.clearTimeout(initialFitTimer.current);
            initialFitTimer.current = window.setTimeout(() => {
              initialFitTimer.current = null;
              pendingInitialFit.current = instance;
              fitInitialViewWhenReady();
            }, 80);
          }
        }}
        defaultViewport={viewport ?? undefined}
        onMoveEnd={(_, nextViewport) => { if (!compact) setViewport(nextViewport); }}
        onNodeClick={async (_, node) => {
          setDismissedInspectorNodeId(null);
          if (activeTool === 'link') {
            if (!linkSource) {
              setLinkSource(node.id);
              toast('Link source selected', 'Click a second object to create a semantic link.');
              return;
            }
            if (linkSource !== node.id) {
              const existing = edgesRef.current.find((edge) =>
                edge.data?.edgeKind === 'semantic' &&
                ((edge.source === linkSource && edge.target === node.id) ||
                  (edge.source === node.id && edge.target === linkSource)),
              );
              if (existing) {
                await deleteEdges([existing.id]);
              } else {
                if (workspaceProjectName) {
                  try {
                    const persisted = await api.createWorkspaceEdge(workspaceProjectName, {
                      source_object_id: linkSource,
                      target_object_id: node.id,
                      relation_type: 'related_to',
                      edge_family: 'semantic',
                    });
                    recordHistory();
                    setEdges((current) => [...current, {
                      id: persisted.id,
                      source: persisted.source_object_id,
                      target: persisted.target_object_id,
                      type: 'smart',
                      data: { edgeKind: 'semantic' },
                    }]);
                    toast('Semantic link created', 'The relationship is saved in this project graph.');
                  } catch {
                    toast('Link was not saved', 'Kuractus could not create that semantic relationship.');
                  }
                } else {
                  recordHistory();
                  setEdges((current) => [...current, {
                    id: `semantic-${idRef.current++}`,
                    source: linkSource,
                    target: node.id,
                    type: 'smart',
                    data: { edgeKind: 'semantic' },
                  }]);
                  toast('Semantic link created', 'Click the link to delete it, or link the same pair again to toggle it off.');
                }
              }
            }
            setLinkSource(null);
            setActiveTool('select');
            return;
          }
          onNodeFocus?.(node.data.messageId ?? null, node);
        }}
        onPaneClick={(event) => {
          if (activeTool !== 'note' || !instanceRef.current) return;
          createNoteAt(instanceRef.current.screenToFlowPosition({ x: event.clientX, y: event.clientY }));
          setActiveTool('select');
        }}
        onPaneContextMenu={(event) => {
          event.preventDefault();
          if (!instanceRef.current) return;
          createNoteAt(
            instanceRef.current.screenToFlowPosition({ x: event.clientX, y: event.clientY }),
            'Quick note created from the board context menu.',
          );
        }}
        selectionMode={SelectionMode.Partial}
        panOnDrag={[0, 1]}
        selectionOnDrag={activeTool === 'select'}
        multiSelectionKeyCode={['Meta', 'Control', 'Shift']}
        minZoom={0.22}
        maxZoom={1.6}
        defaultEdgeOptions={{ type: 'smart' }}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={24} size={2} color="var(--obs-dot-grid, rgba(255, 255, 255, 0.115))" />
        <MiniMap
          className="aura-minimap"
          pannable
          zoomable
          nodeColor={(node) => {
            const accent = (node.data as AuraFlowNode['data']).accent;
            if (accent === 'purple') return '#818CF8';
            if (accent === 'amber') return '#FBBF24';
            if (accent === 'green') return '#34D399';
            if (accent === 'cyan') return '#818CF8';
            return '#71717A';
          }}
          maskColor="rgba(7, 8, 11, 0.72)"
        />
      </ReactFlow>

      {inspectedNode ? (
        <BoardObjectInspector
          node={inspectedNode}
          relationships={inspectorRelationships}
          onClose={() => setDismissedInspectorNodeId(inspectedNode.id)}
          onSelectRelationship={focusRelationshipNode}
          onAskWithContext={onAskWithContext}
        />
      ) : null}

      <BoardToolbar
        activeTool={activeTool}
        onToolChange={(tool) => {
          setActiveTool(tool);
          setLinkSource(null);
        }}
        onAutoLayout={autoLayout}
        onFitView={() => instanceRef.current?.fitView({ padding: compact ? 0.2 : 0.12, duration: 450 })}
        hasPromptTrays={hasPromptTrays}
        allPromptsExpanded={allPromptsExpanded}
        onToggleAllPrompts={toggleAllPrompts}
        onUndo={() => { if (undo()) toast('Undone'); }}
        onRedo={() => { if (redo()) toast('Redone'); }}
        canUndo={canUndo}
        canRedo={canRedo}
        layoutSaveState={layoutSaveState}
        onRetryLayoutSave={retryWorkspaceLayoutSave}
        layers={layers}
        executionHistoryTruncated={executionHistoryTruncated || Boolean(executionNextCursor)}
        onLoadOlderExecution={executionNextCursor ? () => void loadOlderExecution() : undefined}
        loadingOlderExecution={loadingOlderExecution}
        graphHasMore={Boolean(graphObjectCursor || graphEdgeCursor)}
        onLoadOlderGraph={graphObjectCursor || graphEdgeCursor ? () => void loadOlderGraphPage() : undefined}
        loadingOlderGraph={loadingOlderGraph}
        onLayerToggle={(layer) => setLayers((current) => ({ ...current, [layer]: !current[layer] }))}
      />

      {selectedNodes.length > 1 ? (
        <ContextLensBar
          key={selectedNodes.map((node) => node.id).join(':')}
          nodes={selectedNodes}
          onAsk={askSelected}
          onPreviewContext={workspaceProjectName ? previewSelectedContext : undefined}
          contextPreview={contextPreview}
          contextPreviewLoading={contextPreviewLoading}
          contextPreviewError={contextPreviewError}
          onCreateNote={() => createNoteAt(getSelectionAnchor(), 'Manual note derived from the current Context Lens selection.')}
          onCreateBridge={createContextBridge}
          onCreateBranch={() => addBranch(selectedNodes[0].id)}
          onSaveContextSet={saveContextSet}
          mergeTargets={mergeTargets}
          onMergeInto={(targetId) => void mergeIntoBranch(targetId)}
          onClear={clearSelection}
        />
      ) : null}

      {activeTool === 'note' ? <div className="board-mode-hint">Click the canvas to place a Manual Note · Esc to cancel</div> : null}
      {activeTool === 'link' ? (
        <div className="board-mode-hint">{linkSource ? 'Select a target object' : 'Select a source object'} · Esc to cancel</div>
      ) : null}
    </div>
  );
}
