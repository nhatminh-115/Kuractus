import type { Edge, Node } from '@xyflow/react';

export type WorkspaceMode = 'chat' | 'board' | 'split';
export type AuraWorkMode = 'auto' | 'research' | 'code' | 'write';
export type ContextScope = 'branch' | 'project' | 'selection' | 'library';
export type NodeDensity = 'collapsed' | 'compact' | 'full';

export interface ExecutionConstraints {
  local_only?: boolean;
  no_files?: boolean;
  no_code_changes?: boolean;
  approval_required?: boolean;
}

export type AuraNodeKind =
  | 'user'
  | 'answer'
  | 'turn'
  | 'note'
  | 'bridge'
  | 'merge'
  | 'execution-result'
  | 'paper'
  | 'file'
  | 'code-result'
  | 'execution';

export type StackedTurnRunStatus = 'running' | 'waiting_approval' | 'failed' | 'completed';

export interface StackedTurnSourceItem {
  label: string;
  detail?: string;
  url?: string;
}

export type LayerKey = 'conversation' | 'knowledge' | 'execution';

export interface ExecutionStep {
  id: string;
  label: string;
  detail?: string;
  status: 'done' | 'running' | 'queued' | 'failed';
  details?: Array<{ label: string; value: string }>;
  children?: ExecutionStep[];
  payload?: Record<string, any>;
}

export interface StackedTurnTablePlaceholder {
  title: string;
  columns: string[];
  rowCount: number;
}

export interface AuraNodeData extends Record<string, unknown> {
  kind: AuraNodeKind;
  branch?: 'Root' | 'A' | 'B' | 'C';
  eyebrow?: string;
  title: string;
  body: string;
  summary?: string;
  density: NodeDensity;
  manual?: boolean;
  sourceCount?: number;
  tokens?: string;
  accent?: 'cyan' | 'purple' | 'amber' | 'green' | 'slate';
  chip?: string;
  running?: boolean;
  messageId?: string;
  userMessageId?: string;
  workspaceObjectType?: string;
  workspaceCreatedBy?: string;
  workspaceMetadata?: Record<string, unknown>;
  workspaceRevision?: number;
  workspaceSaveFailed?: boolean;
  layer: LayerKey;
  from?: string;
  to?: string;
  userPrompt?: string;
  userTitle?: string;
  userExpanded?: boolean;
  userObjectId?: string;
  assistantObjectId?: string;
  mergedSourceIds?: string[];
  modelLabel?: string;
  checkpointLabel?: string;
  runId?: string;
  runStatus?: StackedTurnRunStatus;
  runStatusDetail?: string;
  codeSnippet?: string | null;
  tablePlaceholders?: StackedTurnTablePlaceholder[];
  turnSources?: StackedTurnSourceItem[];
  executionStepsCount?: number;
  hasParentTurn?: boolean;
  hasChildTurn?: boolean;
  bridgeOptions?: {
    conclusions: boolean;
    observations: boolean;
    failed: boolean;
    artifacts: boolean;
    constraints: boolean;
    decisions: boolean;
  };
  bridgeSections?: {
    conclusions: string;
    observations: string;
    failed: string;
    artifacts: string;
    constraints: string;
    decisions: string;
  };
  bridgeNote?: string;
  mergeItems?: string[];
  execution?: ExecutionStep[];
  onCycleDensity?: (id: string) => void;
  onBranch?: (id: string) => void;
  onToggleUserPrompt?: (id: string) => void;
  onInspectTurn?: (id: string) => void;
  onOpenExecutionSteps?: (id: string) => void;
  onOpenTurnInChat?: (id: string) => void;
  onChangeBody?: (id: string, body: string) => void;
  onChangeTitle?: (id: string, title: string) => void;
  onDeleteNote?: (id: string) => void;
  onOpenNoteInNotes?: (id: string) => void;
  onRetryWorkspaceSave?: (id: string) => void;
  onSetPrivacyPolicy?: (id: string, policy: RoutingPrivacy | null) => void;
  onBridgeApply?: (id: string) => void;
  onBridgeOption?: (id: string, key: 'conclusions' | 'observations' | 'failed' | 'artifacts' | 'constraints' | 'decisions', value: boolean) => void;
  onBridgeSection?: (id: string, key: 'conclusions' | 'observations' | 'failed' | 'artifacts' | 'constraints' | 'decisions', value: string) => void;
  onContinueMerge?: (id: string) => void;
  onUseWorkspaceContext?: (id: string) => void;
  workspaceSessionId?: string;
  onOpenBranch?: (sessionId: string) => void;
  onDeleteBranch?: (id: string) => void;
}

