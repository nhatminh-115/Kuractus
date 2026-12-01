import { invoke, isTauri } from '@tauri-apps/api/core';
import type { LibraryItem } from '../data/workspaceData';
import { api } from '../services/api';

const DB_NAME = 'aura-local-files';
const STORE_NAME = 'blobs';
const DB_VERSION = 1;

export function libraryFileName(item: Pick<LibraryItem, 'fileName' | 'detail' | 'kind' | 'name'>): string {
  if (item.fileName) return item.fileName;
  // Older Library references retained the original name in their import description.
  const original = item.detail.match(/^(?:Imported local file|Copied from connected folder) · (.+)$/)?.[1]?.split(/[\\/]/).at(-1)?.trim();
  if (original) return original;
  const extension = { PDF: 'pdf', DOCX: 'docx', XLSX: 'xlsx', PPTX: 'pptx', RTF: 'rtf', MD: 'md', CSV: 'csv', TXT: 'txt', JSON: 'json' };
  const suffix = extension[item.kind as keyof typeof extension];
  return suffix ? `${item.name}.${suffix}` : item.name;
}

export function openLibraryFileInWindows(fileId: string, fileName: string): Promise<void> {
  return invoke<void>('desktop_open_library_file', { fileId, fileName });
}

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is not supported in this environment'));
  }
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open local file database'));
  });
}

export async function putLocalFile(key: string, file: File): Promise<void> {
  if (isTauri()) {
    return api.uploadDesktopLibraryBlob(key.replace(/^local-/, ''), file);
  }
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(file, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Failed to save local file'));
  });
  db.close();
}

async function readBrowserFile(key: string): Promise<Blob | null> {
  const db = await openDb();
  const blob = await new Promise<Blob | null>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const request = tx.objectStore(STORE_NAME).get(key);
    request.onsuccess = () => resolve((request.result as Blob | undefined) ?? null);
    request.onerror = () => reject(request.error ?? new Error('Failed to read local file'));
  });
  db.close();
  return blob;
}

export async function getLocalFile(key: string): Promise<Blob | null> {
  if (isTauri()) {
    const desktopFile = await api.readDesktopLibraryBlob(key.replace(/^local-/, ''));
    if (desktopFile) return desktopFile;
  }
  return readBrowserFile(key);
}

export async function migrateDesktopLibrary(): Promise<string[]> {
  if (!isTauri()) return [];
  const db = await openDb();
  let keys: IDBValidKey[];
  try {
    keys = await new Promise((resolve, reject) => {
      const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAllKeys();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Could not read legacy Library keys.'));
    });
  } finally {
    db.close();
  }
  const migrated: string[] = [];
  for (const key of keys) {
    if (typeof key !== 'string' || !/^local-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(key)) continue;
    const id = key.slice('local-'.length);
    if (await api.hasDesktopLibraryBlob(id)) continue;
    const file = await readBrowserFile(key);
    if (file) {
      await api.uploadDesktopLibraryBlob(id, file);
      migrated.push(id);
    }
  }
  return migrated;
}

export async function deleteLocalFile(key: string): Promise<void> {
  if (isTauri()) await api.deleteDesktopLibraryBlob(key.replace(/^local-/, ''));
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Failed to delete local file'));
  });
  db.close();
}
