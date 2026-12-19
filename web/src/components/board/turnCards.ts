import { friendlyModelName } from '../../lib/modelName';
import { safeExternalUrl } from '../../lib/safeUrl';
import type {
  AuraFlowEdge,
  AuraFlowNode,
  StackedTurnRunStatus,
  StackedTurnSourceItem,
  StackedTurnTablePlaceholder,
  WorkspaceExecutionEvent,
  WorkspaceExecutionTrace,
  WorkspaceGraph,
  WorkspaceObject,
} from '../../types';
import { projectExecutionGraph } from './executionProjection';

const CODE_BLOCK_RE = /```(?:[a-zA-Z0-9_+-]+)?\r?\n([\s\S]*?)```/;

export function isUserConversationTurn(object: WorkspaceObject): boolean {
  if (object.object_type !== 'conversation_turn') return false;
  const role = object.metadata_json?.role;
  if (role === 'user') return true;
  if (role === 'assistant') return false;
  return object.created_by === 'user';
}

export function isAssistantConversationTurn(object: WorkspaceObject): boolean {
  return object.object_type === 'conversation_turn' && !isUserConversationTurn(object);
}

const TABLE_SEPARATOR_RE = /^\s*(?:>\s*)?\|?(?:\s*:?[-─━–—═]{1,}:?\s*[|│])+\s*(?::?[-─━–—═]{1,}:?\s*[|│]?)?\s*$/;
const TABLE_DASH_DIVIDER_RE = /^\s*(?:>\s*)?[-─━–—═=]{3,}(?:\s+[-─━–—═=]{3,})*\s*$/;
const PURE_DIVIDER_LINE_RE = /^\s*(?:>\s*)?[-─━–—_*=]{3,}(?:\s+[-─━–—_*=]{3,})*\s*$/;
const INLINE_PIPE_TABLE_RE = /[|│]\s*:?[-─━–—═]{2,}:?\s*[|│]/;

function normalizePipeLine(line: string): string {
  return line.replace(/^\s*>\s?/, '').replace(/[│┃]/g, '|');
}

function expandInlinePipeTables(content: string): string {
  const lines = content.split(/\r?\n/);
  let inCodeFence = false;
  return lines.map((line) => {
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence;
      return line;
    }
    if (inCodeFence || !INLINE_PIPE_TABLE_RE.test(line)) return line;
    return line.replace(/[|│]\s+(?=[|│])/g, '|\n');
  }).join('\n');
}

