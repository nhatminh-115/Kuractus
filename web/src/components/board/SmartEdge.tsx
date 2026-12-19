import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  getSmoothStepPath,
  type EdgeProps,
} from '@xyflow/react';
import { Trash2 } from 'lucide-react';
import type { AuraFlowEdge } from '../../types';

const kindLabel = {
  reply: 'Reply',
  context: 'Context flow',
  semantic: 'Semantic link',
  execution: 'Execution',
} as const;

const relationLabels: Record<string, string> = {
  contains_evidence: 'Contains evidence',
  supports_claim: 'Supports claim',
  selected_into: 'Included in context set',
  bridges_to: 'Context bridge',
  branches_to: 'Branch continues here',
};

export function getEdgeLabel(kind: keyof typeof kindLabel, relationType?: string) {
  return (relationType && relationLabels[relationType]) || kindLabel[kind];
}

export function SmartEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
  data,
  selected,
}: EdgeProps<AuraFlowEdge>) {
  const kind = data?.edgeKind ?? 'reply';
  const isSemantic = kind === 'semantic';
  const isContext = kind === 'context';
  const isExecution = kind === 'execution';
  const isActivePath = Boolean(selected || data?.activePath);
  const isSelectedContextProvenance = isExecution && data?.contextOrigin === 'selected';

  const pathResult = isExecution
    ? getSmoothStepPath({
        sourceX,
        sourceY,
        sourcePosition,
        targetX,
        targetY,
        targetPosition,
        borderRadius: 18,
        offset: 18,
      })
    : getBezierPath({
        sourceX,
        sourceY,
        sourcePosition,
        targetX,
        targetY,
        targetPosition,
        curvature: isSemantic ? 0.24 : 0.42,
      });

  const [edgePath, labelX, labelY] = pathResult;
  const label = getEdgeLabel(kind, data?.relationType);
  const stroke = isActivePath
    ? 'var(--obs-accent, #818CF8)'
    : isSelectedContextProvenance || isContext
      ? 'var(--obs-edge-context, #818CF8)'
      : isExecution
        ? 'var(--obs-green, #34D399)'
        : isSemantic
          ? 'rgba(161, 161, 170, 0.55)'
          : 'var(--obs-edge, rgba(255, 255, 255, 0.22))';

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        markerEnd={markerEnd}
        interactionWidth={22}
        style={{
          stroke,
          strokeWidth: isActivePath ? 2.2 : isContext ? 2.0 : isSelectedContextProvenance ? 1.8 : isExecution ? 1.35 : isSemantic ? 1.15 : 1.5,
          strokeDasharray: isSemantic ? '5 7' : isExecution && !isSelectedContextProvenance ? '4 5' : undefined,
          strokeLinecap: 'round',
          opacity: selected ? 1 : isActivePath ? 0.92 : isSelectedContextProvenance ? 0.95 : isSemantic ? 0.68 : 0.9,
        }}
      />

      {selected ? (
        <EdgeLabelRenderer>
          <div
            className="edge-action-pill nodrag nopan"
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          >
            <span>{label}</span>
            <button
              type="button"
              aria-label={`Delete ${label.toLowerCase()}`}
              title="Delete link · Del"
              onClick={(event) => {
                event.stopPropagation();
                data?.onDelete?.(id);
              }}
            >
              <Trash2 size={11} />
            </button>
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}
