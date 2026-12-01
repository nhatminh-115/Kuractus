import { fireEvent, render, screen, within } from '@testing-library/react';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { RichMessage } from '../components/chat/rich/RichMessage';
import { artifactRuntime, ARTIFACT_RUNTIME_HASH, buildArtifactDocument } from '../components/chat/rich/artifactDocument';
import { parseChart } from '../components/chat/rich/ResponseChart';
import type { LibraryItem } from '../data/workspaceData';
import type { WebSource } from '../types';

const source: WebSource = {
  source_id: 'w-0123456789abcdef0123', alternate_ids: ['w-1123456789abcdef0123'],
  title: 'Python Library Reference', evidence: 'fetched', url: 'https://docs.python.org/3/',
  domain: 'docs.python.org', retrieved_at: '2026-11-30T00:00:00Z', provider: 'public_page',
};
const fence = (language: string, text: string) => '```' + language + '\n' + text + '\n```';

it('renders heading, emphasis, nested lists, checkboxes, blockquote, code, and a GFM table', () => {
  const { container } = render(<RichMessage content={[
    '# Comparison', '', '**Bold** *Italic* ~~Removed~~ `x`', '', '> Direct quote', '',
    '1. Parent', '   - Child', '   - [x] Done', '', '| Label | Value |', '| --- | --- |', '| A | 3 |',
  ].join('\n')} />);
  expect(screen.getByRole('heading', { name: 'Comparison' })).toBeInTheDocument();
  expect(container.querySelector('strong')).toHaveTextContent('Bold');
  expect(container.querySelector('em')).toHaveTextContent('Italic');
  expect(container.querySelector('del')).toHaveTextContent('Removed');
  expect(container.querySelector('code')).toHaveTextContent('x');
  expect(container.querySelector('blockquote')).toHaveTextContent('Direct quote');
  expect(container.querySelector('ol ul')).toHaveTextContent('Child');
  expect(screen.getByRole('checkbox')).toBeChecked();
  expect(screen.getByRole('checkbox')).toBeDisabled();
  expect(within(screen.getByRole('table')).getByRole('cell', { name: '3' })).toBeInTheDocument();
});

