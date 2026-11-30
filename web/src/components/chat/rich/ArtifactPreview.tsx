import { Download, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../services/api';
import type { ArtifactRecord, ArtifactRef } from '../../../types';
import { buildArtifactDocument } from './artifactDocument';
import { RichMessage, SourceList } from './RichMessage';

export default function ArtifactPreview({ requested, sessionId, onClose }: {
  requested: ArtifactRef;
  sessionId: string;
  onClose: () => void;
}) {
  const [record, setRecord] = useState<ArtifactRecord>();
  const [error, setError] = useState(false);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    close.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    api.fetchArtifact(sessionId, requested.id, controller.signal).then((artifact) => {
      if (!controller.signal.aborted) setRecord(artifact);
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [requested.id, sessionId]);
  const frameDocument = useMemo(
    () => record?.format === 'html' ? buildArtifactDocument(record.content) : undefined,
    [record],
  );

  function download() {
    if (!record) return;
    const url = URL.createObjectURL(new Blob([frameDocument ?? record.content], {
      type: frameDocument ? 'text/html;charset=utf-8' : 'text/markdown;charset=utf-8',
    }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = (record.title.replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 100) || 'artifact') + (frameDocument ? '.html' : '.md');
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }

  return (
    <aside className="artifact-preview" aria-label="Artifact preview" onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}>
      <header className="artifact-preview__header">
        <div>
          <h2>{record?.title ?? requested.title}</h2>
          {record && <small>{record.format === 'html' ? 'HTML' : 'Markdown'} · Version {record.revision}{record.revision !== requested.revision ? ` · Message linked version ${requested.revision}` : ''}</small>}
        </div>
        {record && <button type="button" onClick={download} aria-label="Download artifact"><Download size={17} /></button>}
        <button ref={close} type="button" onClick={onClose} aria-label="Close artifact preview"><X size={19} /></button>
      </header>
      {error && <p role="alert">This artifact could not be opened.</p>}
      {!record && !error && <p role="status">Loading artifact…</p>}
      {record && frameDocument && <>
        <iframe title={record.title} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={frameDocument} />
        <div className="artifact-preview__sources"><SourceList sources={record.sources} /></div>
      </>}
      {record && !frameDocument && <div className="artifact-preview__document">
        <RichMessage content={record.content} richContent={{ sources: record.sources, artifacts: [] }} />
      </div>}
    </aside>
  );
}
