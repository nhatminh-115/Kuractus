import { invoke, isTauri } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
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
  const [saving, setSaving] = useState(false);
  const [exportNotice, setExportNotice] = useState<{ kind: 'saved' | 'error'; message: string }>();
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    close.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  useEffect(() => {
    setRecord(undefined);
    setError(false);
    setExportNotice(undefined);
    const controller = new AbortController();
    api.fetchArtifact(sessionId, requested.id, controller.signal).then((artifact) => {
      if (!controller.signal.aborted) setRecord(artifact);
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [requested.id, sessionId]);
  useEffect(() => {
    if (exportNotice?.kind !== 'saved') return;
    const timer = window.setTimeout(() => setExportNotice(undefined), 4_000);
    return () => window.clearTimeout(timer);
  }, [exportNotice]);
  const frameDocument = useMemo(
    () => record?.format === 'html' ? buildArtifactDocument(record.content) : undefined,
    [record],
  );

  async function download() {
    if (!record || saving) return;
    const extension = frameDocument ? 'html' : 'md';
    const baseName = record.title.replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 100) || 'artifact';
    const filename = `${baseName}.${extension}`;
    const exportContent = frameDocument ?? record.content;
    setExportNotice(undefined);

    if (isTauri()) {
      setSaving(true);
      try {
        const selectedPath = await save({
          title: 'Save artifact',
          defaultPath: filename,
          filters: [{
            name: frameDocument ? 'HTML Document' : 'Markdown Document',
            extensions: [extension],
          }],
        });
        if (!selectedPath) return;
        await invoke('desktop_export_artifact', { path: selectedPath, content: exportContent });
        setExportNotice({ kind: 'saved', message: 'Saved artifact to file.' });
      } catch (err) {
        const detail = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
        setExportNotice({
          kind: 'error',
          message: detail || 'Could not save artifact file.',
        });
      } finally {
        setSaving(false);
      }
      return;
    }

    const url = URL.createObjectURL(new Blob([exportContent], {
      type: frameDocument ? 'text/html;charset=utf-8' : 'text/markdown;charset=utf-8',
    }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    setExportNotice({ kind: 'saved', message: 'Download started.' });
  }

  return (
    <aside className="artifact-preview" aria-label="Artifact preview" onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}>
      <header className="artifact-preview__header">
        <div>
          <h2>{record?.title ?? requested.title}</h2>
          {record && <small>{record.format === 'html' ? 'HTML' : 'Markdown'} · Version {record.revision}{record.revision !== requested.revision ? ` · Message linked version ${requested.revision}` : ''}</small>}
        </div>
        {record && (
          <button
            type="button"
            onClick={() => { void download(); }}
            disabled={saving}
            aria-label="Download artifact"
          >
            <Download size={17} />
          </button>
        )}
        <button ref={close} type="button" onClick={onClose} aria-label="Close artifact preview"><X size={19} /></button>
      </header>
      {exportNotice && (
        <p
          className={`artifact-preview__notice is-${exportNotice.kind}`}
          role={exportNotice.kind === 'error' ? 'alert' : 'status'}
        >
          {exportNotice.message}
        </p>
      )}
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