export type AuraFlowNode = Node<AuraNodeData>;
export type AuraFlowEdge = Edge<{
  edgeKind?: 'reply' | 'context' | 'semantic' | 'execution';
  activePath?: boolean;
  workspaceCreatedBy?: string;
  relationType?: string;
  edgeFamily?: WorkspaceEdge['edge_family'];
  contextOrigin?: 'selected' | 'linked';
  workspaceMetadata?: Record<string, unknown>;
  onDelete?: (id: string) => void;
}>;

export interface AIContextItem {
  id: string;
  kind: 'turn' | 'note' | 'paper' | 'claim' | 'code' | 'file';
  title: string;
  detail: string;
  tokens: number;
  included: boolean;
  nodeId?: string;
  fileContentAvailable?: boolean;
  fileContentIncluded?: boolean;
}

export interface ChatContextAttachment {
  object_id: string;
  text: string;
}

export interface AIProvenanceItem {
  id: string;
  label: string;
  detail: string;
  kind: 'source' | 'context' | 'artifact';
  nodeId?: string;
}

export interface WebSource {
  source_id: string;
  title: string;
  url: string;
  domain: string;
  snippet?: string;
  published_date?: string;
  retrieved_at: string;
  relevance?: number;
  provider: string;
  evidence: 'snippet' | 'fetched';
  requested_url?: string;
  text_length?: number;
  truncated?: boolean;
  alternate_ids?: string[];
  publication_source?: 'provider_estimate' | 'page_metadata';
  discovery_provider?: string;
  discovered_at?: string;
}

export interface ArtifactRef {
  id: string;
  kind: 'mini_app' | 'dashboard' | 'report' | 'document' | 'visualization';
  format: 'html' | 'markdown';
  title: string;
  project_name: string | null;
  revision: number;
  sha256: string;
  created_at: string;
  updated_at: string;
}

export interface ArtifactRecord extends ArtifactRef {
  content: string;
  sources: WebSource[];
}

export interface RichContent {
  sources: WebSource[];
  artifacts: ArtifactRef[];
  attachment_ids?: string[];
}

export type TaskPlanStepStatus = 'pending' | 'in_progress' | 'verified' | 'blocked';

export interface TaskPlanStep {
  index: number;
  action: string;
  check?: string;
  tool_backed?: boolean;
  status: TaskPlanStepStatus;
  finding?: string;
}

export interface TaskPlanState {
  intent?: string;
  skills?: string[];
  steps: TaskPlanStep[];
}

export interface ChatMessage {
  id?: string;
  runId?: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  rich_content?: RichContent | null;
  branch?: 'Root' | 'A' | 'B' | 'C';
  nodeId?: string;
  executionLabel?: string;
  execution?: ExecutionStep[];
  plan?: TaskPlanState;
  timestamp?: string;
  created_at?: string;
  specialist?: string;
  status?: string;
  routeLabel?: string;
  reasoningLabel?: string;
  contextTokens?: number;
  cachedPromptTokens?: number;
  cacheCreationTokens?: number;
  cacheHitPct?: number;
  memoryUpdates?: UserMemoryUpdateEvent[];
  projectMemoryUpdates?: ProjectMemoryUpdateEvent[];
  contextObjectIds?: string[];
  provenance?: AIProvenanceItem[];
  tool_calls?: any[];
  tool_call_id?: string;
  onCycleDensity?: (id: string) => void;
  onBranch?: (id: string) => void;
  onChangeBody?: (id: string, body: string) => void;
  onBridgeApply?: (id: string) => void;
  onBridgeOption?: (id: string, key: 'conclusions' | 'observations' | 'failed' | 'artifacts' | 'constraints' | 'decisions', value: boolean) => void;
  onContinueMerge?: (id: string) => void;
}

