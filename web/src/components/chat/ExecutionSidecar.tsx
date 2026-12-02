import { useState } from 'react';
import { Check, ChevronRight, Circle, LoaderCircle, X } from 'lucide-react';
import type { ExecutionStep } from '../../types';

interface ExecutionSidecarProps {
  title: string;
  steps: ExecutionStep[];
  onClose: () => void;
}

export function ExecutionSidecar({ title, steps, onClose }: ExecutionSidecarProps) {
  const complete = steps.filter((step) => step.status === 'done').length;
  const runningIndex = steps.findIndex((step) => step.status === 'running');
  const current = runningIndex >= 0 ? runningIndex + 1 : Math.min(complete + 1, steps.length);

  return (
    <aside className="execution-sidecar" aria-label="Execution trace">
      <div className="execution-sidecar__header">
        <div>
          <span className="eyebrow">EXECUTION</span>
          <h3>{title}</h3>
          <p>Select a step to inspect operational details · no chain-of-thought</p>
        </div>
        <button className="icon-button execution-sidecar__close" type="button" onClick={onClose} aria-label="Close execution trace" title="Close execution trace">
          <X size={16} />
        </button>
      </div>

      <div className="execution-progress">
        <span>Step {current} of {steps.length}</span>
        <strong>{complete}/{steps.length} complete</strong>
        <div className="execution-progress__track"><span style={{ width: `${Math.max(8, (complete / Math.max(steps.length, 1)) * 100)}%` }} /></div>
      </div>

      <div className="execution-stepper">
        {steps.map((step, index) => (
          <ExecutionStepRow step={step} key={step.id} index={index + 1} isLast={index === steps.length - 1} />
        ))}
      </div>
    </aside>
  );
}

function ExecutionStepRow({ step, index, isLast }: { step: ExecutionStep; index: number; isLast: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const canExpand = Boolean(step.details?.length || step.children?.length);

  return (
    <div className={`execution-step ${step.status === 'running' ? 'is-running glow-surface' : ''} ${step.status === 'done' ? 'is-done' : ''} ${expanded ? 'is-expanded' : ''}`}>
      <div className="execution-step__rail">
        <span className="execution-step__dot">
          {step.status === 'done' ? <Check size={12} /> : null}
          {step.status === 'running' ? <LoaderCircle size={12} className="spin" /> : null}
          {step.status === 'queued' ? <Circle size={8} /> : null}
          <em>{step.status === 'queued' ? index : null}</em>
        </span>
        {isLast ? null : <span className="execution-step__line" />}
      </div>
      <div className="execution-step__content">
        <button
          className="execution-step__toggle"
          type="button"
          disabled={!canExpand}
          aria-expanded={canExpand ? expanded : undefined}
          aria-label={canExpand ? `${expanded ? 'Hide' : 'Show'} details for ${step.label}` : undefined}
          onClick={() => setExpanded((value) => !value)}
        >
          <span className="execution-step__heading">
            <strong>{step.label}</strong>
            <span className="execution-step__meta">
              <small>{step.status}</small>
              {canExpand ? <ChevronRight size={13} className="execution-step__chevron" /> : null}
            </span>
          </span>
          {step.detail ? <span>{step.detail}</span> : null}
        </button>

        {expanded ? (
          <div className="execution-step__details" aria-label={`Operational details for ${step.label}`}>
            {step.details?.map((detail) => (
              <div className="execution-step__detail" key={detail.label}>
                <span>{detail.label}</span>
                <strong>{detail.value}</strong>
              </div>
            ))}
            {step.children?.map((child) => (
              <div className="execution-child" key={child.id}>
                <ChevronRight size={11} />
                <span>{child.label}</span>
                {child.detail ? <small>{child.detail}</small> : null}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
