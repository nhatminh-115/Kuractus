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
  const isSelectedContextProvenance = isExecution && data?.contextOrigin === 'selected';

  const pathResult = isSemantic
    ? getBezierPath({
        sourceX,
        sourceY,
        sourcePosition,
        targetX,
        targetY,
        targetPosition,
        curvature: 0.2,
      })
    : getSmoothStepPath({
        sourceX,
        sourceY,
        sourcePosition,
        targetX,
        targetY,
        targetPosition,
        borderRadius: 18,
        offset: isContext ? 24 : 18,
      });

  const [edgePath, labelX, labelY] = pathResult;
  const label = getEdgeLabel(kind, data?.relationType);
  const stroke = selected
    ? '#d0ccc3'
    : isSelectedContextProvenance || isContext
      ? '#aaa49a'
      : isExecution
        ? '#829d8f'
        : isSemantic
          ? '#625f59'
          : '#494741';

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        markerEnd={markerEnd}
        interactionWidth={22}
        style={{
          stroke,
          strokeWidth: selected ? 2.3 : isContext ? 2.05 : isSelectedContextProvenance ? 1.8 : isExecution ? 1.35 : isSemantic ? 1.1 : 1.35,
          strokeDasharray: isSemantic ? '5 7' : isExecution && !isSelectedContextProvenance ? '4 5' : undefined,
          opacity: selected ? 1 : isSelectedContextProvenance ? 0.95 : isSemantic ? 0.64 : 0.9,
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