export interface ToastMessage {
  id: number;
  title: string;
  detail?: string;
}

// Backend Integration Types
export type ToolSupport = 'supported' | 'unsupported' | 'unknown';
export type ProviderKind = 'local' | 'cloud';
export type PrivacyStatus = 'local' | 'cloud' | 'airgap';

export interface ModelInfo {
  id: string;
  label: string;
  capabilities: string[];
  tool_support: ToolSupport;
  context_window?: number | null;
  reasoning_support?: 'instant' | 'low' | 'medium' | 'high' | 'max' | 'fixed_by_model' | 'unsupported' | 'unknown' | null;
  vision_support?: boolean | null;
  structured_output_support?: boolean | null;
}

export interface ProviderDiagnostic {
  failure_kind: string;
  category: string;
  status_code?: number | null;
  transport_error_type?: string | null;
  message: string;
}

export interface ProviderInfo {
  id: string;
  label: string;
  kind: ProviderKind;
  available: boolean;
  base_url: string;
  models: ModelInfo[];
  privacy_status: PrivacyStatus;
  diagnostic?: ProviderDiagnostic | null;
}

export interface ModelCatalog {
  providers: ProviderInfo[];
}

export interface ModelProbeResponse {
  provider_id: string;
  model_id: string;
  tool_support: ToolSupport;
  details: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  project_name?: string | null;
  created_at: string;
  updated_at: string;
}

export interface SessionDetail {
  id: string;
  title: string;
  project_name?: string | null;
  created_at: string;
  updated_at: string;
  messages: SessionMessage[];
  messages_next_cursor?: string | null;
}

export interface SessionExecutionState {
  session_id: string;
  run_id?: string | null;
  run_status?: string | null;
  client_turn_id?: string | null;
  approval?: ApprovalDetail | null;
}

export interface SessionMessage extends ChatMessage {
  run_id?: string;
  run_status?: string | null;
  execution_step_count?: number | null;
  context_manifest?: CompiledContextManifest;
  task_plan?: Record<string, unknown> | null;
  routing_provenance?: {
    provider?: string;
    model?: string;
    role?: string;
    reasoning_effort?: string;
    prompt_tokens?: number;
    cached_prompt_tokens?: number;
    cache_creation_tokens?: number;
  };
}

