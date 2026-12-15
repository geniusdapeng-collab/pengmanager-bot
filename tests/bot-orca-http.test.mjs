import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { hashAdminPassword } from '../src/security/admin-auth.mjs';
import { createBotCore } from '../src/bot/core.mjs';
import { createBotHttp } from '../src/bot/http.mjs';

const owner = { workspaceId: 'workspace', projectId: 'project', actorId: 'owner', role: 'owner' };
const now = Date.parse('2026-12-15T00:00:00Z');
const password = 'orca-isolated-password';
const ownerPasswordHash = await hashAdminPassword(password);

async function host(t) {
  const core = createBotCore({ clock: () => now });
  let handler;
  const server = createServer(async (request, response) => {
    if (await handler(request, response)) return;
    response.writeHead(404, { 'Content-Type': 'text/plain' });
    response.end('host fallback');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  handler = createBotHttp({ core, ctx: owner, ownerPasswordHash, origin, clock: () => now });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    core.close();
  });
  const request = (path, options) => fetch(origin + path, { redirect: 'manual', ...options });
  async function login() {
    const response = await request('/api/bot/v1/session', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
    });
    assert.equal(response.status, 201);
    const rawCookie = response.headers.get('set-cookie');
    return { cookie: rawCookie.split(';', 1)[0], session: await response.json() };
  }
  return { core, origin, request, login };
}

function writeHeaders(origin, auth, key, add = {}) {
  return { Origin: origin, 'Content-Type': 'application/json', Cookie: auth.cookie,
    'X-CSRF-Token': auth.session.csrfToken, 'Idempotency-Key': key, ...add };
}

test('the Orca entry requires the owner session and uses its target, plan, and readback flow', async t => {
  const { origin, request, login } = await host(t);
  assert.equal((await request('/api/bot/v1/orca/home')).status, 401);
  const auth = await login();
  const shell = await request('/bot/');
  assert.equal(shell.status, 200);
  assert.match(await shell.text(), /主 Bot/u);
  const home = await request('/api/bot/v1/orca/home', { headers: { Cookie: auth.cookie } });
  assert.equal(home.status, 200);
  const initial = await home.json();
  assert.deepEqual(initial.roles.map(role => role.id), ['main', 'editor', 'video', 'growth']);
  assert.equal(initial.dataMode, 'fixture');

  const post = (path, body, key, add = {}) => request(`/api/bot/v1${path}`, {
    method: 'POST', headers: writeHeaders(origin, auth, key, add), body: JSON.stringify(body),
  });
  const query = await post('/orca/messages', { text: '上周那篇采购短文写到哪了？不要新建任务', target: 'main' }, 'orca-http-query-1');
  assert.equal(query.status, 200);
  const queried = await query.json();
  assert.equal(queried.intent, 'status');
  assert.equal(queried.newTasks, 0);
  assert.equal((await (await request('/api/bot/v1/tasks', { headers: { Cookie: auth.cookie } })).json()).items.length, 0);

  const planResponse = await post('/orca/messages', { text: '给店里写一篇采购短文', target: 'editor' }, 'orca-http-plan-1');
  assert.equal(planResponse.status, 200);
  const planMessage = await planResponse.json();
  assert.equal(planMessage.intent, 'plan');
  assert.equal(planMessage.plan.state, 'draft');
  assert.equal((await (await request('/api/bot/v1/tasks', { headers: { Cookie: auth.cookie } })).json()).items.length, 0);

  const committed = await post(`/orca/plans/${planMessage.plan.id}/commit`, {}, 'orca-http-commit-1',
    { 'If-Match': String(planMessage.plan.version) });
  assert.equal(committed.status, 202);
  const receipt = await committed.json();
  assert.equal(receipt.plan.state, 'committed');
  assert.match(receipt.taskId, /^task-/u);
  const tasks = await (await request('/api/bot/v1/tasks', { headers: { Cookie: auth.cookie } })).json();
  assert.equal(tasks.items.length, 1);

  const retried = await post(`/orca/plans/${planMessage.plan.id}/commit`, {}, 'orca-http-commit-2',
    { 'If-Match': String(planMessage.plan.version) });
  assert.equal(retried.status, 202);
  assert.equal((await retried.json()).taskId, receipt.taskId);
  assert.equal((await (await request('/api/bot/v1/tasks', { headers: { Cookie: auth.cookie } })).json()).items.length, 1);

  const refreshed = await (await request('/api/bot/v1/orca/home', { headers: { Cookie: auth.cookie } })).json();
  assert.equal(refreshed.messages.find(message => message.plan?.id === planMessage.plan.id).plan.state, 'committed');
  assert.equal(refreshed.counts.waiting, 1);
  const dashboard = await (await request('/api/bot/v1/dashboard', { headers: { Cookie: auth.cookie } })).json();
  assert.equal(dashboard.orca.messages.length, 2);

  const video = await post('/orca/messages', { text: '把这篇文章做成45秒视频，先别发布', target: 'video' }, 'orca-http-video-1');
  assert.equal(video.status, 200);
  const preflight = await video.json();
  assert.equal(preflight.intent, 'video_preflight');
  assert.equal(preflight.videoPreflight.launched, false);
  assert.equal(preflight.newTasks, 0);
  assert.equal((await (await request('/api/bot/v1/tasks', { headers: { Cookie: auth.cookie } })).json()).items.length, 1);

  assert.equal((await request('/api/bot/v1/orca/messages', {
    method: 'POST', headers: writeHeaders(origin, auth, 'orca-http-csrf-1', { 'X-CSRF-Token': '' }),
    body: JSON.stringify({ text: '只查进度', target: 'main' }),
  })).status, 403);
  assert.equal((await request('/api/bot/v1/orca/messages', {
    method: 'POST', headers: writeHeaders(origin, auth, 'orca-http-origin-1', { Origin: 'https://other.example' }),
    body: JSON.stringify({ text: '只查进度', target: 'main' }),
  })).status, 403);
  const denied = await post('/orca/messages', { text: '写一篇短文', target: 'growth', mode: 'plan' }, 'orca-http-denied-1');
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, 'ORCA_PERMISSION_DENIED');
});
