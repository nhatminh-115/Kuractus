import DOMPurify from 'dompurify';
import runtimeSource from './artifact-runtime.js?raw';

export const artifactRuntime = runtimeSource.replace(/\r\n/g, '\n');
// Keep this hash in sync with the desktop shell CSP. The test hashes the exact bytes.
export const ARTIFACT_RUNTIME_HASH = 'DwtmCPq1QbMu6qUY4ZGTRNF9ekOQwliZTPc/+97yLzk=';

const csp = [
  "default-src 'none'",
  `script-src 'sha256-${ARTIFACT_RUNTIME_HASH}'`,
  "style-src 'unsafe-inline'",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const style = `
  :root { color-scheme: light dark; font: 15px/1.6 system-ui, sans-serif; }
  * { box-sizing: border-box; }
  body { margin: 0 auto; padding: 24px clamp(16px, 4vw, 36px); max-width: 80rem; overflow-wrap: anywhere; }
  h1, h2, h3, h4, p { margin: 0 0 .8em; }
  h1 { font-size: 1.9em; line-height: 1.15; }
  section, article, details { margin: 1em 0; }
  article, details, blockquote { padding: 1em; border: 1px solid color-mix(in srgb, CanvasText 20%, transparent); border-radius: 8px; }
  summary, button { cursor: pointer; }
  table { border-collapse: collapse; max-width: 100%; margin-block: .8em; font-size: .94em; }
  th, td { text-align: start; padding: .55em .7em; border-bottom: 1px solid color-mix(in srgb, CanvasText 20%, transparent); }
  th { background: color-mix(in srgb, CanvasText 8%, Canvas); }
  input, button, select { font: inherit; max-width: 100%; padding: .35em .55em; }
  output { font-weight: 700; }
  pre { white-space: pre-wrap; }
  meter, progress { width: min(100%, 16rem); }
  [hidden] { display: none !important; }
`;

export function buildArtifactDocument(content: string): string {
  const fragment = DOMPurify.sanitize(content, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: [
      'main', 'header', 'footer', 'section', 'article', 'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'strong', 'b', 'em', 'i', 's', 'br', 'hr', 'small', 'blockquote', 'code', 'pre', 'mark', 'dl', 'dt', 'dd',
      'ul', 'ol', 'li', 'figure', 'figcaption', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
      'details', 'summary', 'input', 'label', 'button', 'output', 'meter', 'progress', 'select', 'option',
    ],
    ALLOWED_ATTR: [
      'id', 'class', 'title', 'role', 'for', 'name', 'open', 'type', 'value', 'min', 'max', 'step', 'checked',
      'selected', 'disabled', 'placeholder', 'colspan', 'rowspan', 'scope', 'low', 'high', 'optimum',
      'data-filter', 'data-sort', 'data-column', 'data-operands', 'data-operation',
    ],
    ALLOW_DATA_ATTR: false,
    FORBID_TAGS: ['script', 'style', 'link', 'base', 'meta', 'form', 'iframe', 'object', 'embed', 'template', 'svg', 'math'],
  });
  for (const input of fragment.querySelectorAll('input')) {
    if (!['checkbox', 'radio', 'text', 'search', 'number', 'range'].includes(input.type)) input.remove();
    else input.setAttribute('autocomplete', 'off');
  }
  fragment.querySelectorAll('button').forEach((button) => { button.type = 'button'; });
  const container = document.createElement('template');
  container.content.append(fragment);
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${style}</style></head><body>${container.innerHTML}<script>${artifactRuntime}</script></body></html>`;
}
