export const CREATED_TEST_SESSION_ID = 'test-server-session-id';

export function mockSessionCreate(url: string, init?: RequestInit): Response | undefined {
  if (init?.method !== 'POST' || !url.endsWith('/v1/sessions')) return undefined;
  const requested = JSON.parse(String(init.body));
  const time = new Date().toISOString();
  return new Response(JSON.stringify({
    id: CREATED_TEST_SESSION_ID,
    title: requested.title,
    project_name: requested.project_name,
    created_at: time,
    updated_at: time,
  }), { status: 201 });
}