export interface WorkspaceObject {
  id: string;
  project_name: string | null;
  session_id?: string | null;
  source_message_id?: string | null;
  object_type: string;
  created_by: string;
  title: string;
  content: string;
  metadata_json: Record<string, unknown>;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceEdge {
  id: string;
  project_name: string;
  source_object_id: string;
  target_object_id: string;
  relation_type: string;
  edge_family: 'semantic' | 'context' | 'execution' | 'provenance';
  created_by: string;
  metadata_json: Record<string, unknown>;
  created_at: string;
}

export interface WorkspaceLayout {
  project_name: string;
  layout: Record<string, any>;
  revision: number;
  updated_at?: string | null;
}

export interface WorkspaceExecutionEvent {
  id: string;
  event_type: string;
  created_at: string;
  agent_role?: string | null;
  specialist?: string | null;
  provider?: string | null;
  model?: string | null;
  tool_name?: string | null;
  tool_call_id?: string | null;
  child_run_id?: string | null;
  status?: string | null;
  success?: boolean | null;
  error_category?: string | null;
  error_code?: string | null;
  failed_providers?: string[];
  risk_level?: string | null;
  step?: number | null;
  task_type?: string | null;
  profile_id?: string | null;
  profile_version?: number | null;
  winning_scope?: string | null;
  privacy?: string | null;
  fallback_policy?: string | null;
  selection_reason?: string | null;
  reasoning_policy?: string | null;
  reasoning_bounds?: { min?: string | null; max?: string | null } | null;
  selected_effort?: string | null;
  primary_provider?: string | null;
  selected_provider?: string | null;
  candidate_model?: string | null;
  privacy_boundary?: string | null;
  error_type?: string | null;
  proposed_provider?: string | null;
  proposed_model?: string | null;
  trigger_event_id?: string | null;
  automation_id?: string | null;
  automation_name?: string | null;
  context_objects?: Array<{
    object_id: string;
    object_type: string;
    selected_by_user: boolean;
    source_object_ids: string[];
    selected_sections?: Record<string, boolean | null> | null;
  }>;
  context_estimated_tokens?: number | null;
  context_privacy_requirement?: string | null;
}

export interface WorkspaceExecutionTrace {
  run_id: string;
  parent_run_id?: string | null;
  session_id: string;
  user_object_id?: string | null;
  response_object_id?: string | null;
  events: WorkspaceExecutionEvent[];
}

export interface CapabilityProviderMetadata {
  provider_id: string;
  name: string;
  version?: string | null;
  health: 'unknown' | 'healthy' | 'degraded' | 'unavailable' | 'disabled';
  health_checked_at?: string | null;
  enabled: boolean;
  capabilities: string[];
  capability_tools: Record<string, string[]>;
  declared_capability_tools: Record<string, string[]>;
  privacy_boundary: 'unknown' | 'local' | 'cloud' | 'mixed';
  network_requirement: 'unknown' | 'none' | 'local' | 'internet';
  data_touched?: string[] | null;
  permissions?: Array<'read' | 'write' | 'execute'> | null;
  approval_requirement: 'unknown' | 'per_tool_policy' | 'always';
}

export interface CapabilityProvidersResponse {
  providers: CapabilityProviderMetadata[];
}

export interface WorkspaceExecutionHistory {
  execution_traces: WorkspaceExecutionTrace[];
  execution_history_truncated: boolean;
  execution_next_cursor?: string | null;
}

export interface WorkspaceGraph {
  project_name: string;
  objects: WorkspaceObject[];
  edges: WorkspaceEdge[];
  layout: WorkspaceLayout;
  objects_next_cursor?: string | null;
  edges_next_cursor?: string | null;
  execution_traces?: WorkspaceExecutionTrace[];
  execution_history_truncated?: boolean;
  execution_next_cursor?: string | null;
}

export type CompactionStrategy = 'llm_structured' | 'extractive' | 'micro_tool_prune';

export interface ConversationContextStatus {
  availability: 'available' | 'active_run' | 'up_to_date' | 'too_short' | 'no_savings' | 'compacted';
  recent_turns: number;
  eligible_messages: number;
  retained_messages: number;
  estimated_tokens: number;
  compacted_messages: number;
  compacted_at: string | null;
  before_estimated_tokens: number | null;
  after_estimated_tokens: number | null;
  strategy?: CompactionStrategy;
}

export interface ChatResponse {
  run_id: string;
  session_id: string;
  status: 'running' | 'completed' | 'waiting_for_approval' | 'waiting_for_routing_confirmation' | 'failed' | 'cancelled';
  response?: string;
  approval_id?: string;
  routing_confirmation_id?: string;
  proposed_provider?: string;
  proposed_model?: string;
  user_message_id?: string;
  assistant_message_id?: string;
  rich_content?: RichContent | null;
  tool_results: any[];
}

export interface RoutingConfirmationDetail {
  id: string;
  root_run_id: string;
  execution_run_id: string;
  session_id: string;
  proposed_provider: string;
  proposed_model: string;
  status: 'pending' | 'approved' | 'rejected';
  decision_notes?: string | null;
  created_at: string;
  decided_at?: string | null;
}

export interface RoutingConfirmationDecisionResponse {
  confirmation_id: string;
  status: 'approved' | 'rejected';
  run_id: string;
  execution_status: string;
  final_response?: string | null;
  rich_content?: RichContent | null;
  next_routing_confirmation_id?: string | null;
  approval_id?: string | null;
}

export interface ApprovalDetail {
  id: string;
  run_id: string;
  session_id: string;
  tool_call_id?: string;
  tool_name: string;
  tool_input: Record<string, any>;
  risk_level: string;
  status: string;
  decision_notes?: string;
  created_at: string;
  decided_at?: string;
}

export interface ApprovalDecisionResponse {
  approval_id: string;
  status: string;
  run_id: string;
  execution_status: string;
  final_response?: string;
  rich_content?: RichContent | null;
}

export interface RunEvent {
  id: string;
  event_type: string;
  payload: Record<string, any>;
  created_at: string;
}

export interface WorkspaceNoteRecord {
  id: string;
  title: string;
  body: string;
  tags: string[];
  project_names: string[];
  pinned: boolean;
  privacy_policy?: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface StudySessionRecord {
  id: string;
  track_id: string;
  track_title: string;
  material_id?: string | null;
  material_project_name?: string | null;
  status: 'in_progress' | 'completed';
  reflection: string;
  started_at: string;
  completed_at?: string | null;
  revision: number;
}

export interface StudyCardRecord {
  id: string;
  session_id: string;
  question: string;
  answer: string;
  created_at: string;
  updated_at: string;
  review_count: number;
  reviewed_at?: string | null;
  next_review_at?: string | null;
  revision: number;
}

export type StudyCardRating = 'again' | 'remembered' | 'easy';

export type LibraryPrivacy = 'public' | 'internal' | 'confidential' | 'local_only';
export type LibraryStorageStatus = 'desktop' | 'requires_original' | 'browser_local';

export interface WorkspaceLibraryReferenceRecord {
  id: string;
  name: string;
  kind: 'HTML' | 'PDF' | 'DOCX' | 'XLSX' | 'PPTX' | 'EPUB' | 'RTF' | 'MD' | 'CSV' | 'TXT' | 'JSON' | 'IMAGE' | 'FILE';
  collection: 'Study' | 'Books' | 'Research' | 'Reference';
  detail: string;
  tags: string[];
  project_names: string[];
  size?: number | null;
  mime_type?: string | null;
  file_name?: string | null;
  privacy_policy?: LibraryPrivacy;
  storage_status?: LibraryStorageStatus;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceProjectRecord {
  id: string;
  name: string;
  subtitle: string;
  revision: number;
  created_at: string;
  updated_at: string;
  archived_at?: string | null;
}

export interface WorkspaceSearchResult {
  object_id: string;
  object_type: string;
  title: string;
  excerpt: string;
  project_name: string | null;
  created_by: string;
  verification_status?: string | null;
  related_object_id?: string | null;
  updated_at: string;
  source?: 'workspace' | 'connected-folder';
  connection_id?: string;
  connection_name?: string;
  relative_path?: string;
  size?: number;
  mime_type?: string;
}

export interface AutomationRecordResponse {
  id: string;
  revision: number;
  name: string;
  description: string;
  instruction: string;
  enabled: boolean;
  archived: boolean;
  scope: 'global' | 'project';
  project_name: string | null;
  interval_seconds: number;
  schedule: { mode: 'interval' | 'daily' | 'weekly'; local_time: string | null; weekdays: number[]; timezone: string };
  webhook_enabled: boolean;
  webhook_path: string | null;
  webhook_secret: string | null;
  last_run_at: string | null;
  next_run_at: string;
  created_at: string;
  updated_at: string;
  latest_execution: AutomationExecutionRecord | null;
}

export interface AutomationExecutionRecord {
  event_id: string;
  run_id: string;
  queued_at: string;
  status: string;
  retry_count: number;
  trigger_type?: 'schedule' | 'manual' | 'webhook' | 'retry';
  retry_of_event_id?: string | null;
}

export interface AutomationRunResponse {
  event_id: string;
  status: 'queued';
}

export interface CompiledContextObject {
  object_id: string;
  object_type: string;
  selected_by_user?: boolean;
  source_object_ids?: string[];
  selected_sections?: Record<string, boolean | null> | null;
}

export interface CompiledContextManifest {
  project_name?: string;
  objects?: CompiledContextObject[];
  version?: number;
  budget?: ContextBudgetManifest;
  candidate_count?: number;
  included_item_count?: number;
  excluded_item_count?: number;
  selected_item_ids?: string[];
  priority_classes?: Record<string, string[]>;
  scores?: Record<string, ContextScoreBreakdown>;
  transformations?: ContextTransformation[];
  exclusions?: ContextExclusion[];
  included_objects?: ContextIncludedItem[];
  estimated_tokens?: number;
  character_count?: number;
  privacy_requirement?: string | null;
  privacy_sources?: Array<{ object_id: string; privacy_policy: RoutingPrivacy }>;
  required_capabilities?: string[];
  required_tool_capabilities?: string[];
  resolved_tool_names?: string[];
  capability_requirements?: Record<string, boolean>;
}

export interface ContextBudgetManifest {
  model_context_window?: number | null;
  effective_context_window?: number;
  context_window_source?: 'model_metadata' | 'conservative_fallback';
  tokenizer?: string;
  system_tokens?: number;
  tool_tokens?: number;
  user_tokens?: number;
  conversation_tokens?: number;
  reserved_output_tokens?: number;
  safety_margin_tokens?: number;
  available_context_tokens?: number;
  estimated_context_tokens?: number;
  remaining_context_tokens?: number;
}

export interface ContextScoreBreakdown {
  relevance?: number | null;
  freshness?: number | null;
  authority?: number | null;
  utility?: number | null;
  weighted_total?: number;
  priority_class?: string;
}

export interface ContextIncludedItem {
  item_id: string;
  source_type: string;
  source_id?: string | null;
  object_id?: string | null;
  project_id?: string | null;
  priority_class?: string;
  estimated_tokens?: number;
  source_object_ids?: string[];
  selected_by_user?: boolean;
  selected_sections?: Record<string, boolean | null> | null;
}

export interface ContextExclusion {
  item_id: string;
  reason: string;
}

export interface ContextTransformation {
  item_id: string;
  transformation: string;
  original_tokens: number;
  final_tokens: number;
  provenance?: string[];
}

export interface WorkspaceContextPreview extends CompiledContextManifest {
  project_name: string;
  prompt_text: string;
  privacy_requirement?: RoutingPrivacy | null;
  privacy_sources?: Array<{ object_id: string; privacy_policy: RoutingPrivacy }>;
  required_capabilities?: string[];
  available_capabilities?: string[];
  missing_capabilities?: string[];
  requires_tools?: boolean;
  requires_vision?: boolean;
  requires_structured_output?: boolean;
  requires_long_context?: boolean;
}

export interface RunDetail {
  id: string;
  session_id: string;
  status: string;
  user_message: string;
  final_response?: string;
  error_message?: string;
  created_at: string;
  updated_at: string;
  events: RunEvent[];
}

export type RoutingPrivacy = 'public' | 'internal' | 'confidential' | 'local_only';
export type RoutingFallback = 'none' | 'same_provider_only' | 'local_only' | 'cloud_allowed' | 'ask_before_cloud';
export type ReasoningEffort = 'instant' | 'low' | 'medium' | 'high' | 'max';
export type ReasoningSelection = 'auto' | ReasoningEffort;
export type WinningScope = 'message' | 'session' | 'project' | 'default' | 'system' | 'draft';
export interface RoutingReasoningConfig {
  policy: 'fixed' | 'adaptive';
  effort: ReasoningEffort;
  min_effort?: ReasoningEffort | null;
  max_effort?: ReasoningEffort | null;
}
export interface RoutingRoute {
  model_override?: string | null;
  provider_override?: string | null;
  reasoning: RoutingReasoningConfig;
  privacy_policy?: RoutingPrivacy | null;
  fallback_policy?: RoutingFallback | null;
}
export interface RoutingProfile {
  id?: string | null;
  name: string;
  version: number;
  is_active: boolean;
  is_default: boolean;
  global_privacy_policy: RoutingPrivacy;
  global_fallback_policy: RoutingFallback;
  cost_preference: 'low' | 'normal';
  latency_preference: 'low' | 'normal';
  routes: Record<string, RoutingRoute>;
}
export interface EffectiveRouting {
  profile: RoutingProfile;
  winning_scope: WinningScope;
  session_id?: string | null;
  project_name?: string | null;
}
export interface RoutingDecision {
  provider: string;
  model: string;
  reason: string;
  reasoning_effort?: string | null;
  profile_id?: string | null;
  profile_name: string;
  profile_version: number;
  winning_scope: WinningScope;
  privacy: RoutingPrivacy;
  fallback: RoutingFallback;
  role: string;
  task_route?: string | null;
  warnings: string[];
}
export interface RoutingProfileValidation {
  valid: boolean;
  profile_id: string;
  errors: string[];
}
export interface RunRoutingDecision {
  run_id: string;
  parent_run_id?: string | null;
  snapshot: Record<string, any>;
  model_selection?: Record<string, any> | null;
  reasoning_selection?: Record<string, any> | null;
  context_manifest?: CompiledContextManifest | null;
  memory_ids_by_tier?: Partial<Record<'profile' | 'project' | 'semantic' | 'episode', string[]>>;
  memory_privacy_sources?: Array<{ memory_id: string; privacy_policy: RoutingPrivacy }>;
  fallback_events: Array<{ event_type: string; payload: Record<string, any> }>;
}

export interface MemoryItem {
  id: string;
  session_id?: string;
  memory_type: string;
  project_name?: string;
  key: string;
  content: string;
  confidence: number;
  is_active: boolean;
  supersedes_id?: string | null;
  superseded_by_id?: string | null;
  metadata_json?: Record<string, any>;
  created_at: string;
}

export interface ResearchInspectorData {
  run_id: string;
  child_run_id?: string;
  goal?: {
    goal_id?: string;
    user_query?: string;
    project_name?: string;
  };
  queries: Array<{
    query_id?: string;
    query_text: string;
    search_type?: string;
    iteration?: number;
    results_count?: number;
  }>;
  sources: Array<{
    source_id?: string;
    canonical_id: string;
    title: string;
    authors?: string[];
    year?: number;
    status?: string;
    metadata?: Record<string, any>;
  }>;
  inspected_source_ids: string[];
  evidence: Array<{
    evidence_id: string;
    source_id?: string;
    source_title?: string;
    source_locator?: string;
    extracted_text: string;
    confidence?: number;
  }>;
  claims: Array<{
    claim_id: string;
    claim_text: string;
    claim_type: string;
    evidence_ids?: string[];
  }>;
  status: string;
}

export interface SkillCapabilityOption {
  capability: string;
  provider_id: string;
  provider_name: string;
  tools: string[];
  privacy_boundary: string;
}

export interface SkillRecord {
  name: string;
  description: string;
  capabilities: string[];
  body: string;
  raw_markdown: string;
  enabled: boolean;
  source: 'builtin' | 'custom';
  editable: boolean;
  deletable: boolean;
  updated_at?: string | null;
}

export interface SkillsListResponse {
  skills: SkillRecord[];
  available_capabilities: SkillCapabilityOption[];
}

export interface SkillCreatePayload {
  name?: string;
  description?: string;
  capabilities?: string[];
  body?: string;
  enabled?: boolean;
  raw_markdown?: string;
}

export interface SkillUpdatePayload {
  description?: string;
  capabilities?: string[];
  body?: string;
  enabled?: boolean;
  raw_markdown?: string;
}

export type HookEvent = 'PreToolUse' | 'PostToolUse' | 'PreStop';
export type HookKind = 'builtin' | 'pattern_block' | 'command';
export type HookCustomKind = 'pattern_block' | 'command';

export interface HookRecord {
  id: string;
  name: string;
  description: string;
  event: HookEvent;
  kind: HookKind;
  tool_matcher: string;
  path_glob?: string | null;
  argument_regex?: string | null;
  block_message?: string | null;
  command?: string | null;
  timeout_seconds: number;
  enabled: boolean;
  source: 'builtin' | 'custom';
  editable: boolean;
  deletable: boolean;
}

export interface HooksListResponse {
  hooks: HookRecord[];
}

export interface HookCreatePayload {
  id?: string;
  name: string;
  description?: string;
  event: HookEvent;
  kind: HookCustomKind;
  tool_matcher?: string;
  path_glob?: string | null;
  argument_regex?: string | null;
  block_message?: string | null;
  command?: string | null;
  timeout_seconds?: number;
  enabled?: boolean;
}

export interface HookUpdatePayload {
  name?: string;
  description?: string;
  event?: HookEvent;
  kind?: HookCustomKind;
  tool_matcher?: string;
  path_glob?: string | null;
  argument_regex?: string | null;
  block_message?: string | null;
  command?: string | null;
  timeout_seconds?: number;
  enabled?: boolean;
}

export interface HookTestPayload {
  tool_name?: string;
  path?: string | null;
  arguments?: Record<string, any>;
  output?: string | null;
  result_success?: boolean;
  autonomous_task?: boolean;
  task_assessment?: Record<string, any>;
  step_number?: number;
  max_steps?: number;
  stop_hook_retries?: number;
}

export interface HookTestResult {
  hook_id: string;
  hook_name: string;
  event: HookEvent;
  matched: boolean;
  decision: 'allow' | 'block';
  action: string;
  message: string;
  modified_output?: string | null;
  duration_ms: number;
}

export type UserMemoryType = 'user' | 'feedback' | 'reference';

export interface UserMemoryRecord {
  name: string;
  memory_type: UserMemoryType;
  description: string;
  content: string;
  updated_at: string;
  raw_markdown?: string;
}

export interface UserMemoryListResponse {
  memories: UserMemoryRecord[];
  index_markdown: string;
  max_files: number;
}

export interface UserMemoryWritePayload {
  name: string;
  memory_type: UserMemoryType;
  description: string;
  content: string;
}

export interface UserMemoryUpdatePayload {
  memory_type?: UserMemoryType;
  description?: string;
  content?: string;
}

export interface UserMemoryWriteResponse extends UserMemoryRecord {
  action: 'created' | 'updated';
}

export interface UserMemoryUpdateEvent {
  action: 'created' | 'updated' | 'deleted';
  name: string;
  memory_type?: UserMemoryType;
  description?: string;
}

export type ProjectMemoryType = 'architecture' | 'decision' | 'convention' | 'status';

export interface ProjectMemoryRecord {
  name: string;
  memory_type: ProjectMemoryType;
  description: string;
  content: string;
  updated_at: string;
  raw_markdown?: string;
}

export interface ProjectMemoryListResponse {
  project_name: string;
  memories: ProjectMemoryRecord[];
  index_markdown: string;
  max_files: number;
}

export interface ProjectMemoryWritePayload {
  name: string;
  memory_type: ProjectMemoryType;
  description: string;
  content: string;
}

export interface ProjectMemoryUpdatePayload {
  memory_type?: ProjectMemoryType;
  description?: string;
  content?: string;
}

export interface ProjectMemoryWriteResponse extends ProjectMemoryRecord {
  action: 'created' | 'updated';
}

export interface ProjectMemoryUpdateEvent {
  action: 'created' | 'updated' | 'deleted';
  project_name?: string;
  name: string;
  memory_type?: ProjectMemoryType;
  description?: string;
}
