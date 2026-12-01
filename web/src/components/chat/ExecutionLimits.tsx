import type { ExecutionConstraints } from '../../types';

const limits: [keyof ExecutionConstraints, string][] = [
  ['local_only', 'Local models only'],
  ['no_files', 'Block file access'],
  ['no_code_changes', 'Block code changes and execution'],
  ['approval_required', 'Ask before using tools'],
];

interface LimitsProps {
  value: ExecutionConstraints;
  onChange: (value: ExecutionConstraints) => void;
}

export function ExecutionLimitFields({ value, onChange }: LimitsProps) {
  return (
    <div className="execution-limits__items">
      {limits.map(([key, label], index) => (
        <label key={key}>
          <input type="checkbox" data-popover-focus={index === 0 ? '' : undefined} checked={value[key] ?? false} onChange={(event) => onChange({ ...value, [key]: event.target.checked })} />
          {label}
        </label>
      ))}
    </div>
  );
}

export function ExecutionLimits({ value, onChange }: LimitsProps) {
  const count = limits.filter(([key]) => value[key]).length;
  return (
    <details className="execution-limits">
      <summary>Run limits{count > 0 ? ` (${count})` : ''}</summary>
      <ExecutionLimitFields value={value} onChange={onChange} />
    </details>
  );
}
