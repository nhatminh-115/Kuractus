import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ChatConnectionError } from '../services/api';

const accepted = { run_id: 'saved-run', session_id: 'session', status: 'completed', response: 'Recovered.' };
const success = () => new Response(JSON.stringify(accepted));

describe('Durable chat transport recovery', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('recovers an accepted turn after the first response is lost', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new TypeError('Connection lost')).mockResolvedValueOnce(success());
    vi.stubGlobal('fetch', fetch);
    const reconnecting = vi.fn();
    const pending = api.sendChat('session', 'Follow up', undefined, 'deepseek:deepseek-flash', 'high', [], {}, [], 'stable-turn', {
      onReconnect: reconnecting,
    });
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual(accepted);
    expect(reconnecting).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/v1/chat', '/v1/chat/turns/session/stable-turn']);
  });

  it('resubmits only when lookup confirms the turn is missing, using the same payload', async () => {
    const fetch = vi.fn()
      .mockRejectedValueOnce(new DOMException('Timeout', 'TimeoutError'))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(success());
    vi.stubGlobal('fetch', fetch);
    const pending = api.sendChat('session', 'Follow up', undefined, 'deepseek:deepseek-flash', 'instant', [], {}, [], 'stable-turn');
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual(accepted);
    expect(fetch.mock.calls[0][1].body).toEqual(fetch.mock.calls[2][1].body);
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toMatchObject({ client_turn_id: 'stable-turn', model_override: 'deepseek:deepseek-flash' });
  });

  it('caps outage retries and supports manual reconnection to the same turn', async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError('Disconnected'));
    vi.stubGlobal('fetch', fetch);
    const check = expect(api.sendChat('session', 'Follow up', undefined, null, null, [], {}, [], 'stable-turn')).rejects.toBeInstanceOf(ChatConnectionError);
    await vi.runAllTimersAsync();
    await check;
    expect(fetch).toHaveBeenCalledTimes(4);
    fetch.mockResolvedValueOnce(success());
    await expect(api.sendChat('session', 'Follow up', undefined, null, null, [], {}, [], 'stable-turn', { reconnect: true })).resolves.toEqual(accepted);
    expect(fetch.mock.calls.filter(([url]) => url === '/v1/chat')).toHaveLength(1);
  });

  it('never replays a stopped turn', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    const check = expect(api.sendChat('session', 'Stopping', undefined, null, null, [], {}, [], 'stable-turn', {
      reconnect: true, maySubmit: () => false,
    })).rejects.toBeInstanceOf(ChatConnectionError);
    await vi.runAllTimersAsync();
    await check;
    expect(fetch.mock.calls.every(([url]) => url === '/v1/chat/turns/session/stable-turn')).toBe(true);
  });

  it.each([401, 403, 502])('leaves structured HTTP %s failures actionable', async (status) => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'ModelProviderError', message: 'Check provider credentials.' }), { status }));
    vi.stubGlobal('fetch', fetch);
    await expect(api.sendChat('session', 'Follow up')).rejects.toMatchObject({ status, code: 'ModelProviderError' });
    expect(fetch).toHaveBeenCalledOnce();
  });
});
