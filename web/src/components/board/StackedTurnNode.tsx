import { useEffect, useRef } from 'react';
import { Handle, Position, useUpdateNodeInternals } from '@xyflow/react';
import { ChevronDown, ChevronRight, ExternalLink, Eye, GitBranch, Maximize2, MessageSquare, Minimize2, Table2 } from 'lucide-react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { AuraFlowNode, NodeDensity, StackedTurnRunStatus } from '../../types';
import { safeExternalUrl } from '../../lib/safeUrl';
import { KuractusMark } from '../layout/KuractusMark';
import { extractResponsePresentation } from './turnCards';

const markdownPlugins = [remarkGfm];

function buildTurnMarkdownComponents(allowTables: boolean): Components {
  return {
    a({ href, children }) {
      const safeHref = safeExternalUrl(href);
      return safeHref ? (
        <a href={safeHref} target="_blank" rel="noreferrer" className="turn-md__link nodrag nopan" onClick={(event) => event.stopPropagation()}>
          {children}
        </a>
      ) : <span>{children}</span>;
    },
    p({ children }) {
      return <p className="kuractus-sheet__paragraph select-text">{children}</p>;
    },
    img({ alt }) {
      return <span>{alt || '[image]'}</span>;
    },
    hr() {
      return allowTables ? <hr /> : null;
    },
    table({ children }) {
      if (!allowTables) return null;
      return (
        <div className="rich-table-wrap turn-md__table-wrap nodrag nopan nowheel">
          <table>{children}</table>
        </div>
      );
    },
  };
}

const compactMarkdownComponents = buildTurnMarkdownComponents(false);
const fullMarkdownComponents = buildTurnMarkdownComponents(true);

const densityLabels: Record<NodeDensity, string> = {
  collapsed: 'Compact bar',
  compact: 'Compact card',
  full: 'Expanded detail',
};

const statusLabels: Record<StackedTurnRunStatus, string> = {
  running: 'Running',
  waiting_approval: 'Waiting for approval',
  failed: 'Failed',
  completed: 'Completed',
};

interface StackedTurnNodeProps {
  id: string;
  data: AuraFlowNode['data'];
  selected?: boolean;
}