function parsePipeCells(line: string): string[] {
  const trimmed = normalizePipeLine(line).trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const char = trimmed[i];
    if (char === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (char === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  return cells;
}

function parseColumnarCells(line: string): string[] {
  const cleaned = normalizePipeLine(line);
  if (cleaned.includes('|')) return parsePipeCells(cleaned);
  return cleaned.trim().split(/\s{2,}|\t+/).map((cell) => cell.trim()).filter(Boolean);
}

function isTabularRow(line: string, preferPipes: boolean): boolean {
  const cleaned = normalizePipeLine(line).trim();
  if (!cleaned || /^\s*```/.test(line)) return false;
  if (TABLE_SEPARATOR_RE.test(line) || TABLE_DASH_DIVIDER_RE.test(line)) return true;
  if (preferPipes) return cleaned.includes('|');
  return /\S(?:\s{2,}|\t+)\S/.test(cleaned);
}

function stripInlineMarkdownMarks(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#+\s*/, '')
    .trim();
}

export function extractMarkdownTables(content: string): {
  markdownWithoutTables: string;
  tables: StackedTurnTablePlaceholder[];
} {
  const normalizedContent = expandInlinePipeTables(content);
  const lines = normalizedContent.split(/\r?\n/);
  const kept: string[] = [];
  const tables: StackedTurnTablePlaceholder[] = [];
  let inCodeFence = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence;
      kept.push(line);
      i += 1;
      continue;
    }
    const nextLine = i + 1 < lines.length ? lines[i + 1] : '';
    const hasPipeHeader = normalizePipeLine(line).includes('|');
    const isGfmSeparator = !inCodeFence && i + 1 < lines.length && hasPipeHeader && TABLE_SEPARATOR_RE.test(nextLine);
    const isAsciiTable = !inCodeFence
      && i + 2 < lines.length
      && TABLE_DASH_DIVIDER_RE.test(nextLine)
      && (hasPipeHeader || /\S(?:\s{2,}|\t+)\S/.test(normalizePipeLine(line).trim()))
      && isTabularRow(lines[i + 2], hasPipeHeader);

    if (isGfmSeparator || isAsciiTable) {
      const columns = (isGfmSeparator ? parsePipeCells(line) : parseColumnarCells(line))
        .map(stripInlineMarkdownMarks)
        .filter(Boolean);
      if (columns.length >= 2) {
        let j = i + 2;
        let rowCount = 0;
        while (j < lines.length && isTabularRow(lines[j], hasPipeHeader || isGfmSeparator)) {
          if (TABLE_SEPARATOR_RE.test(lines[j]) || TABLE_DASH_DIVIDER_RE.test(lines[j])) {
            j += 1;
            continue;
          }
          const cells = isGfmSeparator || normalizePipeLine(lines[j]).includes('|')
            ? parsePipeCells(lines[j])
            : parseColumnarCells(lines[j]);
          if (cells.some((cell) => cell.length > 0)) rowCount += 1;
          j += 1;
        }
        // Look up to 2 preceding non-empty lines for an explicit heading/title
        let explicitTitle = '';
        for (let k = kept.length - 1; k >= Math.max(0, kept.length - 2); k -= 1) {
          const candidate = kept[k].trim();
          if (!candidate) continue;
          if (/^#{1,6}\s+/.test(candidate)) {
            explicitTitle = stripInlineMarkdownMarks(candidate);
          }
          break;
        }
        const previewCols = columns.slice(0, 3).join(' · ');
        const title = explicitTitle
          ? `${explicitTitle}`
          : columns.length > 3
            ? `${previewCols} +${columns.length - 3}`
            : previewCols;
        tables.push({ title, columns, rowCount });
        i = j;
        continue;
      }
    }
    kept.push(line);
    i += 1;
  }

  const markdownWithoutTables = kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { markdownWithoutTables, tables };
}

export function extractResponsePresentation(content: string): {
  prose: string;
  markdownWithoutTables: string;
  paragraphs: string[];
  codeSnippet: string | null;
  tables: StackedTurnTablePlaceholder[];
} {
  const match = CODE_BLOCK_RE.exec(content);
  const rawSnippet = match?.[1]?.trim() ?? '';
  const codeLines = rawSnippet ? rawSnippet.split(/\r?\n/) : [];
  const codeSnippet = codeLines.length
    ? (codeLines.length > 6 ? `${codeLines.slice(0, 6).join('\n')}\n…` : rawSnippet)
    : null;
  const withoutCode = match
    ? `${content.slice(0, match.index)}${content.slice(match.index + match[0].length)}`.trim()
    : content.trim();
  const { markdownWithoutTables, tables } = extractMarkdownTables(withoutCode || content.trim());
  const cleanedProse = markdownWithoutTables
    .split(/\r?\n/)
    .filter((line) => !PURE_DIVIDER_LINE_RE.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const prose = cleanedProse || (tables.length ? '' : (withoutCode || content.trim()));
  const paragraphs = prose
    .split(/\r?\n\s*\r?\n/)
    .map((item) => item.trim())
    .filter((item) => Boolean(item) && !PURE_DIVIDER_LINE_RE.test(item));
  return { prose, markdownWithoutTables, paragraphs, codeSnippet, tables };
}

export function extractTurnSources(metadata?: Record<string, unknown> | null): StackedTurnSourceItem[] {
  if (!metadata) return [];
  const items: StackedTurnSourceItem[] = [];
  const seen = new Set<string>();
  const push = (item: StackedTurnSourceItem) => {
    const label = item.label.trim();
    if (!label) return;
    const key = `${label}\u0000${item.url ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ ...item, label });
  };

  const rich = metadata.rich_content as {
    artifacts?: Array<{ title?: unknown; format?: unknown; kind?: unknown }>;
    sources?: Array<{ title?: unknown; domain?: unknown; url?: unknown }>;
  } | undefined;

  if (Array.isArray(rich?.artifacts)) {
    for (const artifact of rich.artifacts) {
      if (typeof artifact?.title === 'string') {
        const format = typeof artifact.format === 'string' ? artifact.format : typeof artifact.kind === 'string' ? artifact.kind : undefined;
        push({ label: artifact.title, detail: format });
      }
    }
  }
  if (Array.isArray(rich?.sources)) {
    for (const source of rich.sources) {
      const domain = typeof source?.domain === 'string' ? source.domain.trim() : '';
      const title = typeof source?.title === 'string' ? source.title.trim() : '';
      const label = domain || title;
      if (label) {
        push({
          label,
          detail: title && title !== label ? title : undefined,
          url: safeExternalUrl(typeof source?.url === 'string' ? source.url : undefined),
        });
      }
    }
  }
  const rawSources = metadata.sources;
  if (Array.isArray(rawSources)) {
    for (const entry of rawSources) {
      if (typeof entry === 'string') push({ label: entry });
      else if (entry && typeof entry === 'object' && typeof (entry as { label?: unknown }).label === 'string') {
        const typed = entry as { label: string; detail?: unknown; url?: unknown };
        push({
          label: typed.label,
          detail: typeof typed.detail === 'string' ? typed.detail : undefined,
          url: safeExternalUrl(typeof typed.url === 'string' ? typed.url : undefined),
        });
      }
    }
  }
  return items;
}

function sortedTraceEvents(events: WorkspaceExecutionEvent[]): WorkspaceExecutionEvent[] {
  return [...events].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
}

function deriveTraceMetadata(
  trace: WorkspaceExecutionTrace | undefined,
  childTraces: WorkspaceExecutionTrace[],
  userObj: WorkspaceObject | undefined,
  assistantObj: WorkspaceObject | undefined,
): {
  runId?: string;
  modelLabel?: string;
  checkpointLabel?: string;
  runStatus: StackedTurnRunStatus;
  runStatusDetail?: string;
  executionStepsCount: number;
} {
  const combinedEvents = sortedTraceEvents([
    ...(trace?.events ?? []),
    ...childTraces.flatMap((child) => child.events ?? []),
  ]);
  const rootEvents = trace ? sortedTraceEvents(trace.events ?? []) : combinedEvents;
  const meta = { ...(userObj?.metadata_json ?? {}), ...(assistantObj?.metadata_json ?? {}) };
  const routingProvenance = meta.routing_provenance as { model?: unknown } | undefined;

  const modelEvent = [...rootEvents].reverse().find((ev) => ev.event_type === 'model_selected' && ev.agent_role === 'root' && ev.model)
    ?? [...combinedEvents].reverse().find((ev) => ev.event_type === 'model_selected' && ev.model);
  const rawModel = typeof routingProvenance?.model === 'string' && routingProvenance.model.trim()
    ? routingProvenance.model.trim()
    : typeof meta.model === 'string' && meta.model.trim()
      ? meta.model.trim()
      : modelEvent?.model ?? null;
  const modelLabel = rawModel ? friendlyModelName(rawModel) : undefined;

  const rawCkpt = meta.ckpt ?? meta.checkpoint_label;
  const runId = (typeof meta.run_id === 'string' && meta.run_id) || trace?.run_id;
  const branchName = typeof meta.branch === 'string' && meta.branch.trim() ? meta.branch.trim() : undefined;
  const checkpointLabel = typeof rawCkpt === 'string' && rawCkpt.trim()
    ? rawCkpt.trim()
    : branchName
      ? branchName
      : runId
        ? `#${runId.slice(-6)}`
        : assistantObj
          ? `v${assistantObj.revision}`
          : undefined;

  const rawRunStatus = typeof meta.run_status === 'string' ? meta.run_status.toLowerCase() : '';
  const hasApprovalReq = combinedEvents.some((ev) => ev.event_type === 'approval_requested');
  const lastApprovalIndex = combinedEvents.reduce(
    (acc, ev, idx) => (ev.event_type === 'approval_requested' ? idx : acc),
    -1,
  );
  const resolvedApproval = lastApprovalIndex >= 0 && combinedEvents
    .slice(lastApprovalIndex + 1)
    .some((ev) => ev.event_type === 'approval_granted' || ev.event_type === 'approval_rejected');
  const hasFailedEvent = rootEvents.some((ev) => ev.event_type === 'run_failed');
  const hasCancelledEvent = rootEvents.some((ev) => ev.event_type === 'run_cancelled');
  const hasCompletedEvent = rootEvents.some((ev) => ev.event_type === 'run_completed' || ev.event_type === 'response_generated');

  let runStatus: StackedTurnRunStatus;
  let runStatusDetail: string | undefined;
  if (rawRunStatus === 'failed' || rawRunStatus === 'error' || hasFailedEvent) {
    runStatus = 'failed';
    runStatusDetail = 'Failed';
  } else if (rawRunStatus === 'cancelled' || hasCancelledEvent) {
    runStatus = 'failed';
    runStatusDetail = 'Cancelled';
  } else if (rawRunStatus === 'waiting_for_approval' || (hasApprovalReq && !resolvedApproval)) {
    runStatus = 'waiting_approval';
    runStatusDetail = 'Waiting for approval';
  } else if (rawRunStatus === 'running' || rawRunStatus === 'cancellation_requested') {
    runStatus = 'running';
    runStatusDetail = rawRunStatus === 'cancellation_requested' ? 'Stopping…' : 'Running';
  } else if (assistantObj || hasCompletedEvent || rawRunStatus === 'completed') {
    runStatus = 'completed';
    runStatusDetail = 'Completed';
  } else {
    runStatus = 'running';
    runStatusDetail = 'Running';
  }

  const explicitStepCount = typeof meta.execution_step_count === 'number' ? meta.execution_step_count : undefined;
  const executionStepsCount = explicitStepCount ?? combinedEvents.length;

  return { runId, modelLabel, checkpointLabel, runStatus, runStatusDetail, executionStepsCount };
}

function pendingBodyForStatus(status: StackedTurnRunStatus, statusDetail?: string): string {
  if (status === 'waiting_approval') return 'Paused while waiting for tool approval in Chat.';
  if (status === 'failed') {
    return statusDetail === 'Cancelled'
      ? 'This turn was cancelled before completing.'
      : 'Execution ended before a final response was saved.';
  }
  return 'Kuractus is processing this request…';
}

export function mapWorkspaceGraphToBoard(graph: WorkspaceGraph) {
  const positions = graph.layout.layout?.positions ?? {};
  const densities = graph.layout.layout?.densities ?? {};
  const traces = graph.execution_traces ?? [];

  const objectById = new Map(graph.objects.map((object) => [object.id, object]));
  const traceByUserId = new Map<string, WorkspaceExecutionTrace>();
  const traceByResponseId = new Map<string, WorkspaceExecutionTrace>();
  const traceByRunId = new Map<string, WorkspaceExecutionTrace>();
  const childTracesByParent = new Map<string, WorkspaceExecutionTrace[]>();

  for (const trace of traces) {
    traceByRunId.set(trace.run_id, trace);
    if (trace.parent_run_id) {
      const list = childTracesByParent.get(trace.parent_run_id) ?? [];
      list.push(trace);
      childTracesByParent.set(trace.parent_run_id, list);
      continue;
    }
    if (trace.user_object_id) traceByUserId.set(trace.user_object_id, trace);
    if (trace.response_object_id) traceByResponseId.set(trace.response_object_id, trace);
  }
  for (const trace of traces) {
    if (trace.user_object_id && !traceByUserId.has(trace.user_object_id)) {
      traceByUserId.set(trace.user_object_id, trace);
    }
    if (trace.response_object_id && !traceByResponseId.has(trace.response_object_id)) {
      traceByResponseId.set(trace.response_object_id, trace);
    }
  }

  const pairedUserByAssistant = new Map<string, WorkspaceObject>();
  const pairedAssistantByUser = new Map<string, WorkspaceObject>();
  const consumedEdgeIds = new Set<string>();

  const claimPair = (userObj: WorkspaceObject | undefined, assistantObj: WorkspaceObject | undefined, edgeId?: string) => {
    if (!userObj || !assistantObj) return false;
    if (!isUserConversationTurn(userObj) || !isAssistantConversationTurn(assistantObj)) return false;
    if (pairedAssistantByUser.has(userObj.id) || pairedUserByAssistant.has(assistantObj.id)) return false;
    pairedAssistantByUser.set(userObj.id, assistantObj);
    pairedUserByAssistant.set(assistantObj.id, userObj);
    if (edgeId) consumedEdgeIds.add(edgeId);
    return true;
  };

  for (const edge of graph.edges) {
    if (edge.relation_type !== 'reply') continue;
    claimPair(objectById.get(edge.source_object_id), objectById.get(edge.target_object_id), edge.id);
  }

  for (const trace of traces) {
    if (trace.user_object_id && trace.response_object_id) {
      claimPair(objectById.get(trace.user_object_id), objectById.get(trace.response_object_id));
    }
  }

  const unpairedBySession = new Map<string, WorkspaceObject[]>();
  for (const object of graph.objects) {
    if (object.object_type !== 'conversation_turn' || !object.session_id) continue;
    if (pairedAssistantByUser.has(object.id) || pairedUserByAssistant.has(object.id)) continue;
    const list = unpairedBySession.get(object.session_id) ?? [];
    list.push(object);
    unpairedBySession.set(object.session_id, list);
  }
  for (const list of unpairedBySession.values()) {
    list.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    let pendingUser: WorkspaceObject | undefined;
    for (const object of list) {
      if (isUserConversationTurn(object)) {
        pendingUser = object;
      } else if (pendingUser && isAssistantConversationTurn(object)) {
        claimPair(pendingUser, object);
        pendingUser = undefined;
      } else {
        pendingUser = undefined;
      }
    }
  }

  const objectIdToCardId = new Map<string, string>();
  const nodes: AuraFlowNode[] = [];
  let slotIndex = 0;

  for (const object of graph.objects) {
    if (object.object_type === 'conversation_turn') {
      if (isUserConversationTurn(object)) {
        const pairedAssistant = pairedAssistantByUser.get(object.id);
        if (pairedAssistant) {
          // Rendered when iterating pairedAssistant (preserves assistant id as canonical turn card id).
          continue;
        }
        // Unpaired user turn (running / waiting_approval / failed before assistant turn exists)
        const cardId = object.id;
        objectIdToCardId.set(object.id, cardId);
        const trace = traceByUserId.get(object.id);
        const childTraces = trace ? childTracesByParent.get(trace.run_id) ?? [] : [];
        const traceInfo = deriveTraceMetadata(trace, childTraces, object, undefined);
        const body = pendingBodyForStatus(traceInfo.runStatus, traceInfo.runStatusDetail);
        const defaultPos = { x: 120 + (slotIndex % 3) * 450, y: 100 + Math.floor(slotIndex / 3) * 260 };
        slotIndex += 1;

        nodes.push({
          id: cardId,
          type: 'aura',
          position: positions[cardId] ?? defaultPos,
          data: {
            kind: 'turn',
            eyebrow: 'KURACTUS',
            title: object.title || 'Pending turn',
            body,
            summary: body,
            density: densities[cardId] ?? 'compact',
            accent: traceInfo.runStatus === 'failed' || traceInfo.runStatus === 'waiting_approval' ? 'amber' : 'purple',
            running: traceInfo.runStatus === 'running',
            layer: 'conversation',
            messageId: object.source_message_id ?? undefined,
            workspaceSessionId: object.session_id ?? undefined,
            workspaceObjectType: object.object_type,
            workspaceCreatedBy: object.created_by,
            workspaceMetadata: object.metadata_json,
            workspaceRevision: object.revision,
            userPrompt: object.content || object.title,
            userTitle: object.title,
            userExpanded: false,
            userObjectId: object.id,
            mergedSourceIds: [object.id],
            modelLabel: traceInfo.modelLabel,
            checkpointLabel: traceInfo.checkpointLabel,
            runId: traceInfo.runId,
            runStatus: traceInfo.runStatus,
            runStatusDetail: traceInfo.runStatusDetail,
            executionStepsCount: traceInfo.executionStepsCount,
            turnSources: [],
          },
        } as AuraFlowNode);
        continue;
      }

      // Assistant conversation_turn (paired with user turn or standalone assistant turn)
      const userObj = pairedUserByAssistant.get(object.id);
      const cardId = object.id;
      objectIdToCardId.set(object.id, cardId);
      if (userObj) objectIdToCardId.set(userObj.id, cardId);

      const metaRunId = typeof object.metadata_json?.run_id === 'string' ? object.metadata_json.run_id : undefined;
      const trace = (metaRunId ? traceByRunId.get(metaRunId) : undefined)
        ?? traceByResponseId.get(object.id)
        ?? (userObj ? traceByUserId.get(userObj.id) : undefined);
      const childTraces = trace ? childTracesByParent.get(trace.run_id) ?? [] : [];
      const traceInfo = deriveTraceMetadata(trace, childTraces, userObj, object);
      const presentation = extractResponsePresentation(object.content || '');
      const turnSources = extractTurnSources(object.metadata_json);
      const mergedSourceIds = userObj ? [userObj.id, object.id] : [object.id];
      const position = positions[cardId] ?? (userObj ? positions[userObj.id] : undefined)
        ?? { x: 120 + (slotIndex % 3) * 450, y: 100 + Math.floor(slotIndex / 3) * 260 };
      const density = densities[cardId] ?? (userObj ? densities[userObj.id] : undefined) ?? 'compact';
      slotIndex += 1;

      nodes.push({
        id: cardId,
        type: 'aura',
        position,
        data: {
          kind: 'turn',
          eyebrow: 'KURACTUS',
          title: object.title || 'Kuractus response',
          body: object.content || pendingBodyForStatus(traceInfo.runStatus, traceInfo.runStatusDetail),
          summary: presentation.prose ? presentation.prose.slice(0, 160) : object.content.slice(0, 160),
          density,
          accent: traceInfo.runStatus === 'failed' || traceInfo.runStatus === 'waiting_approval' ? 'amber' : 'purple',
          running: traceInfo.runStatus === 'running',
          layer: 'conversation',
          messageId: object.source_message_id ?? userObj?.source_message_id ?? undefined,
          userMessageId: userObj?.source_message_id ?? undefined,
          workspaceSessionId: object.session_id ?? userObj?.session_id ?? undefined,
          workspaceObjectType: object.object_type,
          workspaceCreatedBy: object.created_by,
          workspaceMetadata: object.metadata_json,
          workspaceRevision: object.revision,
          userPrompt: userObj ? (userObj.content || userObj.title) : undefined,
          userTitle: userObj?.title,
          userExpanded: false,
          userObjectId: userObj?.id,
          assistantObjectId: object.id,
          mergedSourceIds,
          modelLabel: traceInfo.modelLabel,
          checkpointLabel: traceInfo.checkpointLabel,
          runId: traceInfo.runId,
          runStatus: traceInfo.runStatus,
          runStatusDetail: traceInfo.runStatusDetail,
          codeSnippet: presentation.codeSnippet,
          tablePlaceholders: presentation.tables,
          turnSources,
          executionStepsCount: traceInfo.executionStepsCount,
        },
      } as AuraFlowNode);
      continue;
    }

    // Standalone workspace objects (manual_note, file_reference, research_*, context_bridge, context_set, study_*, conversation_branch)
    const researchObject = object.object_type.startsWith('research_');
    const studyCard = object.object_type === 'study_card';
    const kind = object.object_type === 'manual_note' ? 'note'
      : object.object_type === 'study_session' ? 'paper'
      : studyCard ? 'answer'
      : object.object_type === 'file_reference' ? 'file'
      : object.object_type === 'context_bridge' ? 'bridge'
        : object.object_type === 'context_set' ? 'merge'
          : object.object_type === 'research_source' || object.object_type === 'research_evidence' ? 'paper'
            : object.object_type === 'research_claim' ? 'answer'
              : object.object_type === 'conversation_branch' ? 'user' : 'answer';
    const verification = String(object.metadata_json.verification_status ?? '');
    const mergeItems = Array.isArray(object.metadata_json.source_titles)
      ? object.metadata_json.source_titles.filter((item): item is string => typeof item === 'string')
      : [];
    const rawBridgeOptions = object.metadata_json.bridge_options as Record<string, unknown> | undefined;
    const rawBridgeSections = object.metadata_json.bridge_sections as Record<string, unknown> | undefined;
    const position = positions[object.id] ?? { x: 120 + (slotIndex % 3) * 420, y: 100 + Math.floor(slotIndex / 3) * 230 };
    slotIndex += 1;

    nodes.push({
      id: object.id,
      type: 'aura',
      position,
      data: {
        kind,
        eyebrow: studyCard ? 'STUDY CARD' : researchObject ? object.object_type.replace(/_/g, ' ').toUpperCase() : object.object_type === 'conversation_branch' ? 'NEW BRANCH' : object.object_type === 'study_session' ? 'STUDY SESSION' : kind === 'user' ? 'USER' : kind === 'answer' ? 'Kuractus' : kind === 'note' ? 'MANUAL NOTE' : kind === 'bridge' ? 'CONTEXT BRIDGE' : 'SAVED CONTEXT SET',
        title: object.title || (kind === 'user' ? 'User turn' : 'Kuractus response'),
        body: object.content || (kind === 'merge' ? 'Selected objects remain individually inspectable. No summary was generated.' : object.object_type === 'conversation_branch' ? 'Saved branch point from an earlier version.' : object.object_type === 'study_session' ? 'Learning session linked to verified research.' : ''),
        summary: object.content ? object.content.slice(0, 160) : object.object_type === 'study_session' ? 'Learning session linked to verified research.' : undefined,
        density: densities[object.id] ?? 'compact',
        manual: object.created_by === 'user' && kind === 'note' && !studyCard,
        accent: studyCard ? 'cyan' : kind === 'note' ? 'amber' : kind === 'bridge' || kind === 'merge' ? 'cyan' : kind === 'user' ? 'slate' : researchObject && verification === 'verified' ? 'green' : researchObject ? 'cyan' : 'purple',
        layer: studyCard || kind === 'note' || kind === 'file' || kind === 'bridge' || kind === 'merge' || researchObject ? 'knowledge' : 'conversation',
        messageId: object.source_message_id ?? undefined,
        workspaceSessionId: object.session_id ?? undefined,
        workspaceObjectType: object.object_type,
        workspaceCreatedBy: object.created_by,
        workspaceMetadata: object.metadata_json,
        workspaceRevision: object.revision,
        sourceCount: typeof object.metadata_json.source_count === 'number' ? object.metadata_json.source_count : mergeItems.length,
        mergeItems,
        bridgeOptions: kind === 'bridge' ? {
          conclusions: typeof rawBridgeOptions?.conclusions === 'boolean' ? rawBridgeOptions.conclusions : true,
          observations: typeof rawBridgeOptions?.observations === 'boolean' ? rawBridgeOptions.observations : true,
          failed: typeof rawBridgeOptions?.failed === 'boolean' ? rawBridgeOptions.failed : false,
          artifacts: typeof rawBridgeOptions?.artifacts === 'boolean' ? rawBridgeOptions.artifacts : false,
          constraints: typeof rawBridgeOptions?.constraints === 'boolean' ? rawBridgeOptions.constraints : false,
          decisions: typeof rawBridgeOptions?.decisions === 'boolean' ? rawBridgeOptions.decisions : false,
        } : undefined,
        bridgeSections: kind === 'bridge' ? {
          conclusions: typeof rawBridgeSections?.conclusions === 'string' ? rawBridgeSections.conclusions : '',
          observations: typeof rawBridgeSections?.observations === 'string' ? rawBridgeSections.observations : '',
          failed: typeof rawBridgeSections?.failed === 'string' ? rawBridgeSections.failed : '',
          artifacts: typeof rawBridgeSections?.artifacts === 'string' ? rawBridgeSections.artifacts : '',
          constraints: typeof rawBridgeSections?.constraints === 'string' ? rawBridgeSections.constraints : '',
          decisions: typeof rawBridgeSections?.decisions === 'string' ? rawBridgeSections.decisions : '',
        } : undefined,
        bridgeNote: object.content,
      },
    } as AuraFlowNode);
  }

  const seenEdgeSignatures = new Set<string>();
  const edges: AuraFlowEdge[] = [];
  for (const edge of graph.edges) {
    if (consumedEdgeIds.has(edge.id)) continue;
    const source = objectIdToCardId.get(edge.source_object_id) ?? edge.source_object_id;
    const target = objectIdToCardId.get(edge.target_object_id) ?? edge.target_object_id;
    if (source === target) continue;
    const signature = `${source}\u0000${target}\u0000${edge.relation_type}\u0000${edge.edge_family}`;
    if (seenEdgeSignatures.has(signature)) continue;
    seenEdgeSignatures.add(signature);
    edges.push({
      id: edge.id,
      source,
      target,
      type: 'smart',
      data: {
        edgeKind: edge.relation_type === 'reply' ? 'reply' : edge.edge_family === 'context' ? 'context' : edge.edge_family === 'execution' ? 'execution' : 'semantic',
        workspaceCreatedBy: edge.created_by,
        relationType: edge.relation_type,
        edgeFamily: edge.edge_family,
        workspaceMetadata: edge.metadata_json,
      },
    });
  }

  const execution = projectExecutionGraph(traces, nodes);
  return {
    nodes,
    edges,
    executionNodes: execution.nodes,
    executionEdges: execution.edges,
    executionHistoryTruncated: graph.execution_history_truncated ?? false,
    executionTraces: traces,
    executionNextCursor: graph.execution_next_cursor ?? null,
  };
}

export function pairSeedBoardGraph(
  seedNodes: AuraFlowNode[],
  seedEdges: AuraFlowEdge[],
): { nodes: AuraFlowNode[]; edges: AuraFlowEdge[] } {
  const nodeById = new Map(seedNodes.map((node) => [node.id, node]));
  const pairedAnswerByUser = new Map<string, AuraFlowNode>();
  const pairedUserByAnswer = new Map<string, AuraFlowNode>();
  const consumedEdgeIds = new Set<string>();

  for (const edge of seedEdges) {
    const kind = edge.data?.edgeKind ?? 'reply';
    if (kind !== 'reply') continue;
    const source = nodeById.get(edge.source);
    const target = nodeById.get(edge.target);
    if (!source || !target) continue;
    if (source.data.kind !== 'user' || target.data.kind !== 'answer') continue;
    if (source.data.workspaceObjectType === 'conversation_branch' || source.id.startsWith('branch-')) continue;
    if (pairedAnswerByUser.has(source.id) || pairedUserByAnswer.has(target.id)) continue;
    pairedAnswerByUser.set(source.id, target);
    pairedUserByAnswer.set(target.id, source);
    consumedEdgeIds.add(edge.id);
  }

  const sourceIdToCardId = new Map<string, string>();
  const nodes: AuraFlowNode[] = [];

  for (const node of seedNodes) {
    if (pairedAnswerByUser.has(node.id)) continue;
    const pairedUser = pairedUserByAnswer.get(node.id);
    if (pairedUser) {
      sourceIdToCardId.set(node.id, node.id);
      sourceIdToCardId.set(pairedUser.id, node.id);
      const presentation = extractResponsePresentation(node.data.body);
      const branchLabel = node.data.branch && node.data.branch !== 'Root' ? `Branch ${node.data.branch}` : 'Root';
      const executionStepsCount = node.data.execution?.length ?? 0;
      nodes.push({
        ...node,
        position: { ...pairedUser.position },
        data: {
          ...node.data,
          kind: 'turn',
          userPrompt: pairedUser.data.body || pairedUser.data.title,
          userTitle: pairedUser.data.title,
          userExpanded: false,
          userObjectId: pairedUser.id,
          assistantObjectId: node.id,
          mergedSourceIds: [pairedUser.id, node.id],
          modelLabel: node.data.chip ?? node.data.eyebrow ?? 'Kuractus',
          checkpointLabel: branchLabel,
          runStatus: node.data.running ? 'running' : 'completed',
          runStatusDetail: node.data.running ? 'Running' : 'Completed',
          codeSnippet: presentation.codeSnippet,
          tablePlaceholders: presentation.tables,
          turnSources: extractTurnSources(node.data.workspaceMetadata),
          executionStepsCount,
        },
      });
      continue;
    }
    nodes.push({ ...node, data: { ...node.data } });
  }

  const edges: AuraFlowEdge[] = [];
  const seen = new Set<string>();
  for (const edge of seedEdges) {
    if (consumedEdgeIds.has(edge.id)) continue;
    const source = sourceIdToCardId.get(edge.source) ?? edge.source;
    const target = sourceIdToCardId.get(edge.target) ?? edge.target;
    if (source === target) continue;
    const edgeKind = edge.data?.edgeKind ?? 'reply';
    const sig = `${source}\u0000${target}\u0000${edgeKind}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    edges.push({
      ...edge,
      source,
      target,
      data: edge.data ? { ...edge.data } : edge.data,
    });
  }

  return { nodes, edges };
}

export function findBoardNodeByTargetId(nodes: AuraFlowNode[], targetId: string | null | undefined): AuraFlowNode | undefined {
  if (!targetId) return undefined;
  return nodes.find((node) => node.id === targetId)
    ?? nodes.find((node) =>
      node.data.userObjectId === targetId
      || node.data.assistantObjectId === targetId
      || node.data.mergedSourceIds?.includes(targetId),
    )
    ?? nodes.find((node) => node.data.messageId === targetId);
}
