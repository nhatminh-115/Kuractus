import { Handle, Position, type NodeProps } from '@xyflow/react';
import { StackedTurnNode } from './StackedTurnNode';
import type { PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowRight,
  BookOpenText,
  Bot,
  GitBranch,
  Check,
  ChevronRight,
  Code2,
  ExternalLink,
  FileText,
  GitMerge,
  Link2,
  Maximize2,
  MessageSquareText,
  Minimize2,
  Network,
  NotebookPen,
  Pencil,
  Rows3,
  Sparkles,
  SquareTerminal,
  Trash2,
  UserRound,
} from 'lucide-react';
import type { AuraFlowNode, AuraNodeData, NodeDensity, RoutingPrivacy } from '../../types';


function updateGlow(event: ReactPointerEvent<HTMLDivElement>) {
  const rect = event.currentTarget.getBoundingClientRect();
  event.currentTarget.style.setProperty('--glow-x', `${event.clientX - rect.left}px`);
  event.currentTarget.style.setProperty('--glow-y', `${event.clientY - rect.top}px`);
}

function safeResearchSourceUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

const densityIcons: Record<NodeDensity, typeof Minimize2> = {
  collapsed: Rows3,
  compact: Maximize2,
  full: Minimize2,
};

function kindIcon(kind: AuraNodeData['kind']) {
  switch (kind) {
    case 'user':
      return UserRound;
    case 'answer':
      return Sparkles;
    case 'note':
      return NotebookPen;
    case 'bridge':
      return Link2;
    case 'merge':
      return GitMerge;
    case 'paper':
      return BookOpenText;
    case 'code-result':
      return Code2;
    case 'execution-result':
      return SquareTerminal;
    case 'execution':
      return Network;
    default:
      return FileText;
  }
}

