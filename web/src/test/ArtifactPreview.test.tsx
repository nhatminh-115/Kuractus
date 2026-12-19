import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tauriState = vi.hoisted(() => ({
  desktop: true,
  invoke: vi.fn(),
  save: vi.fn(),
  fetchArtifact: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => tauriState.desktop,
  invoke: (...args: unknown[]) => tauriState.invoke(...args),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: (...args: unknown[]) => tauriState.save(...args),
}));

vi.mock('../services/api', () => ({
  api: {
    fetchArtifact: (...args: unknown[]) => tauriState.fetchArtifact(...args),
  },
}));

import ArtifactPreview from '../components/chat/rich/ArtifactPreview';
import type { ArtifactRef } from '../types';

const requestedArtifact: ArtifactRef = {
  id: 'art-1',
  title: 'DeepSeek Report: 2026!',
  kind: 'report',
  format: 'markdown',
  revision: 1,
  project_name: null,
  sha256: '0'.repeat(64),
  created_at: '2026-12-05T00:00:00Z',
  updated_at: '2026-12-05T00:00:00Z',
};

describe('ArtifactPreview download', () => {
  beforeEach(() => {
    tauriState.desktop = true;
    tauriState.invoke.mockReset();
    tauriState.save.mockReset();
    tauriState.fetchArtifact.mockReset();
    tauriState.fetchArtifact.mockResolvedValue({
      ...requestedArtifact,
      session_id: 'sess-1',
      content: '| Model | Context |\n| --- | --- |\n| DeepSeek | 1M |',
      sources: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('uses native save dialog and desktop_export_artifact in Tauri desktop', async () => {
    tauriState.save.mockResolvedValue('C:\\Users\\Minh\\Downloads\\DeepSeek Report 2026.md');
    tauriState.invoke.mockResolvedValue(undefined);

    render(
      <ArtifactPreview
        requested={requestedArtifact}
        sessionId="sess-1"
        onClose={vi.fn()}
      />,
    );

    const downloadButton = await screen.findByRole('button', { name: 'Download artifact' });
    fireEvent.click(downloadButton);

    await waitFor(() => {
      expect(tauriState.save).toHaveBeenCalledWith({
        title: 'Save artifact',
        defaultPath: 'DeepSeek Report 2026.md',
        filters: [{ name: 'Markdown Document', extensions: ['md'] }],
      });
      expect(tauriState.invoke).toHaveBeenCalledWith('desktop_export_artifact', {
        path: 'C:\\Users\\Minh\\Downloads\\DeepSeek Report 2026.md',
        content: '| Model | Context |\n| --- | --- |\n| DeepSeek | 1M |',
      });
      expect(screen.getByRole('status')).toHaveTextContent('Saved artifact to file.');
    });
  });

  it('handles Tauri save cancellation without invoking export or showing an error', async () => {
    tauriState.save.mockResolvedValue(null);

    render(
      <ArtifactPreview
        requested={requestedArtifact}
        sessionId="sess-1"
        onClose={vi.fn()}
      />,
    );

    const downloadButton = await screen.findByRole('button', { name: 'Download artifact' });
    fireEvent.click(downloadButton);

    await waitFor(() => expect(tauriState.save).toHaveBeenCalledTimes(1));
    expect(tauriState.invoke).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('surfaces inline error feedback when desktop_export_artifact fails', async () => {
    tauriState.save.mockResolvedValue('C:\\Users\\Minh\\Downloads\\report.md');
    tauriState.invoke.mockRejectedValue(new Error('Disk is read-only.'));

    render(
      <ArtifactPreview
        requested={requestedArtifact}
        sessionId="sess-1"
        onClose={vi.fn()}
      />,
    );

    const downloadButton = await screen.findByRole('button', { name: 'Download artifact' });
    fireEvent.click(downloadButton);

    expect(await screen.findByRole('alert')).toHaveTextContent('Disk is read-only.');
  });

  it('falls back to attaching and clicking a Blob anchor in regular browsers', async () => {
    tauriState.desktop = false;
    const origCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const origRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    const createUrl = vi.fn(() => 'blob:kuractus-test');
    const revokeUrl = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createUrl, configurable: true, writable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeUrl, configurable: true, writable: true });
    const appendSpy = vi.spyOn(document.body, 'appendChild');
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      render(
        <ArtifactPreview
          requested={requestedArtifact}
          sessionId="sess-1"
          onClose={vi.fn()}
        />,
      );

      const downloadButton = await screen.findByRole('button', { name: 'Download artifact' });
      fireEvent.click(downloadButton);

      expect(tauriState.save).not.toHaveBeenCalled();
      expect(tauriState.invoke).not.toHaveBeenCalled();
      expect(createUrl).toHaveBeenCalledTimes(1);
      expect(appendSpy).toHaveBeenCalled();
      const anchor = appendSpy.mock.calls.find(([node]) => node instanceof HTMLAnchorElement)?.[0] as HTMLAnchorElement;
      expect(anchor.download).toBe('DeepSeek Report 2026.md');
      expect(anchor.href).toBe('blob:kuractus-test');
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(anchor.isConnected).toBe(false);
      expect(revokeUrl).not.toHaveBeenCalled();
    } finally {
      if (origCreate) Object.defineProperty(URL, 'createObjectURL', origCreate);
      else delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
      if (origRevoke) Object.defineProperty(URL, 'revokeObjectURL', origRevoke);
      else delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
    }
  });
});
