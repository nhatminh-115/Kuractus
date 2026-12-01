import { beforeEach, describe, expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  isDesktop: vi.fn(() => true),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => bridge.invoke(...args),
  isTauri: () => bridge.isDesktop(),
}));

import {
  canOpenConnectedFileInWindows,
  getFileAccessProvider,
  getDirectoryIndexSnapshot,
  indexDirectoryConnection,
  listDirectoryConnections,
  listDirectoryEntries,
  openIndexedFolderFile,
  openConnectedFileInWindows,
  pickDirectoryConnection,
  removeDirectoryConnection,
  searchDirectoryIndexes,
  supportsDirectoryPicker,
  type DirectoryConnection,
  type IndexedFolderFile,
} from '../lib/folderConnections';
import { libraryFileName, openLibraryFileInWindows } from '../lib/localFiles';

const connection: DirectoryConnection = { id: 'native-opaque-id', name: 'Research', createdAt: 1, updatedAt: 2 };

describe('Tauri desktop folder access provider', () => {
  beforeEach(() => bridge.invoke.mockReset());

  it('uses a native folder picker and returns an opaque connection reference', async () => {
    bridge.invoke.mockResolvedValue(connection);

    await expect(pickDirectoryConnection()).resolves.toEqual(connection);
    expect(bridge.invoke).toHaveBeenCalledWith('desktop_pick_folder');
    expect(supportsDirectoryPicker()).toBe(true);
  });

  it('browses native folders using relative paths and metadata only', async () => {
    const snapshot = {
      relativePath: 'papers',
      entries: [{ name: 'report.pdf', kind: 'file', relativePath: 'papers/report.pdf', size: 12, mimeType: 'application/pdf' }],
      truncated: false,
    };
    bridge.invoke.mockResolvedValue(snapshot);

    await expect(listDirectoryEntries(connection.id, 'papers')).resolves.toEqual(snapshot);
    expect(getFileAccessProvider().kind).toBe('desktop');
    expect(bridge.invoke).toHaveBeenCalledWith('desktop_list_folder_entries', {
      connectionId: connection.id,
      relativePath: 'papers',
    });
  });

  it.each(['notes.TXT', 'draft.md', 'paper.pdf', 'letter.docx', 'sheet.xlsx', 'slides.pptx'])(
    'delegates %s to Windows using only the connection and relative path',
    async (name) => {
      bridge.invoke.mockResolvedValue(undefined);
      expect(canOpenConnectedFileInWindows(name)).toBe(true);
      await openConnectedFileInWindows({ connectionId: connection.id, relativePath: `docs/${name}` });
      expect(bridge.invoke).toHaveBeenCalledWith('desktop_open_folder_file', {
        connectionId: connection.id, relativePath: `docs/${name}`,
      });
    },
  );

  it('does not advertise executable or shortcut files as native documents', () => {
    expect(canOpenConnectedFileInWindows('doc.txt.exe')).toBe(false);
    expect(canOpenConnectedFileInWindows('open.lnk')).toBe(false);
  });

  it.each(['notes.TXT', 'draft.md', 'paper.pdf', 'letter.docx', 'sheet.xlsx', 'slides.pptx'])(
    'opens the stored Library copy of %s without a Connected Folder path',
    async (name) => {
      bridge.invoke.mockResolvedValue(undefined);
      const fileId = '6ac33d67-b17a-4417-8b80-d153af6b5bdf';
      const fileName = libraryFileName({ name: 'Library display title', kind: 'FILE', detail: `Copied from connected folder · Library / QA / ${name}` });
      expect(fileName).toBe(name);
      await openLibraryFileInWindows(fileId, fileName);
      expect(bridge.invoke).toHaveBeenCalledWith('desktop_open_library_file', { fileId, fileName });
    },
  );

  it('lists and removes native folder references by opaque ID', async () => {
    bridge.invoke.mockResolvedValueOnce([connection]).mockResolvedValueOnce(undefined);

    await expect(listDirectoryConnections()).resolves.toEqual([connection]);
    await expect(removeDirectoryConnection(connection.id)).resolves.toBeUndefined();
    expect(bridge.invoke).toHaveBeenNthCalledWith(2, 'desktop_remove_folder', { connectionId: connection.id });
  });

  it('indexes metadata and reports progress without reading file content', async () => {
    const progress = vi.fn();
    bridge.invoke.mockResolvedValue({ indexedAt: 100, fileCount: 12, truncated: false });

    await expect(indexDirectoryConnection(connection, progress)).resolves.toEqual({ indexedAt: 100, fileCount: 12, truncated: false });
    expect(progress).toHaveBeenCalledWith(12);
    expect(bridge.invoke).toHaveBeenCalledWith('desktop_index_folder', { connectionId: connection.id });
  });

  it('loads the persisted native folder index snapshot', async () => {
    const snapshot = { indexedAt: 100, fileCount: 12, truncated: false };
    bridge.invoke.mockResolvedValue(snapshot);

    await expect(getDirectoryIndexSnapshot(connection.id)).resolves.toEqual(snapshot);
    expect(bridge.invoke).toHaveBeenCalledWith('desktop_get_folder_index_snapshot', { connectionId: connection.id });
  });

  it('searches the metadata index and reads bytes only for an explicit file open', async () => {
    const file: IndexedFolderFile = {
      connectionId: connection.id,
      connectionName: connection.name,
      relativePath: 'papers/report.txt',
      name: 'report.txt',
      size: 6,
      lastModified: 3,
      mimeType: 'text/plain',
    };
    bridge.invoke.mockResolvedValueOnce([file]).mockResolvedValueOnce({
      name: 'report.txt',
      mimeType: 'text/plain',
      bytesBase64: 'c2VjcmV0',
    });

    await expect(searchDirectoryIndexes('report')).resolves.toEqual([file]);
    const opened = await openIndexedFolderFile(file);
    const openedText = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(opened);
    });
    expect(openedText).toBe('secret');
    expect(bridge.invoke).toHaveBeenNthCalledWith(1, 'desktop_search_folder_indexes', { query: 'report', limit: 25 });
    expect(bridge.invoke).toHaveBeenNthCalledWith(2, 'desktop_read_folder_file', {
      connectionId: connection.id,
      relativePath: file.relativePath,
    });
  });
});
