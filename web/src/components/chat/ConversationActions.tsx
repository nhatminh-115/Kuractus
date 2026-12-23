import { useEffect, useState, type MouseEvent } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { confirm } from '@tauri-apps/plugin-dialog';
import type { ChatThreadRecord } from '../../data/workspaceData';

export function useConversationActions(
  threads: ChatThreadRecord[],
  onRename?: (id: string, title: string) => Promise<void>,
  onDelete?: (id: string) => Promise<void>,
) {
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menu]);

  function openMenu(event: MouseEvent, id: string) {
    if ((!onRename && !onDelete) || busy) return;
    event.preventDefault();
    setMenu({ id, x: Math.max(0, Math.min(event.clientX, window.innerWidth - 210)), y: Math.max(0, Math.min(event.clientY, window.innerHeight - 118)) });
  }

  function beginRename(id: string) {
    const thread = threads.find((item) => item.id === id);
    setMenu(null);
    if (!thread) return;
    setEditingId(id);
    setTitle(thread.title);
    setError(null);
  }

  async function saveRename(id: string) {
    if (!title.trim() || !onRename || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onRename(id, title.trim());
      setEditingId(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function deleteThread(id: string) {
    const thread = threads.find((item) => item.id === id);
    setMenu(null);
    if (!thread || !onDelete || busy) return;
    setError(null);
    setBusy(true);
    try {
      const message = `Delete “${thread.title}”? This removes its messages, runs, and chat-owned items. Other chats and shared project data are kept.`;
      const accepted = isTauri()
        ? await confirm(message, { title: 'Delete conversation', kind: 'warning', okLabel: 'Delete' })
        : window.confirm(message);
      if (accepted) await onDelete(id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return {
    openMenu, beginRename, deleteThread, editingId, title, setTitle, busy, saveRename,
    cancelRename: () => setEditingId(null),
    feedback: <>
      {error ? <div className="chat-thread-action-error" role="alert">{error}</div> : null}
      {menu ? (
        <div className="chat-thread-context-menu" role="menu" style={{ left: menu.x, top: menu.y }} onPointerDown={(event) => event.stopPropagation()}>
          {onRename ? <button type="button" role="menuitem" onClick={() => beginRename(menu.id)}>Rename chat</button> : null}
          {onDelete ? <button type="button" role="menuitem" onClick={() => void deleteThread(menu.id)}>Delete chat</button> : null}
        </div>
      ) : null}
    </>,
  };
}
