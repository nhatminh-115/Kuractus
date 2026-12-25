import {
  ArrowUp,
  Bot,
  Brain,
  ChevronRight,
  Cpu,
  GitBranch,
  Layers3,
  Paperclip,
  Plug,
  SlidersHorizontal,
  Sparkles,
  UserRound,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  AIContextItem,
  ApprovalDetail,
  ArtifactRef,
  ChatMessage,
  ExecutionConstraints,
  ExecutionStep,
  ModelCatalog,
  ReasoningEffort,
  ReasoningSelection,
  TaskPlanState,
} from '../../types';
import { ApprovalCard } from '../approvals/ApprovalCard';
import { AIContextPanel } from './AIContextPanel';
import { AIRunStrip } from './AIRunStrip';
import { ExecutionSidecar } from './ExecutionSidecar';
import { ExecutionLimitFields } from './ExecutionLimits';
import { LivePlanChecklist } from './LivePlanChecklist';
import { ResponseProvenance } from './ResponseProvenance';
import { CustomSelect } from '../ui/CustomSelect';
import { AnchoredPopover } from '../ui/AnchoredPopover';
import { friendlyModelName } from '../../lib/modelName';
import { mapRunEventsToExecutionSteps } from '../../lib/executionEvents';
import { api } from '../../services/api';
import type { LibraryItem } from '../../data/workspaceData';
import { RichMessage } from './rich/RichMessage';

const ArtifactPreview = lazy(() => import('./rich/ArtifactPreview'));

export interface ChatPaneProps {
  standalone?: boolean;
  compact?: boolean;
  projectName: string;
  threadTitle: string;
  sessionId?: string | null;
  responseAttachments?: ReadonlyMap<string, LibraryItem>;
  onOpenAttachment?: (item: LibraryItem) => void;
  messages: ChatMessage[];
  messagesNextCursor?: string | null;
  loadingOlderMessages?: boolean;
  onLoadOlderMessages?: () => Promise<void>;
  onMessagesChange: (updater: (messages: ChatMessage[]) => ChatMessage[]) => void;
  contextItems?: AIContextItem[];
  /** Selected live context stays usable before opening the Context object catalog. */
  initialContextObjectIds?: string[];
  initialContextFileContentIds?: string[];
  contextIsLive?: boolean;
  contextHasMore?: boolean;
  loadingOlderContext?: boolean;
  contextLoadError?: string | null;
  contextLoading?: boolean;
  onLoadOlderContext?: () => Promise<void>;
  onRetryContext?: () => void;
  focusedMessageId?: string | null;
  focusMessageRequestId?: number;
  onMessageFocus?: (message: ChatMessage) => void;
  onInspectMessage?: (message: ChatMessage) => void;
  onBranchFromMessage?: (message: ChatMessage) => void;
  onContextObjectFocus?: (nodeId: string) => void;
  onAttachRequest?: () => void;
  onSendMessage?: (text: string, contextObjectIds?: string[], constraints?: ExecutionConstraints, contextFileContentIds?: string[], modelOverride?: string | null, reasoningOverride?: ReasoningSelection | null) => Promise<void>;
  onCancelRun?: () => Promise<boolean>;
  /** Called when user clicks "Start live chat" from a demo thread. */
  onStartLiveChat?: (text: string, contextObjectIds?: string[], constraints?: ExecutionConstraints, contextFileContentIds?: string[], modelOverride?: string | null, reasoningOverride?: ReasoningSelection | null) => Promise<void>;
  modelCatalog?: ModelCatalog;
  selectedModel?: string | null;
  selectedReasoning?: ReasoningSelection | null;
  onSelectModel?: (model: string | null) => void;
  onSelectReasoning?: (reasoning: ReasoningSelection) => void;
  onConnectProvider?: () => void;
  onContextObjectIdsChange?: (objectIds: string[]) => void;
  onContextFileContentIdsChange?: (objectIds: string[]) => void;
  onContextPanelOpenChange?: (open: boolean) => void;
  currentApproval?: ApprovalDetail | null;
  livePlan?: TaskPlanState;
  runInProgress?: boolean;
  runCancellationRequested?: boolean;
  runConnection?: 'reconnecting' | 'disconnected' | null;
  onReconnectRun?: () => Promise<void>;
  onRuntimeSettings?: () => void;
  onApprovalDecision?: (
    decision: 'approved' | 'rejected' | 'edited',
    notes?: string,
    editedInput?: Record<string, any>
  ) => Promise<void>;
  isLiveThread?: boolean;
}

