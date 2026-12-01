import { useEffect, useState } from 'react';
import DOMPurify from 'dompurify';
import mermaid from 'mermaid';

mermaid.initialize({
  startOnLoad: false,
  securityLevel: 'strict',
  htmlLabels: false,
  maxTextSize: 8_000,
  maxEdges: 100,
  suppressErrorRendering: true,
  theme: 'neutral',
});

export function diagramType(code: string): 'Flowchart' | 'Sequence diagram' | null {
  if (
    code.length > 8_000 || code.split('\n').length > 120
    || /%%\{|@\{|<\/?[a-z!]|\burl\s*\(|(?:^|[;\n])\s*(?:click|link|links|style|linkStyle|classDef|callback)\b/i.test(code)
  ) return null;
  const declaration = code.trimStart();
  if (/^(?:flowchart|graph)[ \t]+(?:TB|TD|BT|RL|LR)(?=[;\s]|$)/.test(declaration)) return 'Flowchart';
  if (/^sequenceDiagram(?=[;\s]|$)/.test(declaration)) return 'Sequence diagram';
  return null;
}

let diagramId = 0;

export default function DiagramBlock({ code }: { code: string }) {
  const type = diagramType(code);
  const [result, setResult] = useState<{ code: string; url: string | null }>();

  useEffect(() => {
    if (!type) return;
    let active = true;
    let url: string | undefined;
    const id = `kuractus-diagram-${++diagramId}`;
    void mermaid.render(id, code).then(({ svg }) => {
      if (!active) return;
      const clean = DOMPurify.sanitize(svg, {
        USE_PROFILES: { svg: true, svgFilters: true },
        FORBID_TAGS: ['script', 'foreignObject', 'a', 'image', 'use'],
        FORBID_ATTR: ['href', 'xlink:href'],
      });
      if (!clean.startsWith('<svg')) throw new Error('Missing SVG');
      url = URL.createObjectURL(new Blob([clean], { type: 'image/svg+xml' }));
      setResult({ code, url });
    }).catch(() => {
      if (active) setResult({ code, url: null });
    });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [code, type]);

  if (!type || (result?.code === code && !result.url)) {
    return <div className="rich-diagram-error"><p>Diagram could not be rendered.</p><pre><code>{code}</code></pre></div>;
  }
  if (!result || result.code !== code) return <p role="status">Rendering diagram…</p>;
  return (
    <figure className="response-diagram">
      <div className="rich-scroll" tabIndex={0} role="region" aria-label={type}>
        <img src={result.url ?? undefined} alt={type} />
      </div>
      <details><summary>Diagram source</summary><pre><code>{code}</code></pre></details>
    </figure>
  );
}
