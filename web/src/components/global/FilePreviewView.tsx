import { ExternalLink, FileText, FolderOpen } from 'lucide-react';
import type { ConnectedFileLocation } from '../../lib/folderConnections';

export interface FilePreviewRecord {
  id: string;
  name: string;
  url: string;
  mimeType: string;
  virtualPath: string;
  sourceFile?: File;
  connectedFile?: ConnectedFileLocation;
}

interface FilePreviewViewProps {
  preview: FilePreviewRecord;
  onOpenExternal?: () => void;
  externalLabel?: string;
  onImportCopy?: (file: File, sourcePath: string) => void;
}

export function FilePreviewView({ preview, onOpenExternal, externalLabel = 'Open in browser', onImportCopy }: FilePreviewViewProps) {
  const image = preview.mimeType.startsWith('image/');
  const html = preview.mimeType === 'text/html' || preview.name.toLowerCase().endsWith('.html');
  const pdf = preview.mimeType === 'application/pdf';
  const embeddable = image || pdf || html;

  return (
    <section className="file-preview-view">
      <header className="file-preview-header">
        <div className="file-preview-title">
          <span className="file-preview-icon"><FileText size={19} /></span>
          <div><strong>{preview.name}</strong><span><FolderOpen size={13} /> {preview.virtualPath}</span></div>
        </div>
        <div className="file-preview-actions">
          {preview.sourceFile && onImportCopy ? <button className="secondary-button secondary-button--lg" type="button" onClick={() => onImportCopy(preview.sourceFile!, preview.virtualPath)}>Copy to Library</button> : null}
          {embeddable && onOpenExternal ? <button className="secondary-button secondary-button--lg" type="button" onClick={onOpenExternal}><ExternalLink size={16} /> {externalLabel}</button> : null}
        </div>
      </header>
      {preview.sourceFile && onImportCopy ? <p className="file-preview-source-note">Copying keeps a browser-local Library copy. The original file stays in the connected folder.</p> : null}
      <div className="file-preview-canvas">
        {image ? <img src={preview.url} alt={preview.name} /> : null}
        {!image && embeddable ? <iframe src={preview.url} title={preview.name} {...(html ? { sandbox: '' } : {})} /> : null}
        {!embeddable ? (
          <div className="file-preview-unsupported"><FileText size={38} /><strong>Preview is not available for this file type.</strong>
            {onOpenExternal ? <button className="primary-soft-button" type="button" onClick={onOpenExternal}>Open file</button> : <span>Kuractus cannot open this file type. Find it in the original connected folder.</span>}
          </div>
        ) : null}
      </div>
    </section>
  );
}
