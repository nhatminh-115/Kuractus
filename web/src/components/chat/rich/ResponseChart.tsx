import { useId } from 'react';

interface ChartSeries {
  name: string;
  values: number[];
}

export interface ChartData {
  type: 'line' | 'bar' | 'pie';
  title?: string;
  labels: string[];
  series: ChartSeries[];
}

const colors = ['#74b9ff', '#eaa85e', '#69cfaa', '#c5a6f9', '#ec8aa4', '#b5cf75', '#54c7d9', '#bcb1a6'];
const formatNumber = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5 });

function textLabel(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= length;
}

export function parseChart(raw: string): ChartData | null {
  if (raw.length > 24_000) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const { type, title, labels, series } = parsed as Partial<ChartData>;
  if (
    (type !== 'line' && type !== 'bar' && type !== 'pie')
    || (title !== undefined && !textLabel(title, 160))
    || !Array.isArray(labels) || !labels.length || labels.length > 40
    || !labels.every((label) => textLabel(label, 120))
    || !Array.isArray(series) || !series.length || series.length > 8
    || !series.every((entry) => entry && textLabel(entry.name, 120) && Array.isArray(entry.values)
      && entry.values.length === labels.length && entry.values.every((value) => (
        Number.isFinite(value) && Math.abs(value) <= 1e12
      )))
  ) return null;
  if (type === 'pie' && (
    series.length !== 1 || labels.length > 12 || series[0].values.some((value) => value < 0)
    || !series[0].values.some((value) => value > 0)
  )) return null;
  return { type, title, labels, series };
}

function CartesianChart({ chart, titleId }: { chart: ChartData; titleId: string }) {
  const bars = chart.type === 'bar';
  const { labels, series } = chart;
  const values = series.flatMap((item) => item.values);
  const width = Math.max(480, 72 + labels.length * (bars ? Math.max(44, series.length * 13) : 42));
  const height = 256;
  const left = 80;
  const top = 13;
  const plotWidth = width - left - 18;
  const plotHeight = height - top - 38;
  const low = Math.min(...values, ...(bars ? [0] : []));
  const high = Math.max(...values, ...(bars ? [0] : []));
  const min = low === high ? low - 1 : low;
  const max = low === high ? high + 1 : high;
  const y = (value: number) => top + (max - value) * plotHeight / (max - min);
  const x = (index: number) => left + (index + 0.5) * plotWidth / labels.length;
  const barWidth = Math.min(34, plotWidth / labels.length * 0.76 / series.length);

  return (
    <svg className="response-chart__plot" viewBox={`0 0 ${width} ${height}`} role="img" aria-labelledby={titleId} style={{ minWidth: Math.min(1000, width) }}>
      <title id={titleId}>{chart.title ?? (bars ? 'Bar chart' : 'Line chart')}</title>
      {Array.from({ length: 5 }, (_, index) => {
        const value = min + (max - min) * index / 4;
        return <g key={index}><line x1={left} x2={width - 16} y1={y(value)} y2={y(value)} /><text x={left - 7} y={y(value) + 4} textAnchor="end">{formatNumber.format(value)}</text></g>;
      })}
      {labels.map((label, index) => (
        index % Math.ceil(labels.length / 14) === 0
          ? <text key={index} x={x(index)} y={height - 12} textAnchor="middle"><title>{label}</title>{label.length > 11 ? label.slice(0, 10) + '…' : label}</text>
          : null
      ))}
      {series.map((item, seriesIndex) => (
        <g key={seriesIndex} fill={colors[seriesIndex]}>
          {!bars && <polyline fill="none" stroke={colors[seriesIndex]} strokeWidth={2.5} points={item.values.map((value, index) => `${x(index)},${y(value)}`).join(' ')} />}
          {item.values.map((value, index) => {
            const description = `${labels[index]} · ${item.name} · ${value}`;
            return bars
              ? <rect key={index} x={x(index) + (seriesIndex - series.length / 2) * barWidth} y={Math.min(y(0), y(value))} width={barWidth - 1} height={Math.max(1, Math.abs(y(value) - y(0)))}><title>{description}</title></rect>
              : <circle key={index} cx={x(index)} cy={y(value)} r={3.5}><title>{description}</title></circle>;
          })}
        </g>
      ))}
    </svg>
  );
}

function PieChart({ chart, titleId }: { chart: ChartData; titleId: string }) {
  const values = chart.series[0].values;
  const total = values.reduce((sum, value) => sum + value, 0);
  let angle = -Math.PI / 2;
  const point = (radians: number) => `${120 + 103 * Math.cos(radians)} ${120 + 103 * Math.sin(radians)}`;
  return (
    <svg className="response-chart__pie" viewBox="0 0 240 240" role="img" aria-labelledby={titleId}>
      <title id={titleId}>{chart.title ?? 'Pie chart'}</title>
      {values.map((value, index) => {
        if (!value) return null;
        const start = angle;
        const sweep = value / total * Math.PI * 2;
        angle += sweep;
        const title = <title>{chart.labels[index]} · {value} ({formatNumber.format(value / total * 100)}%)</title>;
        const fill = colors[index % colors.length];
        return value === total
          ? <circle key={index} cx={120} cy={120} r={103} fill={fill}>{title}</circle>
          : <path key={index} fill={fill} d={`M 120 120 L ${point(start)} A 103 103 0 ${sweep > Math.PI ? 1 : 0} 1 ${point(angle)} Z`}>{title}</path>;
      })}
    </svg>
  );
}

export function ResponseChart({ chart }: { chart: ChartData }) {
  const id = useId();
  const pie = chart.type === 'pie';
  const legend = pie ? chart.labels : chart.series.map((item) => item.name);
  return (
    <figure className="response-chart">
      {chart.title && <figcaption>{chart.title}</figcaption>}
      <div className="response-chart__visual">
        {pie ? <PieChart chart={chart} titleId={id} /> : (
          <div className="rich-scroll" tabIndex={0} role="region" aria-label="Chart plot"><CartesianChart chart={chart} titleId={id} /></div>
        )}
        <ul className="response-chart__legend" aria-label="Chart legend">
          {legend.map((name, index) => <li key={index}><span aria-hidden="true" style={{ backgroundColor: colors[index % colors.length] }} />{name}</li>)}
        </ul>
      </div>
      <details>
        <summary>Chart data</summary>
        <div className="rich-scroll" tabIndex={0} role="region" aria-label="Chart data table">
          <table><thead><tr><th scope="col">Label</th>{chart.series.map((item, index) => <th scope="col" key={index}>{item.name}</th>)}</tr></thead>
            <tbody>{chart.labels.map((label, index) => <tr key={index}><th scope="row">{label}</th>{chart.series.map((item, seriesIndex) => <td key={seriesIndex}>{item.values[index]}</td>)}</tr>)}</tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