it('highlights fenced code, labels the language, and copies the original', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    const { container } = render(<RichMessage content={fence('js', 'const value = "<safe>";')} />);
    const button = await screen.findByRole('button', { name: 'Copy code' });
    expect(screen.getByText('js')).toBeInTheDocument();
    expect(container.querySelector('.hljs-keyword')).toHaveTextContent('const');
    fireEvent.click(button);
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith('const value = "<safe>";');
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

it('makes only safe destinations and confirmed citations clickable', () => {
  const { container } = render(<RichMessage content={[
    '[External](https://python.org/)', '[Blocked](javascript:alert%281%29)', '[Credential URL](https://user@python.org/)',
    '[Citation](cite:w-1123456789abcdef0123)', '[Unknown](cite:w-2123456789abcdef0123)',
    '![External pixels](https://python.org/test.png)', '<script>markup content</script>',
    '<img src=x onerror=alert(1)>',
  ].join('\n\n')} richContent={{ sources: [source], artifacts: [] }} />);
  expect(screen.getByRole('link', { name: 'External' })).toHaveAttribute('rel', 'noopener noreferrer');
  expect(screen.getByRole('link', { name: 'Citation' })).toHaveAttribute('href', source.url);
  for (const name of ['Blocked', 'Credential URL', 'Unknown']) {
    expect(screen.queryByRole('link', { name })).not.toBeInTheDocument();
  }
  expect(screen.getByText('(unverified source)')).toBeInTheDocument();
  expect(container.querySelector('script, img')).toBeNull();
});

it('opens selected document references with the existing file callback', () => {
  const id = '3d2d5dac-1566-4ddd-ac75-8710006d82e6';
  const file: LibraryItem = { id, name: 'Project PDF', collection: 'Reference', kind: 'PDF', detail: '', tags: [], updated: '' };
  const onOpen = vi.fn();
  const props = { content: `[Open PDF](attachment:${id})`, attachments: new Map([[id, file]]), onOpenAttachment: onOpen };
  const { rerender } = render(<RichMessage {...props} />);
  expect(screen.queryByRole('button', { name: 'Open PDF' })).toBeNull();
  rerender(<RichMessage {...props} attachmentIds={[id]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open PDF' }));
  expect(onOpen).toHaveBeenCalledWith(file);
});

it.each(['line', 'bar', 'pie'])('renders a validated %s chart and an accessible data table', (type) => {
  const input = JSON.stringify({ type, title: 'Series A', labels: ['First', 'Second'], series: [{ name: 'Count', values: [1, 2] }] });
  render(<RichMessage content={fence('chart', input)} />);
  expect(screen.getByRole('img', { name: 'Series A' })).toBeInTheDocument();
  fireEvent.click(screen.getByText('Chart data'));
  expect(within(screen.getByRole('table')).getByRole('cell', { name: '2' })).toBeInTheDocument();
});

it('rejects malformed, mismatched and overflowing chart data and preserves its text', async () => {
  expect(parseChart('{"type":"pie","labels":["A"],"series":[{"name":"a","values":[-1]}]}')).toBeNull();
  expect(parseChart('{"type":"line","labels":["A"],"series":[{"name":"a","values":[1e999]}]}')).toBeNull();
  expect(parseChart('{"type":"line","labels":["A"],"series":[{"name":"a","values":[1,2]}]}')).toBeNull();
  render(<RichMessage content={fence('chart', '{"type":')} />);
  expect(await screen.findByText('Chart data is invalid.')).toBeInTheDocument();
  expect(screen.getByText('{"type":')).toBeInTheDocument();
});

it('handles partial Markdown and preserves blocks on reload along with old messages', () => {
  const completed = fence('chart', '{"type":"line","labels":["A"],"series":[{"name":"X","values":[1]}]}');
  const { rerender, unmount } = render(<RichMessage content={'An older plain-text response.\nSecond line.\n\n```chart\n{"type":'} streaming />);
  expect(screen.getByText(/older plain-text response/)).toBeInTheDocument();
  expect(screen.queryByRole('img')).toBeNull();
  rerender(<RichMessage content={'An older plain-text response.\nSecond line.\n\n' + completed} />);
  expect(screen.getByRole('img', { name: 'Line chart' })).toBeInTheDocument();
  unmount();
  render(<RichMessage content={completed} />);
  expect(screen.getByRole('img', { name: 'Line chart' })).toBeInTheDocument();
});

it('includes only vetted HTML and a hash-pinned runtime in the sandbox document', () => {
  const html = buildArtifactDocument([
    '<meta http-equiv="refresh" content="0;url=https://example.org">',
    '<h1 onclick="alert(1)">Report</h1><details><summary>More</summary>Details</details>',
    '<script>window.untrusted = true</script><iframe src="https://example.org"></iframe>',
    '<img src="https://example.org/pixel"><input type="file"><a href="https://example.org">Offsite</a>',
    '<input type="search" data-filter="results" aria-label="Filter results">',
  ].join(''));
  const document = new DOMParser().parseFromString(html, 'text/html');
  expect(document.querySelector('h1')?.textContent).toBe('Report');
  expect(document.querySelector('details summary')?.textContent).toBe('More');
  expect(document.querySelector('input')?.getAttribute('data-filter')).toBe('results');
  expect(document.querySelector('iframe,img,a,[onclick],[type=file],meta[http-equiv=refresh]')).toBeNull();
  expect(document.scripts).toHaveLength(1);
  expect(document.scripts[0].textContent).toBe(artifactRuntime);
  expect(document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')).toContain("connect-src 'none'");
  const hash = createHash('sha256').update(artifactRuntime).digest('base64');
  const tauriConfig = JSON.parse(readFileSync(new NodeURL('../../../desktop/src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  expect(ARTIFACT_RUNTIME_HASH).toBe(hash);
  expect(tauriConfig.app.security.csp).toContain(`'sha256-${hash}'`);
});
