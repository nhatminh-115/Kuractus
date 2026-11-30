import { FileText } from 'lucide-react';
import { isValidElement, lazy, memo, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { ArtifactRef, RichContent, WebSource } from '../../../types';
import type { LibraryItem } from '../../../data/workspaceData';
import { getLocalFile } from '../../../lib/localFiles';
import { parseChart, ResponseChart } from './ResponseChart';
import './richResponse.css';

const DiagramBlock = lazy(() => import('./DiagramBlock'));
const CodeBlock = lazy(() => import('./CodeBlock'));
const markdownPlugins = [remarkGfm];
const idPattern = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const attachmentUrl = new RegExp(`^attachment:(${idPattern})$`, 'i');
const artifactUrl = new RegExp(`^artifact:(${idPattern})$`, 'i');
const citeUrl = /^cite:(w-[0-9a-f]{20})$/;
const raster = /^image\/(png|jpe?g|webp|gif|avif|bmp)$/i;

export function externalUrl(value: string | undefined): string | undefined {
  if (!value || !/^https?:\/\//i.test(value) || /[\u0000-\u0020\u007f\\]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

function linkTarget(value: string, key: string): string | undefined {
  if (attachmentUrl.test(value)) return value;
  if (key === 'src') return undefined;
  if (citeUrl.test(value) || artifactUrl.test(value)) return value;
  return externalUrl(value);
}

function SourceLink({ source, children }: { source: WebSource; children: ReactNode }) {
  const href = externalUrl(source.url);
  const kind = source.evidence === 'fetched' ? 'Page retrieved' : 'Search snippet';
  return href ? (
    <a className="rich-source-link" href={href} target="_blank" rel="noopener noreferrer" title={`${kind} · ${source.domain}`}>
      {children}
    </a>
  ) : <span>{children}</span>;
}

export function SourceList({ sources }: { sources: readonly WebSource[] }) {
  if (!sources.length) return null;
  return (
    <details className="rich-sources">
      <summary>Web sources · {sources.length}</summary>
      <ol>
        {sources.map((source) => (
          <li key={source.source_id}>
            <SourceLink source={source}>{source.title}</SourceLink>
            <small>{source.domain} · {source.evidence === 'fetched' ? 'Page retrieved' : 'Search snippet'}
              {source.published_date ? ` · ${source.published_date}${source.publication_source === 'provider_estimate' ? ' (provider estimate)' : ''}` : ''}
            </small>
          </li>
        ))}
      </ol>
    </details>
  );
}

function AttachmentImage({ item, alt, onOpen }: { item: LibraryItem; alt: string; onOpen: () => void }) {
  const [image, setImage] = useState<{ key: string; url: string }>();
  const key = item.blobKey ?? `local-${item.id}`;
  const canRender = raster.test(item.mimeType ?? '') && (item.blobKey || item.storageStatus === 'desktop');
  useEffect(() => {
    if (!canRender) return;
    let active = true;
    let url: string | undefined;
    void getLocalFile(key).then((blob) => {
      if (!active || !blob || blob.size > 20_000_000) return;
      url = URL.createObjectURL(blob);
      setImage({ key, url });
    }).catch(() => {
      // The regular file preview can help reconnect a missing original.
    });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [canRender, key]);
  return (
    <button type="button" className="rich-attachment rich-attachment--image" onClick={onOpen}>
      {image?.key === key ? <img src={image.url} alt={alt || item.name} loading="lazy" /> : <><FileText size={14} /> {alt || item.name}</>}
    </button>
  );
}

interface RichMessageProps {
  content: string;
  richContent?: RichContent | null;
  streaming?: boolean;
  attachments?: ReadonlyMap<string, LibraryItem>;
  attachmentIds?: readonly string[];
  onOpenAttachment?: (item: LibraryItem) => void;
  onOpenArtifact?: (artifact: ArtifactRef) => void;
}

export const RichMessage = memo(function RichMessage({
  content, richContent, streaming = false, attachments, attachmentIds, onOpenAttachment, onOpenArtifact,
}: RichMessageProps) {
  const components = useMemo<Components>(() => {
    const sources = new Map<string, WebSource>();
    for (const source of richContent?.sources ?? []) {
      sources.set(source.source_id, source);
      for (const alias of source.alternate_ids ?? []) sources.set(alias, source);
    }
    const artifacts = new Map(richContent?.artifacts.map((artifact) => [artifact.id, artifact]));
    const selected = new Set(attachmentIds);
    const localItem = (url: string) => {
      const match = attachmentUrl.exec(url);
      const id = match?.[1].toLowerCase();
      return id && selected.has(id) ? attachments?.get(id) : undefined;
    };
    return {
      table: ({ children }) => <div className="rich-scroll" role="region" aria-label="Response table" tabIndex={0}><table>{children}</table></div>,
      pre: ({ children }) => {
        if (!isValidElement<{ className?: string; children?: string }>(children)) return <pre>{children}</pre>;
        const child = children.props;
        if (typeof child.children !== 'string') return <pre>{children}</pre>;
        const code = child.children.replace(/\n$/, '');
        const language = /^language-([\w+-]{1,32})$/.exec(child.className ?? '')?.[1].toLowerCase() ?? '';
        const fallback = <pre tabIndex={0}><code>{code}</code></pre>;
        // Wait for the final text before invoking chart or diagram parsers.
        if (streaming) return fallback;
        if (language === 'chart') {
          const chart = parseChart(code);
          if (chart) return <ResponseChart chart={chart} />;
        }
        return (
          <Suspense fallback={fallback}>
            {language === 'mermaid'
              ? <DiagramBlock key={code} code={code} />
              : <CodeBlock code={code} language={language} invalid={language === 'chart' ? 'Chart data is invalid.' : undefined} />}
          </Suspense>
        );
      },
      a: ({ href, children }) => {
        const id = citeUrl.exec(href ?? '')?.[1];
        const source = id && sources.get(id);
        if (source) return <SourceLink source={source}>{children}</SourceLink>;
        if (id) return <span title="Source was not verified">{children} <small>(unverified source)</small></span>;
        const artifactId = artifactUrl.exec(href ?? '')?.[1];
        const artifact = artifactId && artifacts.get(artifactId);
        if (artifact && onOpenArtifact) return <button type="button" className="rich-attachment" onClick={() => onOpenArtifact(artifact)}>{children}</button>;
        const item = localItem(href ?? '');
        if (item && onOpenAttachment) return <button type="button" className="rich-attachment" onClick={() => onOpenAttachment(item)}><FileText size={14} />{children}</button>;
        const url = externalUrl(href);
        return url ? <a href={url} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>;
      },
      img: ({ src, alt }) => {
        const item = localItem(src ?? '');
        return item && onOpenAttachment
          ? <AttachmentImage item={item} alt={alt ?? ''} onOpen={() => onOpenAttachment(item)} />
          : <span>{alt || 'Image'}</span>;
      },
    };
  }, [attachmentIds, attachments, onOpenArtifact, onOpenAttachment, richContent, streaming]);

  return <div className="rich-response">
    <Markdown skipHtml remarkPlugins={markdownPlugins} components={components} urlTransform={linkTarget}>{content}</Markdown>
    {!streaming && richContent?.artifacts.length && onOpenArtifact ? (
      <div className="rich-artifacts">
        {richContent.artifacts.map((artifact) => (
          <button type="button" className="rich-artifact-card" onClick={() => onOpenArtifact(artifact)} key={artifact.id}>
            <FileText size={17} /> <span>{artifact.title}<small>{artifact.format === 'html' ? 'HTML' : 'Markdown'} · v{artifact.revision}</small></span>
          </button>
        ))}
      </div>
    ) : null}
    {!streaming && richContent && <SourceList sources={richContent.sources} />}
  </div>;
});