interface OpenExecution {
  title: string;
  steps: ExecutionStep[];
}

type RunPhase = 'preparing' | 'context' | 'synthesizing';

function mockExecution(): ExecutionStep[] {
  return [
    { id: 'model', label: 'Apply conversation choices', detail: 'Selected model and reasoning', status: 'done' },
    { id: 'context', label: 'Assemble context manifest', detail: 'Thread + linked project objects', status: 'done' },
    { id: 'retrieve', label: 'Retrieve supporting evidence', detail: 'Workspace-local evidence', status: 'done' },
    { id: 'synthesize', label: 'Synthesize response', detail: 'Operational trace only', status: 'done' },
  ];
}

function mockAnswer(prompt: string, includedCount: number) {
  return `Đây là phản hồi minh họa trong demo thread. ${includedCount} object context đang được giữ lại. Prompt hiện tại là “${prompt}”.`;
}

export function ChatPane({
  standalone = false,
  compact = false,
  projectName,
  threadTitle,
  sessionId,
  responseAttachments,
  onOpenAttachment,
  messages,
  messagesNextCursor,
  loadingOlderMessages = false,
  onLoadOlderMessages,
  onMessagesChange,
  contextItems: suppliedContext,
  initialContextObjectIds,
  initialContextFileContentIds,
  contextIsLive = false,
  contextHasMore = false,
  loadingOlderContext = false,
  contextLoadError = null,
  contextLoading = false,
  onLoadOlderContext,
  onRetryContext,
  focusedMessageId,
  focusMessageRequestId = 0,
  onMessageFocus,
  onInspectMessage,
  onBranchFromMessage,
  onContextObjectFocus,
  onAttachRequest,
  onSendMessage,
  onCancelRun,
  onStartLiveChat,
  onContextObjectIdsChange,
  onContextFileContentIdsChange,
  onContextPanelOpenChange,
  currentApproval,
  livePlan,
  runInProgress = false,
  runCancellationRequested = false,
  runConnection,
  onReconnectRun,
  onRuntimeSettings,
  onApprovalDecision,
  isLiveThread = true,
  modelCatalog = { providers: [] },
  selectedModel = null,
  selectedReasoning = 'auto',
  onSelectModel,
  onSelectReasoning,
  onConnectProvider,
}: ChatPaneProps) {
  const [openExecution, setOpenExecution] = useState<OpenExecution | null>(null);
  const executionLoadSeq = useRef(0);
  const closeExecution = useCallback(() => {
    executionLoadSeq.current += 1;
    setOpenExecution(null);
  }, []);
  const openMessageExecution = useCallback(async (message: ChatMessage) => {
    const title = message.executionLabel ?? 'Execution';
    if (message.execution && message.execution.length > 0) {
      executionLoadSeq.current += 1;
      setOpenExecution({ title, steps: message.execution });
      return;
    }
    if (!message.runId) return;
    const loadSeq = executionLoadSeq.current + 1;
    executionLoadSeq.current = loadSeq;
    setOpenExecution({
      title,
      steps: [{
        id: 'loading-steps',
        label: 'Loading execution steps',
        detail: 'Fetching saved run trace…',
        status: 'running',
      }],
    });
    try {
      const detail = await api.fetchRunDetails(message.runId);
      if (executionLoadSeq.current !== loadSeq) return;
      const events = detail?.events ?? [];
      const steps: ExecutionStep[] = events.length > 0
        ? mapRunEventsToExecutionSteps(events)
        : [{
            id: 'step-terminal',
            label: message.status === 'Failed' ? 'Run failed' : message.status === 'Cancelled' ? 'Run cancelled' : 'Run completed',
            detail: detail?.error_message ?? 'No execution events recorded',
            status: message.status === 'Failed' ? 'failed' : 'done',
          }];
      onMessagesChange((items) => items.map((item) => (
        (message.id && item.id === message.id)
        || (item.runId && item.runId === message.runId && item.role === 'assistant')
          ? { ...item, execution: steps }
          : item
      )));
      setOpenExecution({ title, steps });
    } catch (error) {
      if (executionLoadSeq.current !== loadSeq) return;
      setOpenExecution({
        title,
        steps: [{
          id: 'execution-load-error',
          label: 'Could not load execution steps',
          detail: error instanceof Error ? error.message : 'Saved run trace is unavailable.',
          status: 'failed',
        }],
      });
    }
  }, [onMessagesChange]);
  const [openArtifact, setOpenArtifact] = useState<{ sessionId: string; artifact: ArtifactRef } | null>(null);
  const inspectArtifact = useCallback((artifact: ArtifactRef) => {
    if (sessionId) setOpenArtifact({ sessionId, artifact });
  }, [sessionId]);
  const closeArtifact = useCallback(() => setOpenArtifact(null), []);
  const [draft, setDraft] = useState('');
  const [constraints, setConstraints] = useState<ExecutionConstraints>({});
  const [contextItems, setContextItems] = useState<AIContextItem[]>(() => (suppliedContext ?? []).map((item) => ({ ...item })));
  const [composerPopup, setComposerPopup] = useState<'context' | 'limits' | 'model' | 'reasoning' | null>(null);
  const contextOpen = composerPopup === 'context';
  const contextTrigger = useRef<HTMLButtonElement>(null);
  const limitsTrigger = useRef<HTMLButtonElement>(null);
  const composerId = useId();
  const [messageMenu, setMessageMenu] = useState<{ message: ChatMessage; x: number; y: number } | null>(null);
  const [runPhase, setRunPhase] = useState<RunPhase | null>(null);
  const [stoppingRun, setStoppingRun] = useState(false);
  const timersRef = useRef<number[]>([]);
  const messageRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const sendingLiveTurn = useRef(false);

  useEffect(() => {
    if (!messageMenu) return;
    const close = () => setMessageMenu(null);
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKeyDown);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', onKeyDown); };
  }, [messageMenu]);

  useEffect(() => {
    setContextItems((suppliedContext ?? []).map((item) => ({ ...item })));
  }, [suppliedContext]);

  useEffect(() => {
    if (!runPhase && !runInProgress && stoppingRun) setStoppingRun(false);
  }, [runInProgress, runPhase, stoppingRun]);

  useEffect(() => {
    setComposerPopup(null);
  }, [threadTitle]);

  useEffect(() => {
    onContextPanelOpenChange?.(contextOpen);
  }, [contextOpen, onContextPanelOpenChange]);

  const includedContext = useMemo(() => contextItems.filter((item) => item.included), [contextItems]);
  const contextTokens = useMemo(() => includedContext.reduce((sum, item) => sum + item.tokens, 0), [includedContext]);
  const initialSelectedContextIds = [...new Set([
    ...(initialContextObjectIds ?? []),
    ...(initialContextFileContentIds ?? []),
  ])];
  const selectedContextCount = isLiveThread && contextItems.length === 0 && initialContextObjectIds !== undefined
    ? initialSelectedContextIds.length
    : includedContext.length;
  const limitsCount = Object.values(constraints).filter(Boolean).length;
  const fileAccessBlocked = Boolean(constraints.no_files && includedContext.some((item) => item.fileContentIncluded));
  const modelProviders = Array.isArray(modelCatalog?.providers) ? modelCatalog.providers : [];
  const availableModels = modelProviders.filter((provider) => provider.available && Array.isArray(provider.models)).flatMap((provider) => provider.models.map((model) => ({
    value: `${provider.id}:${model.id}`,
    label: `${friendlyModelName(model.label || model.id)} · ${provider.label}`,
    description: `${provider.kind === 'local' ? 'On this device' : 'Cloud model'}${model.context_window ? ` · ${Math.round(model.context_window / 1000)}k context` : ''}`,
    disabled: false,
  })));
  const [selectedProviderId, ...modelParts] = selectedModel?.split(':') ?? [];
  const selectedModelId = modelParts.join(':');
  const selectedModelInfo = selectedProviderId && selectedModelId
    ? modelProviders.find((provider) => provider.id === selectedProviderId)?.models?.find((model) => model.id === selectedModelId)
    : undefined;
  const modelOptions = [
    { value: '', label: 'Automatic', description: 'Choose automatically for this conversation' },
    ...availableModels,
    ...(selectedModel && !availableModels.some((option) => option.value === selectedModel)
      ? [{ value: selectedModel, label: `${friendlyModelName(selectedModelId ?? 'Saved model')} · unavailable`, description: 'This saved model is not currently available', disabled: true }]
      : []),
  ];
  const reasoningUnavailable = selectedModelInfo?.reasoning_support === 'fixed_by_model'
    || selectedModelInfo?.reasoning_support === 'unsupported'
    || !selectedModelInfo
    || selectedModelInfo.reasoning_support === 'unknown';
  const reasoningCeiling = selectedModelInfo?.reasoning_support;
  // DeepSeek exposes a real no-thinking mode through thinking: disabled.
  // Other providers do not share this wire contract, so do not advertise Instant for them.
  const reasoningEfforts: readonly ReasoningEffort[] = selectedProviderId === 'deepseek'
    ? ['instant', 'low', 'medium', 'high', 'max']
    : ['low', 'medium', 'high', 'max'];
  const supportedReasoning = reasoningCeiling && reasoningEfforts.includes(reasoningCeiling as ReasoningEffort)
    ? reasoningEfforts.slice(0, reasoningEfforts.indexOf(reasoningCeiling as ReasoningEffort) + 1)
    : [];
  const reasoningOptions = [
    { value: 'auto', label: 'Auto', description: selectedModel ? 'Use the selected model’s default reasoning' : 'Use the default reasoning setting' },
    ...supportedReasoning.map((value) => ({
      value,
      label: value[0].toUpperCase() + value.slice(1),
      description: value === 'instant'
        ? 'Disable DeepSeek thinking for the fastest response'
        : value === 'max' ? 'Use maximum reasoning effort' : `Use ${value} reasoning effort`,
    })),
  ];

  const clearRunTimers = useCallback(() => {
    timersRef.current.forEach((timer) => window.clearTimeout(timer));
    timersRef.current = [];
  }, []);

  const stopRun = useCallback(() => {
    if (isLiveThread) {
      if (!onCancelRun || stoppingRun) return;
      setStoppingRun(true);
      void onCancelRun().then(() => setStoppingRun(false)).catch(() => setStoppingRun(false));
      return;
    }
    clearRunTimers();
    setRunPhase(null);
  }, [clearRunTimers, isLiveThread, onCancelRun, stoppingRun]);

  useEffect(() => () => clearRunTimers(), [clearRunTimers]);

  useEffect(() => {
    if (!focusedMessageId) return;
    messageRefs.current[focusedMessageId]?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  }, [focusedMessageId, focusMessageRequestId, messages]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpenExecution(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const submit = useCallback(async () => {
    const prompt = draft.trim();
    if (!prompt || runPhase || runInProgress) return;
    if (constraints.no_files && includedContext.some((item) => item.fileContentIncluded)) return;

    if (onSendMessage && isLiveThread) {
      if (sendingLiveTurn.current) return;
      sendingLiveTurn.current = true;
      setDraft('');
      setComposerPopup(null);
      setRunPhase('preparing');
      try {
        await onSendMessage(
          prompt,
          includedContext.map((item) => item.nodeId).filter((id): id is string => Boolean(id)),
          Object.keys(constraints).length ? constraints : undefined,
          includedContext.filter((item) => item.fileContentIncluded).map((item) => item.nodeId).filter((id): id is string => Boolean(id)),
          selectedModel,
          selectedReasoning,
        );
      } finally {
        sendingLiveTurn.current = false;
        setRunPhase(null);
        setStoppingRun(false);
      }
      return;
    }

    // Demo threads (isLiveThread=false) fall through to mock path.
    // The "Start live chat" CTA button is the ONLY way to invoke onStartLiveChat.
    const nonce = Date.now();
    const userMessage: ChatMessage = {
      id: `runtime-user-${nonce}`,
      role: 'user',
      branch: 'Root',
      nodeId: `runtime-user-node-${nonce}`,
      content: prompt,
      timestamp: 'now',
      status: 'Sent',
    };

    onMessagesChange((current) => [...current, userMessage]);
    setDraft('');
    setComposerPopup(null);
    setRunPhase('preparing');

    timersRef.current = [
      window.setTimeout(() => setRunPhase('context'), 420),
      window.setTimeout(() => setRunPhase('synthesizing'), 900),
      window.setTimeout(() => {
        const provenance = includedContext.slice(0, 4).map((item) => ({
          id: `prov-${item.id}-${nonce}`,
          label: item.title,
          detail: item.detail,
          kind: item.kind === 'code' ? ('artifact' as const) : ('context' as const),
          nodeId: item.nodeId,
        }));
        const assistant: ChatMessage = {
          id: `runtime-aura-${nonce}`,
          role: 'assistant',
          branch: 'Root',
          nodeId: `runtime-aura-node-${nonce}`,
          content: mockAnswer(prompt, includedContext.length),
          executionLabel: 'Demo response · 4 steps',
          execution: mockExecution(),
          timestamp: 'now',
          specialist: 'Demo assistant',
          status: `${includedContext.length} context objects retained`,
          contextTokens,
          provenance,
        };
        onMessagesChange((current) => [...current, assistant]);
        setRunPhase(null);
        timersRef.current = [];
      }, 1550),
    ];
  }, [constraints, contextTokens, draft, includedContext, isLiveThread, onMessagesChange, onSendMessage, runInProgress, runPhase, selectedModel, selectedReasoning]);


  return (
    <div className={`chat-pane ${compact ? 'chat-pane--compact' : ''}`}>
      <div className="chat-thread">
        <div className="chat-thread__intro">
          <div className="chat-thread__intro-icon"><Sparkles size={16} /></div>
          <div>
            <span>{projectName}</span>
            <h2>{threadTitle}</h2>
          </div>
        </div>

        <div className="branch-divider"><span>Conversation thread</span></div>

        {isLiveThread && messagesNextCursor ? (
          <button
            className="load-older-messages"
            type="button"
            disabled={loadingOlderMessages}
            onClick={() => { void onLoadOlderMessages?.(); }}
          >
            {loadingOlderMessages ? 'Loading older messages…' : 'Load older messages'}
          </button>
        ) : null}

        {!isLiveThread ? (
          <div className="chat-demo-banner">
            <Sparkles size={13} />
            <span>This is a <strong>demo thread</strong>. Replies shown here are illustrative and were not sent to the backend.</span>
            {onStartLiveChat ? (
              <button
                className="demo-start-live-button"
                type="button"
                onClick={() => { void onStartLiveChat(draft.trim(), [], constraints, undefined, selectedModel, selectedReasoning); }}
              >
                Start live chat
              </button>
            ) : null}
          </div>
        ) : null}

        {messages.length === 0 ? (
          <div className="chat-empty-thread">
            <Sparkles size={20} />
            <strong>{standalone ? 'Start a conversation' : 'New project chat'}</strong>
            <span>{standalone ? 'Send a message to get started.' : 'This thread starts clean. Project files, notes and explicit context can still be attached without inheriting another chat.'}</span>
          </div>
        ) : null}

        {messages.map((message) => {
          const isUser = message.role === 'user';
          return (
            <div
              ref={(element) => { if (message.id) messageRefs.current[message.id] = element; }}
              key={message.id || `msg-${message.content.slice(0, 10)}`}
              className={`chat-message chat-message--${message.role} ${focusedMessageId === message.id ? 'is-focused' : ''}`}
              onClick={() => onMessageFocus?.(message)}
              onContextMenu={(event) => {
                if (!onInspectMessage) return;
                event.preventDefault();
                setMessageMenu({ message, x: Math.min(event.clientX, window.innerWidth - 230), y: Math.min(event.clientY, window.innerHeight - 70) });
              }}
            >
              <div className="chat-message__meta">
                <span className="chat-message__identity">
                  <span className="chat-message__avatar">{isUser ? <UserRound size={12} /> : <Bot size={12} />}</span>
                  <span>
                    <strong>{isUser ? 'You' : 'Kuractus'}</strong>
                    {!isUser && message.specialist ? <small>{message.specialist}</small> : null}
                  </span>
                </span>
                <span className="chat-message__meta-right">
                  {message.branch && message.branch !== 'Root' ? <small>Branch {message.branch}</small> : null}
                  {message.timestamp ? <time>{message.timestamp}</time> : null}
                </span>
              </div>

              {isUser ? (
                <div className="chat-message__bubble chat-message__bubble--user">
                  <p>{message.content}</p>
                </div>
              ) : (
                <>
                  {message.plan?.steps?.length ? (
                    <LivePlanChecklist
                      plan={message.plan}
                      runActive={message.status === 'Streaming'}
                    />
                  ) : null}
                  <div className="chat-message__editorial">
                    <RichMessage
                      content={message.content}
                      richContent={message.rich_content}
                      streaming={message.status === 'Streaming'}
                      attachments={responseAttachments}
                      attachmentIds={message.rich_content?.attachment_ids ?? message.contextObjectIds}
                      onOpenAttachment={onOpenAttachment}
                      onOpenArtifact={sessionId ? inspectArtifact : undefined}
                    />
                  </div>
                </>
              )}

              {!isUser ? (
                <ResponseProvenance
                  route={message.routeLabel ?? (message.specialist ? `${message.specialist} · Adaptive` : undefined)}
                  reasoning={message.reasoningLabel}
                  contextTokens={message.contextTokens}
                  cachedPromptTokens={message.cachedPromptTokens}
                  cacheHitPct={message.cacheHitPct}
                  memoryUpdates={message.memoryUpdates}
                  projectMemoryUpdates={message.projectMemoryUpdates}
                  items={message.provenance}
                  onFocusObject={onContextObjectFocus}
                />
              ) : null}

              <div className="chat-message__status-row">
                {message.status ? <span>{message.status}</span> : null}
                {message.contextObjectIds?.length ? <span>{message.contextObjectIds.length} selected context object{message.contextObjectIds.length === 1 ? '' : 's'}</span> : null}
                {message.role === 'assistant' ? (
                  <div className="chat-message__footer">
                    {message.executionLabel && (message.execution?.length || message.runId) ? (
                      <button
                        className="execution-chip"
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          void openMessageExecution(message);
                        }}
                      >
                        {message.execution?.some((step) => step.status === 'running') ? <span className="running-dot" /> : <Sparkles size={12} />}
                        <span>{message.executionLabel}</span>
                        <ChevronRight size={12} />
                      </button>
                    ) : null}
                    {onBranchFromMessage && message.id ? <button
                      className="message-action"
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onBranchFromMessage?.(message);
                      }}
                    >
                      <GitBranch size={12} /> Branch from here
                    </button> : null}
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}

        {messageMenu ? <div className="chat-message-context-menu" role="menu" style={{ left: messageMenu.x, top: messageMenu.y }} onPointerDown={(event) => event.stopPropagation()}>
          <button type="button" role="menuitem" onClick={(event) => { event.stopPropagation(); const message = messageMenu.message; setMessageMenu(null); onInspectMessage?.(message); }}>Inspect input, context &amp; run</button>
          {onBranchFromMessage && messageMenu.message.id ? <button type="button" role="menuitem" onClick={(event) => { event.stopPropagation(); const message = messageMenu.message; setMessageMenu(null); onBranchFromMessage(message); }}>Branch from here</button> : null}
        </div> : null}

        {runInProgress && livePlan?.steps?.length && !messages.some((m) => m.role === 'assistant' && m.status === 'Streaming' && m.plan?.steps?.length) ? (
          <div className="chat-message chat-message--assistant chat-message--live-plan">
            <LivePlanChecklist plan={livePlan} runActive />
          </div>
        ) : null}

        {currentApproval ? (
          <ApprovalCard
            approval={currentApproval}
            onDecision={onApprovalDecision || (async () => {})}
          />
        ) : null}
      </div>

      <div className="chat-composer-wrap">
        {runPhase || runInProgress ? <AIRunStrip phase={runPhase ?? 'preparing'} specialist="Preparing response" onStop={isLiveThread ? onCancelRun ? stopRun : undefined : stopRun} stopping={stoppingRun} stopRequested={runCancellationRequested} /> : null}
        {runConnection ? (
          <div className="chat-connection-status" role="status">
            <span>{runConnection === 'reconnecting' ? 'Reconnecting to this turn…' : 'Connection interrupted. Reconnect to check this turn.'}</span>
            {runConnection === 'disconnected' && onReconnectRun ? <button type="button" className="secondary-button" onClick={() => void onReconnectRun()}>Reconnect</button> : null}
            {runConnection === 'disconnected' && onRuntimeSettings ? <button type="button" className="desktop-text-button" onClick={onRuntimeSettings}>Desktop settings</button> : null}
          </div>
        ) : null}
        <div className="chat-composer chat-composer--ai">
          {contextOpen ? (
            <AnchoredPopover anchor={contextTrigger} id={`${composerId}-context`} label="Context" width={374} maxHeight={344} className="composer-context-popover" onDismiss={() => setComposerPopup(null)}>
              <AIContextPanel
                items={contextItems}
                contextIsLive={contextIsLive}
                standalone={standalone}
                sessionId={isLiveThread ? sessionId : null}
                runActive={Boolean(runPhase || runInProgress || currentApproval)}
                selectedCount={selectedContextCount}
                hasMore={contextHasMore}
                loading={contextLoading}
                loadingOlder={loadingOlderContext}
                loadError={contextLoadError}
                onLoadOlder={onLoadOlderContext}
                onRetry={onRetryContext}
                onToggleItem={(id) => {
                  const selected = contextItems.find((item) => item.id === id);
                  const willInclude = selected ? !selected.included : false;
                  const next = contextItems.map((item) => item.id === id
                    ? { ...item, included: willInclude, fileContentIncluded: willInclude ? item.fileContentIncluded : false }
                    : item);
                  setContextItems(next);
                  if (contextIsLive) {
                    onContextObjectIdsChange?.(next.filter((item) => item.included).map((item) => item.nodeId).filter((nodeId): nodeId is string => Boolean(nodeId)));
                    onContextFileContentIdsChange?.(next.filter((item) => item.fileContentIncluded).map((item) => item.nodeId).filter((nodeId): nodeId is string => Boolean(nodeId)));
                  }
                }}
                onToggleFileContent={(id, include) => {
                  const next = contextItems.map((item) => item.nodeId === id
                    ? { ...item, included: include || item.included, fileContentIncluded: include }
                    : item);
                  setContextItems(next);
                  if (contextIsLive) {
                    onContextObjectIdsChange?.(next.filter((item) => item.included).map((item) => item.nodeId).filter((nodeId): nodeId is string => Boolean(nodeId)));
                    onContextFileContentIdsChange?.(next.filter((item) => item.fileContentIncluded).map((item) => item.nodeId).filter((nodeId): nodeId is string => Boolean(nodeId)));
                  }
                }}
                onFocusItem={(nodeId) => {
                  setComposerPopup(null);
                  onContextObjectFocus?.(nodeId);
                }}
                onClose={() => { setComposerPopup(null); contextTrigger.current?.focus({ preventScroll: true }); }}
              />
            </AnchoredPopover>
          ) : null}
          {composerPopup === 'limits' ? (
            <AnchoredPopover anchor={limitsTrigger} id={`${composerId}-limits`} label="Run limits" width={290} maxHeight={250} className="composer-limits-popover" onDismiss={() => setComposerPopup(null)}>
              <strong>Run limits</strong>
              <ExecutionLimitFields value={constraints} onChange={setConstraints} />
            </AnchoredPopover>
          ) : null}

          <div className="chat-composer__input-row">
            {onAttachRequest ? <button className="icon-button composer-attach" type="button" aria-label="Attach project object" title="Attach project file or object" onClick={onAttachRequest}><Paperclip size={17} /></button> : null}
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void submit();
                }
              }}
              aria-label="Message"
              placeholder="Ask Kuractus in this chat…"
              rows={2}
            />
            <button className="send-button" type="button" onClick={() => void submit()} aria-label="Send" title="Send message" disabled={!draft.trim() || Boolean(runPhase || runInProgress) || fileAccessBlocked}>
              <ArrowUp size={17} />
            </button>
          </div>

          <div className="chat-composer__toolbar" role="group" aria-label="Message settings">
            <div className="chat-composer__tools">
              <button ref={contextTrigger} className="composer-tool" type="button" aria-label="Message context" aria-haspopup="dialog" aria-expanded={contextOpen} aria-controls={contextOpen ? `${composerId}-context` : undefined} title={`Context · ${selectedContextCount} included`} onClick={() => setComposerPopup(contextOpen ? null : 'context')}>
                <Layers3 size={15} /><span className="composer-tool__label">Context</span>{selectedContextCount ? <small aria-hidden="true">{selectedContextCount}</small> : null}
              </button>
              {isLiveThread ? <button ref={limitsTrigger} className="composer-tool" type="button" aria-label="Run limits" aria-haspopup="dialog" aria-expanded={composerPopup === 'limits'} aria-controls={composerPopup === 'limits' ? `${composerId}-limits` : undefined} title={limitsCount ? `Run limits · ${limitsCount} active` : 'Run limits'} onClick={() => setComposerPopup(composerPopup === 'limits' ? null : 'limits')}>
                <SlidersHorizontal size={15} /><span className="composer-tool__label">Run limits</span>{limitsCount ? <small aria-hidden="true">{limitsCount}</small> : null}
              </button> : null}
            </div>
            <div className="chat-composer__models">
              {!availableModels.length && onConnectProvider ? <button className="composer-tool composer-tool--provider" type="button" title="Connect provider" aria-label="Connect provider" onClick={() => { setComposerPopup(null); onConnectProvider(); }}><Plug size={15} /><span className="composer-tool__label">Connect provider</span></button> : null}
              <CustomSelect
                className="composer-model-select"
                value={selectedModel ?? ''}
                options={modelOptions}
                onChange={(value) => onSelectModel?.(value || null)}
                ariaLabel="Conversation model"
                label="Model"
                icon={<Cpu size={15} />}
                anchored={{ open: composerPopup === 'model', onOpenChange: (open) => setComposerPopup(open ? 'model' : null) }}
                title="Choose a model for this conversation"
              />
              <CustomSelect
                className="composer-reasoning-select"
                value={selectedReasoning ?? ''}
                options={reasoningOptions}
                onChange={(value) => onSelectReasoning?.(value as ReasoningSelection)}
                ariaLabel="Conversation reasoning"
                label="Reasoning"
                icon={<Brain size={15} />}
                anchored={{ open: composerPopup === 'reasoning', onOpenChange: (open) => setComposerPopup(open ? 'reasoning' : null) }}
                title={reasoningUnavailable ? 'Choose a model with reasoning controls to set an effort.' : 'Choose reasoning effort for this conversation'}
              />
            </div>
          </div>
          {fileAccessBlocked ? (
            <p className="composer-constraint-warning" role="status">Remove the selected file text to send with file access blocked.</p>
          ) : null}
        </div>
      </div>

      {openExecution ? <ExecutionSidecar title={openExecution.title} steps={openExecution.steps} onClose={closeExecution} /> : null}
      {openArtifact && openArtifact.sessionId === sessionId ? (
        <Suspense fallback={<aside className="artifact-preview" role="status"><p>Loading artifact…</p></aside>}>
          <ArtifactPreview key={sessionId + '/' + openArtifact.artifact.id} requested={openArtifact.artifact} sessionId={sessionId} onClose={closeArtifact} />
        </Suspense>
      ) : null}
    </div>
  );
}
