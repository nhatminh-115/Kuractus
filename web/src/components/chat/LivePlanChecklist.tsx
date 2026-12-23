import { Check, ChevronDown, ChevronRight, Circle, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { TaskPlanState } from '../../types';

export interface LivePlanChecklistProps {
  plan?: TaskPlanState | null;
  runActive?: boolean;
}

export function LivePlanChecklist({ plan, runActive = false }: LivePlanChecklistProps) {
  const steps = plan?.steps ?? [];
  const totalCount = steps.length;
  const verifiedCount = steps.filter((step) => step.status === 'verified').length;
  const hasBlocked = steps.some((step) => step.status === 'blocked');
  const hasInProgress = steps.some((step) => step.status === 'in_progress');
  const isActive = runActive || hasInProgress;
  const allVerified = totalCount > 0 && verifiedCount === totalCount;

  const [expanded, setExpanded] = useState<boolean>(isActive);

  // Auto-expand when a turn becomes active, and collapse cleanly when completed.
  useEffect(() => {
    if (isActive) {
      setExpanded(true);
    } else if (allVerified) {
      setExpanded(false);
    }
  }, [isActive, allVerified]);

  if (!plan || totalCount === 0) return null;

  const progressPct = Math.round((verifiedCount / totalCount) * 100);
  const statusLabel = isActive
    ? 'In progress'
    : hasBlocked
      ? 'Blocked'
      : allVerified
        ? 'Completed'
        : 'Pending';
  const statusTone = isActive
    ? 'in_progress'
    : hasBlocked
      ? 'blocked'
      : allVerified
        ? 'completed'
        : 'pending';

  return (
    <section
      className={`live-plan live-plan--${statusTone} ${expanded ? 'is-expanded' : 'is-collapsed'}`}
      aria-label="Task plan checklist"
    >
      <button
        type="button"
        className="live-plan__header"
        aria-expanded={expanded}
        onClick={(event) => {
          event.stopPropagation();
          setExpanded((current) => !current);
        }}
      >
        <span className="live-plan__header-left">
          <span className="live-plan__chevron" aria-hidden="true">
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
          <strong className="live-plan__title">
            Plan · {verifiedCount}/{totalCount} steps
          </strong>
          {plan.skills?.length ? (
            <span className="live-plan__skills">
              {plan.skills.slice(0, 4).map((skill) => (
                <span key={skill} className="live-plan__skill-pill">{skill}</span>
              ))}
            </span>
          ) : null}
        </span>

        <span className="live-plan__header-right">
          <span className="live-plan__progress-track" aria-hidden="true">
            <span className="live-plan__progress-fill" style={{ width: `${progressPct}%` }} />
          </span>
          <span className={`live-plan__status live-plan__status--${statusTone}`}>
            {statusLabel}
          </span>
        </span>
      </button>

      {expanded ? (
        <ol className="live-plan__steps">
          {steps.map((step) => (
            <li
              key={`${step.index}-${step.action}`}
              className={`live-plan__step live-plan__step--${step.status}`}
            >
              <span className={`live-plan__icon live-plan__icon--${step.status}`} aria-hidden="true">
                {step.status === 'verified' ? (
                  <Check size={11} strokeWidth={2.6} />
                ) : step.status === 'blocked' ? (
                  <X size={11} strokeWidth={2.6} />
                ) : step.status === 'in_progress' ? (
                  <span className="live-plan__pulse-dot" />
                ) : (
                  <Circle size={9} strokeWidth={2} />
                )}
              </span>
              <span className="live-plan__step-body">
                <span className="live-plan__step-action">{step.action}</span>
                {step.finding && (step.status === 'verified' || step.status === 'blocked') ? (
                  <span className="live-plan__step-finding">{step.finding}</span>
                ) : null}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}