export function AuraNodeCard({ id, data, selected }: NodeProps<AuraFlowNode>) {
  if (data.kind === 'turn') {
    return <StackedTurnNode id={id} data={data} selected={selected} />;
  }

  const Icon = kindIcon(data.kind);
  const DensityIcon = densityIcons[data.density];
  const isExecution = data.kind === 'execution';
  const displayText = data.density === 'collapsed' ? data.summary ?? data.body : data.density === 'compact' ? data.summary ?? data.body : data.body;
  const researchMetadata = data.workspaceMetadata ?? {};
  const sourceUrl = data.workspaceObjectType === 'research_source' ? safeResearchSourceUrl(researchMetadata.url) : null;
  const researchDetails = data.workspaceObjectType === 'research_source'
    ? [
        typeof researchMetadata.canonical_id === 'string' ? researchMetadata.canonical_id : null,
        typeof researchMetadata.year === 'number' ? String(researchMetadata.year) : null,
        Array.isArray(researchMetadata.authors) && researchMetadata.authors.every((author) => typeof author === 'string')
          ? researchMetadata.authors.join(', ') : null,
      ].filter((value): value is string => Boolean(value))
    : data.workspaceObjectType === 'research_evidence'
      ? [
          typeof researchMetadata.source_locator === 'string' ? researchMetadata.source_locator : null,
          typeof researchMetadata.confidence === 'number' ? `${Math.round(researchMetadata.confidence * 100)}% confidence` : null,
        ].filter((value): value is string => Boolean(value))
      : [];

  return (
    <div
      onPointerMove={updateGlow}
      onDoubleClick={(event) => {
        if (data.kind === 'note' && data.density !== 'full') {
          event.stopPropagation();
          data.onCycleDensity?.(id);
        }
      }}
      className={`aura-node glow-surface aura-node--${data.kind} aura-node--${data.accent ?? 'slate'} aura-node--${data.density} ${selected ? 'is-selected' : ''} ${data.running ? 'is-running' : ''}`}
    >
      <Handle id="target-left" type="target" position={Position.Left} className="aura-handle aura-handle--target" />
      <Handle id="source-left" type="source" position={Position.Left} className="aura-handle aura-handle--source" />
      <Handle id="target-right" type="target" position={Position.Right} className="aura-handle aura-handle--target" />
      <Handle id="source-right" type="source" position={Position.Right} className="aura-handle aura-handle--source" />
      <Handle id="target-top" type="target" position={Position.Top} className="aura-handle aura-handle--target" />
      <Handle id="source-top" type="source" position={Position.Top} className="aura-handle aura-handle--source" />
      <Handle id="target-bottom" type="target" position={Position.Bottom} className="aura-handle aura-handle--target" />
      <Handle id="source-bottom" type="source" position={Position.Bottom} className="aura-handle aura-handle--source" />

      <div className="aura-node__topline">
        <div className="aura-node__eyebrow">
          <span className="aura-node__icon"><Icon size={isExecution ? 11 : 13} /></span>
          <span>{data.eyebrow ?? data.kind.toUpperCase()}</span>
          {data.manual ? <span className="manual-tag">Manual</span> : null}
          {data.running ? <span className="node-running-dot" /> : null}
        </div>
        {isExecution ? null : (
          <button
            className="node-density nodrag nopan"
            type="button"
            title={`Current density: ${data.density}`}
            onClick={(event) => {
              event.stopPropagation();
              data.onCycleDensity?.(id);
            }}
          >
            <DensityIcon size={12} />
          </button>
        )}
      </div>

      {data.kind === 'note' && data.density === 'full' ? (
        <input
          className="note-title-input--board nodrag nopan"
          value={data.title}
          onChange={(event) => data.onChangeTitle?.(id, event.target.value)}
          aria-label="Note title"
          placeholder="Untitled note"
        />
      ) : (
        <h3 className="aura-node__title">{data.title}</h3>
      )}

      {data.kind === 'bridge' && data.density === 'full' ? (
        <BridgeBody id={id} data={data} />
      ) : data.kind === 'merge' && data.density === 'full' ? (
        <MergeBody id={id} data={data} />
      ) : data.kind === 'note' && data.density === 'full' ? (
        <textarea
          className="note-editor nodrag nopan"
          value={data.body}
          onChange={(event) => data.onChangeBody?.(id, event.target.value)}
          aria-label="Edit manual note"
          placeholder="Write your note…"
        />
      ) : (
        <p className="aura-node__body">{displayText || (data.kind === 'note' ? 'Empty note · click Edit or double-click' : '')}</p>
      )}

      {(data.workspaceObjectType === 'manual_note' || data.workspaceObjectType === 'context_bridge') && data.density === 'full' ? (
        <label className="workspace-privacy-control nodrag nopan">
          <span>Privacy</span>
          <select
            aria-label="Privacy classification"
            value={
              typeof researchMetadata.privacy_policy === 'string'
                ? researchMetadata.privacy_policy
                : ''
            }
            onChange={(event) => data.onSetPrivacyPolicy?.(id, event.target.value ? event.target.value as RoutingPrivacy : null)}
          >
            <option value="">Inherit global</option>
            <option value="public">Public</option>
            <option value="internal">Internal</option>
            <option value="confidential">Confidential</option>
            <option value="local_only">Local only</option>
            {typeof researchMetadata.privacy_policy === 'string'
              && !['public', 'internal', 'confidential', 'local_only'].includes(researchMetadata.privacy_policy)
              ? <option value={researchMetadata.privacy_policy} disabled>Unsupported: {researchMetadata.privacy_policy}</option>
              : null}
          </select>
        </label>
      ) : null}

      {data.workspaceSaveFailed && data.onRetryWorkspaceSave ? (
        <div className="workspace-save-warning nodrag nopan" aria-live="polite">
          <span>Unsaved changes</span>
          <button type="button" aria-label="Retry save" onClick={() => data.onRetryWorkspaceSave?.(id)}>
            Retry save
          </button>
        </div>
      ) : null}

      {researchDetails.length ? (
        <small className="research-node-meta">{researchDetails.join(' · ')}</small>
      ) : null}

      {data.chip ? (
        <div className="node-execution-chip">
          <Bot size={11} />
          <span>{data.chip}</span>
        </div>
      ) : null}

      {data.kind === 'note' ? (
        <div className="aura-node__actions nodrag nopan">
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              data.onCycleDensity?.(id);
            }}
          >
            {data.density === 'full' ? <><Check size={11} /> Done</> : <><Pencil size={11} /> Edit</>}
          </button>
          {data.onOpenNoteInNotes ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                data.onOpenNoteInNotes?.(id);
              }}
            >
              <NotebookPen size={11} /> Open in Notes
            </button>
          ) : null}
          {data.onDeleteNote ? (
            <button
              type="button"
              className="aura-node__action-danger"
              aria-label={`Delete note: ${data.title || 'Untitled note'}`}
              onClick={(event) => {
                event.stopPropagation();
                data.onDeleteNote?.(id);
              }}
            >
              <Trash2 size={11} /> Delete
            </button>
          ) : null}
        </div>
      ) : null}
      {data.onBranch && (data.kind === 'answer' || data.workspaceObjectType === 'conversation_turn') ? (
        <div className="aura-node__actions nodrag nopan">
          <button type="button" onClick={() => data.onBranch?.(id)}>
            <GitBranch size={11} /> Branch from here
          </button>
        </div>
      ) : null}

      {data.workspaceObjectType === 'conversation_branch' ? (
        <div className="aura-node__actions nodrag nopan">
          {data.workspaceSessionId && data.onOpenBranch ? <button type="button" onClick={() => data.onOpenBranch?.(data.workspaceSessionId!)}><GitBranch size={11} /> Open branch conversation</button> : null}
          {data.onDeleteBranch ? <button type="button" onClick={() => data.onDeleteBranch?.(id)}>Delete branch</button> : null}
        </div>
      ) : null}
      {data.workspaceObjectType === 'context_set' && data.onUseWorkspaceContext ? (
        <div className="aura-node__actions nodrag nopan">
          <button type="button" onClick={() => data.onUseWorkspaceContext?.(id)}>
            Use in Chat
          </button>
        </div>
      ) : null}
      {sourceUrl ? (
        <div className="aura-node__actions nodrag nopan">
          <a
            className="aura-node__source-link"
            href={sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open source: ${data.title}`}
            onClick={(event) => event.stopPropagation()}
          >
            <ExternalLink size={11} /> Open source
          </a>
        </div>
      ) : null}
    </div>
  );
}

function BridgeBody({ id, data }: { id: string; data: AuraNodeData }) {
  const options = data.bridgeOptions ?? {
    conclusions: true,
    observations: true,
    failed: false,
    artifacts: false,
    constraints: false,
    decisions: false,
  };

  return (
    <div className="bridge-body">
      <div className="bridge-route">
        <span>{data.from ?? 'Branch A'}</span>
        <ArrowRight size={13} />
        <span>{data.to ?? 'Branch B'}</span>
      </div>
      <div className="bridge-checks nodrag nopan">
        {([
          ['conclusions', 'Conclusions'],
          ['observations', 'Important observations'],
          ['failed', 'Failed attempts'],
          ['artifacts', 'Artifacts'],
          ['constraints', 'Constraints'],
          ['decisions', 'Decisions'],
        ] as const).map(([key, label]) => (
          <label key={key}>
            <input
              type="checkbox"
              checked={options[key]}
              onChange={(event) => data.onBridgeOption?.(id, key, event.target.checked)}
            />
            <span className="custom-check">{options[key] ? <Check size={10} /> : null}</span>
            <span>{label}</span>
          </label>
        ))}
      </div>
      <div className="bridge-sections nodrag nopan">
        {([
          ['conclusions', 'Conclusions'],
          ['observations', 'Important observations'],
          ['failed', 'Failed attempts'],
          ['artifacts', 'Artifacts'],
          ['constraints', 'Constraints'],
          ['decisions', 'Decisions'],
        ] as const).map(([key, label]) => options[key] ? (
          <label className="bridge-section" key={key}>
            <span>{label}</span>
            <textarea
              className="note-editor"
              value={data.bridgeSections?.[key] ?? ''}
              onChange={(event) => data.onBridgeSection?.(id, key, event.target.value)}
              aria-label={`Context Bridge ${label}`}
              placeholder={`Add selected ${label.toLowerCase()}…`}
            />
          </label>
        ) : null)}
      </div>
      <div className="bridge-note">
        <span>User note</span>
        <textarea
          className="note-editor nodrag nopan"
          value={data.bridgeNote ?? ''}
          onChange={(event) => data.onChangeBody?.(id, event.target.value)}
          aria-label="Edit context bridge handoff note"
          placeholder="Add a handoff note…"
        />
      </div>
      {data.onUseWorkspaceContext ? (
        <button className="node-primary-action nodrag nopan" type="button" onClick={() => data.onUseWorkspaceContext?.(id)}>
          Use in Chat <ChevronRight size={12} />
        </button>
      ) : data.onBridgeApply ? (
        <button className="node-primary-action nodrag nopan" type="button" onClick={() => data.onBridgeApply?.(id)}>
          Apply to Branch C <ChevronRight size={12} />
        </button>
      ) : null}
    </div>
  );
}

function MergeBody({ id, data }: { id: string; data: AuraNodeData }) {
  return (
    <div className="merge-body">
      <div className="merge-count">{data.sourceCount ?? data.mergeItems?.length ?? 0} sources</div>
      <div className="merge-items">
        {(data.mergeItems ?? []).map((item) => (
          <div key={item}>
            <MessageSquareText size={11} />
            <span>{item}</span>
          </div>
        ))}
      </div>
      <button className="node-primary-action nodrag nopan" type="button" onClick={() => data.onContinueMerge?.(id)}>
        Continue from merged context <ChevronRight size={12} />
      </button>
    </div>
  );
}
