import { Check, Copy } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { common, createLowlight } from 'lowlight';

const highlighter = createLowlight(common);
const aliases: Record<string, string> = { js: 'javascript', ts: 'typescript', sh: 'bash', py: 'python', rs: 'rust', yml: 'yaml', shell: 'bash', jsx: 'javascript', tsx: 'typescript' };

export default function CodeBlock({ code, language, invalid }: { code: string; language: string; invalid?: string }) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const grammar = aliases[language] ?? language;
  let highlighted: ReactNode = code;
  if (code.length <= 16_000 && highlighter.registered(grammar)) {
    highlighted = highlighter.highlight(grammar, code).children.map(function token(node, key): ReactNode {
      if (node.type === 'text') return node.value;
      if (node.type !== 'element') return null;
      const classes = node.properties.className;
      return <span key={key} className={Array.isArray(classes) ? classes.join(' ') : undefined}>{node.children.map(token)}</span>;
    });
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  }

  return <div className="rich-code">
    <div className="rich-code__header">
      <span>{language || 'Text'}</span>
      <button type="button" onClick={() => void copy()}>
        {copyState === 'copied' ? <Check size={13} /> : <Copy size={13} />}
        {copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Copy failed' : 'Copy code'}
      </button>
    </div>
    {invalid && <p className="rich-code__notice">{invalid}</p>}
    <pre tabIndex={0}><code>{highlighted}</code></pre>
  </div>;
}