export function StackedTurnNode({ id, data, selected = false }: StackedTurnNodeProps) {
  const updateNodeInternals = useUpdateNodeInternals();
  const expanded = Boolean(data.userExpanded);
  const hasUserPrompt = Boolean(data.userPrompt && data.userPrompt.trim().length > 0);
  const runStatus = data.runStatus ?? (data.running ? 'running' : 'completed');
  const statusText = data.runStatusDetail ?? statusLabels[runStatus];
  const showStatusBadge = runStatus !== 'completed' || data.checkpointLabel || data.modelLabel;

  const prevLayoutRef = useRef<{ expanded: boolean; density: NodeDensity } | null>(null);

  useEffect(() => {
    const prev = prevLayoutRef.current;
    prevLayoutRef.current = { expanded, density: data.density };
    if (!prev || (prev.expanded === expanded && prev.density === data.density)) return;
    if (typeof window === 'undefined' || typeof window.DOMMatrixReadOnly !== 'function') return;
    updateNodeInternals(id);
    const frame = window.requestAnimationFrame(() => updateNodeInternals(id));
    const timer = window.setTimeout(() => updateNodeInternals(id), 280);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [expanded, data.density, id, updateNodeInternals]);

  const presentation = extractResponsePresentation(data.body || '');
  const bodyTrimmed = (data.body || '').trim();
  const titleTrimmed = (data.title || '').trim();
  const showHeadline = Boolean(titleTrimmed) && !bodyTrimmed.startsWith(titleTrimmed) && titleTrimmed !== 'Kuractus response';
  const tables = data.tablePlaceholders?.length ? data.tablePlaceholders : presentation.tables;
  const visibleParagraphs = data.density === 'collapsed'
    ? presentation.paragraphs.slice(0, 1)
    : presentation.paragraphs.slice(0, 2);
  const compactMarkdown = visibleParagraphs.join('\n\n') || (tables.length ? '' : presentation.prose || bodyTrimmed);

  const stepsCount = data.executionStepsCount ?? data.execution?.length ?? 0;
  const sources = data.turnSources ?? [];

  return (
    <article
      className={`turn-node turn-node--${data.density} ${selected ? 'is-selected' : ''} ${runStatus === 'running' ? 'is-running' : ''}`}
      data-kind="turn"
    >
      <Handle id="target-left" type="target" position={Position.Left} className="aura-handle aura-handle--target turn-node__handle-side" />
      <Handle id="source-left" type="source" position={Position.Left} className="aura-handle aura-handle--source turn-node__handle-side" />
      <Handle id="target-right" type="target" position={Position.Right} className="aura-handle aura-handle--target turn-node__handle-side" />
      <Handle id="source-right" type="source" position={Position.Right} className="aura-handle aura-handle--source turn-node__handle-side" />
      <Handle id="target-top" type="target" position={Position.Top} className="aura-handle aura-handle--target" />
      <Handle id="source-top" type="source" position={Position.Top} className="aura-handle aura-handle--source" />
      <Handle id="target-bottom" type="target" position={Position.Bottom} className="aura-handle aura-handle--target" />
      <Handle id="source-bottom" type="source" position={Position.Bottom} className="aura-handle aura-handle--source" />

      {data.hasParentTurn ? <span className="port-dot port-dot--left" aria-hidden="true" /> : null}
      {data.hasChildTurn ? <span className="port-dot port-dot--right" aria-hidden="true" /> : null}

      {hasUserPrompt ? (
        <div className="user-tray" data-testid={`user-tray-${id}`}>
          <button
            type="button"
            className="user-tray__trigger nodrag nopan"
            aria-expanded={expanded}
            aria-label={expanded ? 'Collapse user prompt' : 'Expand user prompt'}
            title={expanded ? 'Collapse user prompt' : 'Expand user prompt'}
            onClick={(event) => {
              event.stopPropagation();
              data.onToggleUserPrompt?.(id);
            }}
          >
            <span className="user-tray__header-copy">
              <span className="user-tray__label">USER:</span>
              <span className={`user-preview-line ${expanded ? 'is-hidden' : ''}`}>
                {data.userPrompt}
              </span>
            </span>
            <span className="user-tray__chevron-wrap">
              <ChevronDown size={15} className={`chevron-icon ${expanded ? 'rotated' : ''}`} />
            </span>
          </button>

          <div className={`user-expand-grid ${expanded ? 'open' : ''}`}>
            <div className="user-expand-inner">
              <p className="user-tray__full-prompt select-text">
                {data.userPrompt}
              </p>
            </div>
          </div>
        </div>
      ) : null}

      <div className="kuractus-sheet">
        <div className="kuractus-sheet__header">
          <div className="kuractus-sheet__identity">
            <KuractusMark size={14} className="kuractus-sheet__mark" />
            <span className="kuractus-sheet__brand">KURACTUS</span>
            <span className={`turn-status-pill turn-status-pill--${runStatus}`}>
              {statusText}
            </span>
          </div>

          <div className="kuractus-sheet__meta">
            {showStatusBadge ? (
              <span className="kuractus-sheet__meta-copy">
                {data.modelLabel ? <span>{data.modelLabel}</span> : null}
                {data.modelLabel && data.checkpointLabel ? <span aria-hidden="true"> · </span> : null}
                {data.checkpointLabel ? <span>{data.checkpointLabel}</span> : null}
              </span>
            ) : null}
            {data.onCycleDensity ? (
              <button
                type="button"
                className="node-density nodrag nopan"
                title={`Current density: ${data.density}`}
                aria-label={`Density ${densityLabels[data.density]}`}
                onClick={(event) => {
                  event.stopPropagation();
                  data.onCycleDensity?.(id);
                }}
              >
                {data.density === 'full' ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              </button>
            ) : null}
          </div>
        </div>

        <div className="kuractus-sheet__body">
          {showHeadline ? <h3 className="aura-node__title kuractus-sheet__title">{data.title}</h3> : null}
          {data.density === 'full' ? (
            bodyTrimmed ? (
              <div className="kuractus-sheet__markdown kuractus-sheet__markdown--full nodrag nopan nowheel select-text">
                <Markdown
                  remarkPlugins={markdownPlugins}
                  urlTransform={(uri) => safeExternalUrl(uri) ?? ''}
                  components={fullMarkdownComponents}
                >
                  {bodyTrimmed}
                </Markdown>
              </div>
            ) : null
          ) : (
            <>
              {compactMarkdown ? (
                <div className="kuractus-sheet__paragraphs kuractus-sheet__markdown select-text">
                  <Markdown
                    remarkPlugins={markdownPlugins}
                    urlTransform={(uri) => safeExternalUrl(uri) ?? ''}
                    components={compactMarkdownComponents}
                  >
                    {compactMarkdown}
                  </Markdown>
                </div>
              ) : null}

              {tables.length > 0 ? (
                <div className="turn-table-placeholders">
                  {tables.map((table, index) => (
                    <button
                      key={`${id}-table-${index}`}
                      type="button"
                      className="turn-table-placeholder nodrag nopan"
                      title={`Expand card to view table (${table.columns.length} columns · ${table.rowCount} rows)`}
                      onClick={(event) => {
                        event.stopPropagation();
                        data.onCycleDensity?.(id);
                      }}
                    >
                      <Table2 size={12} />
                      <span className="turn-table-placeholder__title">{table.title}</span>
                      <span className="turn-table-placeholder__meta">
                        Table · {table.columns.length} cols · {table.rowCount} {table.rowCount === 1 ? 'row' : 'rows'}
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}

              {presentation.codeSnippet && data.density !== 'collapsed' ? (
                <pre className="kuractus-sheet__code select-text">{presentation.codeSnippet}</pre>
              ) : null}
            </>
          )}
        </div>

        <div className="kuractus-sheet__footer">
          <div className="kuractus-sheet__sources">
            {sources.slice(0, 2).map((source, idx) => (
              <span key={`${source.label}-${idx}`} className="kuractus-sheet__source-wrap">
                {idx > 0 ? <span className="kuractus-sheet__source-sep" aria-hidden="true">·</span> : null}
                {source.url ? (
                  <a
                    href={source.url}
                    target="_blank"
                    rel="noreferrer"
                    className="kuractus-sheet__source nodrag nopan"
                    title={source.detail || source.label}
                    onClick={(event) => event.stopPropagation()}
                  >
                    <span>{source.label}</span>
                    <ExternalLink size={10} />
                  </a>
                ) : (
                  <span className="kuractus-sheet__source" title={source.detail || source.label}>
                    {source.label}
                  </span>
                )}
              </span>
            ))}
          </div>

          <div className="kuractus-sheet__actions">
            {stepsCount > 0 || data.runId ? (
              <button
                type="button"
                className="turn-action-chip turn-action-chip--steps nodrag nopan"
                onClick={(event) => {
                  event.stopPropagation();
                  data.onOpenExecutionSteps?.(id);
                }}
              >
                <span>Kuractus · {stepsCount > 0 ? `${stepsCount} step${stepsCount === 1 ? '' : 's'}` : 'Run steps'}</span>
                <ChevronRight size={11} />
              </button>
            ) : null}

            {data.onBranch ? (
              <button
                type="button"
                className="turn-action-btn nodrag nopan"
                onClick={(event) => {
                  event.stopPropagation();
                  data.onBranch?.(id);
                }}
              >
                <GitBranch size={11} />
                <span>Branch from here</span>
              </button>
            ) : null}

            {data.onOpenTurnInChat && data.messageId ? (
              <button
                type="button"
                className="turn-action-btn nodrag nopan"
                title="Open turn in Chat"
                onClick={(event) => {
                  event.stopPropagation();
                  data.onOpenTurnInChat?.(id);
                }}
              >
                <MessageSquare size={11} />
                <span>Open in Chat</span>
              </button>
            ) : data.onInspectTurn ? (
              <button
                type="button"
                className="turn-action-btn nodrag nopan"
                title="Inspect turn details"
                onClick={(event) => {
                  event.stopPropagation();
                  data.onInspectTurn?.(id);
                }}
              >
                <Eye size={11} />
                <span>Inspect</span>
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </article>
  );
}
