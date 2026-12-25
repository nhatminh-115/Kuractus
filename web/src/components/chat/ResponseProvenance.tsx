import { BookmarkCheck, Braces, FileText, Layers3, Network, Route, Sparkles, Trash2 } from 'lucide-react';
import type { AIProvenanceItem, ProjectMemoryUpdateEvent, UserMemoryUpdateEvent } from '../../types';

interface ResponseProvenanceProps {
  route?: string;
  reasoning?: string;
  contextTokens?: number;
  cachedPromptTokens?: number;
  cacheHitPct?: number;
  memoryUpdates?: UserMemoryUpdateEvent[];
  projectMemoryUpdates?: ProjectMemoryUpdateEvent[];
  items?: AIProvenanceItem[];
  onFocusObject?: (nodeId: string) => void;
}

export function ResponseProvenance({
  route,
  reasoning,
  contextTokens,
  cachedPromptTokens,
  cacheHitPct,
  memoryUpdates = [],
  projectMemoryUpdates = [],
  items = [],
  onFocusObject,
}: ResponseProvenanceProps) {
  const hasCacheHits = typeof cachedPromptTokens === 'number' && cachedPromptTokens > 0;
  if (
    !route
    && !contextTokens
    && !hasCacheHits
    && memoryUpdates.length === 0
    && projectMemoryUpdates.length === 0
    && items.length === 0
  ) return null;
  const cacheLabel = hasCacheHits
    ? (cacheHitPct !== undefined ? `Cache ${cacheHitPct}%` : `${cachedPromptTokens.toLocaleString()} cached`)
    : null;

  return (
    <div className="response-provenance">
      <div className="response-provenance__summary">
        {route ? <span><Route size={11} /> {route}</span> : null}
        {reasoning ? <span><Sparkles size={11} /> {reasoning}</span> : null}
        {contextTokens ? <span><Network size={11} /> {(contextTokens / 1000).toFixed(1)}k context</span> : null}
        {cacheLabel ? (
          <span
            className="response-provenance__cache-badge"
            title={`${cachedPromptTokens?.toLocaleString()} cached prompt tokens${cacheHitPct !== undefined ? ` (${cacheHitPct}% cache hit)` : ''}`}
          >
            <Layers3 size={11} /> {cacheLabel}
          </span>
        ) : null}
        {memoryUpdates.map((update, idx) => {
          const isDeleted = update.action === 'deleted';
          const label = isDeleted
            ? `Memory removed · ${update.name}`
            : `Memory updated · ${update.name}`;
          const title = [
            update.memory_type ? `Type: ${update.memory_type}` : null,
            update.description || null,
          ].filter(Boolean).join(' — ') || label;
          return (
            <span
              key={`${update.action}-${update.name}-${idx}`}
              className={`response-provenance__memory-badge ${isDeleted ? 'is-deleted' : ''}`}
              title={title}
            >
              {isDeleted ? <Trash2 size={11} /> : <BookmarkCheck size={11} />} {label}
            </span>
          );
        })}
        {projectMemoryUpdates.map((update, idx) => {
          const isDeleted = update.action === 'deleted';
          const label = isDeleted
            ? `Project memory removed · ${update.name}`
            : `Project memory updated · ${update.name}`;
          const title = [
            update.project_name ? `Project: ${update.project_name}` : null,
            update.memory_type ? `Type: ${update.memory_type}` : null,
            update.description || null,
          ].filter(Boolean).join(' — ') || label;
          return (
            <span
              key={`proj-${update.action}-${update.name}-${idx}`}
              className={`response-provenance__memory-badge ${isDeleted ? 'is-deleted' : ''}`}
              title={title}
            >
              {isDeleted ? <Trash2 size={11} /> : <BookmarkCheck size={11} />} {label}
            </span>
          );
        })}
      </div>

      {items.length ? (
        <div className="response-provenance__items">
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                if (item.nodeId) onFocusObject?.(item.nodeId);
              }}
              className={item.kind === 'artifact' ? 'is-artifact' : ''}
              title={item.detail}
            >
              {item.kind === 'artifact' ? <Braces size={11} /> : <FileText size={11} />}
              <span>{item.label}</span>
              <small>{item.detail}</small>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
