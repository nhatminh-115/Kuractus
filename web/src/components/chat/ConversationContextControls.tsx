import { useEffect, useRef, useState } from 'react';
import { api } from '../../services/api';
import type { ConversationContextStatus } from '../../types';

const explanations: Record<ConversationContextStatus['availability'], string> = {
  active_run: 'Finish or stop the active run before compacting.',
  available: 'Create a local summary from older messages and keep the latest turns in full.',
  compacted: 'Context compacted. The next reply will use the summary and recent messages.',
  no_savings: 'A summary would take up more space than the current context.',
  too_short: 'This conversation has too few turns to compact.',
  up_to_date: 'The context is up to date.',
};

export function ConversationContextControls({ sessionId, runActive }: { sessionId: string; runActive: boolean }) {
  const [status, setStatus] = useState<ConversationContextStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [compacting, setCompacting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const mutation = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const observedMutation = mutation.current;
    setLoading(true);
    void api.fetchConversationContext(sessionId, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted && observedMutation === mutation.current) {
          setStatus(next);
          setError(null);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted && observedMutation === mutation.current) {
          setError('Could not check the conversation context.');
        }
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [sessionId, runActive, refresh]);

  const compact = async () => {
    mutation.current += 1;
    setCompacting(true);
    setError(null);
    try {
      setStatus(await api.compactConversationContext(sessionId));
    } catch {
      setError('Could not confirm compaction. Check the context before trying again.');
    } finally {
      setCompacting(false);
    }
  };

  return (
    <section className="conversation-context-controls" aria-label="Conversation history context">
      <strong>Conversation history</strong>
      {status ? (
        <>
          <p>{status.estimated_tokens.toLocaleString()} estimated tokens in conversation history</p>
          {status.compacted_at && typeof status.before_estimated_tokens === 'number' && typeof status.after_estimated_tokens === 'number' ? (
            <p>Last compaction <strong>{status.before_estimated_tokens.toLocaleString()} → {status.after_estimated_tokens.toLocaleString()}</strong> estimated tokens</p>
          ) : null}
        </>
      ) : null}
      <p role="status">{compacting ? 'Compacting conversation context…' : loading ? 'Checking conversation context…' : runActive ? explanations.active_run : status ? explanations[status.availability] : null}</p>
      {error ? <p role="alert">{error}</p> : null}
      <div>
        <button type="button" className="secondary-button" disabled={loading || compacting || runActive || Boolean(error) || status?.availability !== 'available'} onClick={() => void compact()}>
          Compact context now
        </button>
        {error || status?.availability === 'active_run' && !runActive ? (
          <button type="button" className="desktop-text-button" disabled={loading || compacting} onClick={() => setRefresh((value) => value + 1)}>Check context again</button>
        ) : null}
      </div>
      {status?.availability === 'available' ? <small>Keeps the latest {status.recent_turns} turns in full.</small> : null}
      {status?.compacted_messages ? <small>{status.compacted_messages} older messages summarized. The full chat remains available.</small> : null}
    </section>
  );
}
