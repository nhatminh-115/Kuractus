import type { ExecutionConstraints } from '../../types';

const limits: [keyof ExecutionConstraints, string][] = [
  ['local_only', 'Local models only'],
  ['no_files', 'Block file access'],
  ['no_code_changes', 'Block code changes and execution'],
  ['approval_required', 'Ask before using tools'],
];

export function ExecutionLimits({ value, onChange }: {
  value: ExecutionConstraints;
  onChange: (value: ExecutionConstraints) => void;
}) {
  const count = limits.filter(([key]) => value[key]).length;
  return (
    <details className="execution-limits">
      <summary>Run limits{count > 0 ? ` (${count})` : ''}</summary>
      <div className="execution-limits__items">
        {limits.map(([key, label]) => (
          <label key={key}>
            <input type="checkbox" checked={value[key] ?? false} onChange={(event) => onChange({ ...value, [key]: event.target.checked })} />
            {label}
          </label>
        ))}
      </div>
    </details>
  );
}
