import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, until, mockWorker, addWorker, adminLogin } from './helpers.js';
import { json } from '../src/security.js';

const declare = (f, id, output = 128, vision = 0) =>
  f.db.prepare('INSERT INTO models VALUES (?,?,?,?,?,?)').run(id, 32768, output, 1, 1024, vision);
const route = (f, headers, source, target) =>
  f.app.inject({
    method: 'PUT',
    url: `/admin/api/model-routes/${encodeURIComponent(source)}`,
    headers,
    payload: { target },
  });

test('Redirection : les demandes en attente sur un modèle remplacé basculent vers le nouveau', async (t) => {
  const f = await fixture(t);
  const headers = await adminLogin(f);
  declare(f, 'qwen-old', 128);
  declare(f, 'qwen-new', 64);
  const waiting = (await f.inject('/v1/jobs', { ...f.request, model: 'qwen-old', max_tokens: 100 })).json();
  const worker = await mockWorker(t, { models: ['qwen-new'] });
  addWorker(f, worker, 2, ['qwen-new']);
  await f.scheduler.tick();
  assert.equal(f.service.get(waiting.id).status, 'queued');

  const created = await route(f, headers, 'qwen-old', 'qwen-new');
  assert.equal(created.statusCode, 200);
  assert.deepEqual(created.json(), { source: 'qwen-old', target: 'qwen-new', rerouted: 1, failed: 0 });
  await until(() => f.service.get(waiting.id).status === 'succeeded');
  // The worker receives the new model name, with an output limit it accepts.
  assert.equal(worker.requests[0].model, 'qwen-new');
  assert.equal(worker.requests[0].max_tokens, 64);
  const job = f.service.get(waiting.id);
  assert.equal(job.model, 'qwen-new');
  assert.equal(job.requested_model, 'qwen-old');

  // Applications not yet updated keep working, even with a key limited to the former model.
  f.db
    .prepare('UPDATE api_keys SET restrictions=? WHERE id=?')
    .run(json({ models: ['qwen-old'], ips: [], modes: [] }), f.key);
  const later = await f.inject('/v1/chat/completions', { ...f.request, model: 'qwen-old', max_tokens: 500 });
  assert.equal(later.statusCode, 200, later.body);
  assert.equal(worker.requests[1].model, 'qwen-new');
  assert.equal(worker.requests[1].max_tokens, 64);
  const status = (await f.inject('/v1/workers/status')).json().data.find((m) => m.model === 'qwen-old');
  assert.equal(status.workers, 1);

  const snapshot = (await f.app.inject({ url: '/admin/api/snapshot', headers })).json();
  assert.deepEqual(
    snapshot.model_routes.map((r) => [r.source, r.target]),
    [['qwen-old', 'qwen-new']],
  );
  assert.equal(snapshot.jobs.find((j) => j.id === waiting.id).requested_model, 'qwen-old');
});

test('Redirection : chaînes aplaties, cycles refusés, noms libres et suppression', async (t) => {
  const f = await fixture(t);
  const headers = await adminLogin(f);
  for (const id of ['a', 'b', 'c']) declare(f, id);
  const unprotected = await f.app.inject({
    method: 'PUT',
    url: '/admin/api/model-routes/a',
    headers: { cookie: headers.cookie },
    payload: { target: 'b' },
  });
  assert.equal(unprotected.statusCode, 403);
  assert.equal((await route(f, headers, 'a', 'b')).statusCode, 200);
  assert.equal((await route(f, headers, 'b', 'c')).statusCode, 200);
  const cycle = await route(f, headers, 'c', 'a');
  assert.equal(cycle.statusCode, 400);
  assert.equal(cycle.json().error.code, 'route_cycle');
  assert.equal((await route(f, headers, 'a', 'missing')).json().error.code, 'unknown_model');
  // A name that was never declared, such as a repository identifier, can be redirected too.
  const free = await route(f, headers, 'Org/Model-8B', 'b');
  assert.equal(free.statusCode, 200);
  assert.equal(free.json().target, 'c');
  const routes = () =>
    f.db
      .prepare('SELECT source, target FROM model_routes ORDER BY source')
      .all()
      .map((r) => `${r.source}>${r.target}`);
  assert.deepEqual(routes(), ['Org/Model-8B>c', 'a>c', 'b>c']);
  assert.equal(f.service.validate({ ...f.request, model: 'Org/Model-8B' }, 'async', f.auth()).model.id, 'c');

  const remove = (source) =>
    f.app.inject({ method: 'DELETE', url: `/admin/api/model-routes/${encodeURIComponent(source)}`, headers });
  assert.equal((await remove('b')).statusCode, 200);
  assert.equal((await remove('b')).statusCode, 404);
  assert.deepEqual(routes(), ['Org/Model-8B>c', 'a>c']);
  assert.ok(f.db.prepare("SELECT 1 FROM audit WHERE action = 'model-route.delete' AND target = 'b'").get());
});

test('Redirection : refus explicite si la destination ne peut pas servir, reprise après échec', async (t) => {
  const f = await fixture(t);
  const headers = await adminLogin(f);
  declare(f, 'text-only');
  const image = {
    ...f.request,
    messages: [
      {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
      },
    ],
  };
  const failing = await mockWorker(t, { status: 503 });
  const failingId = addWorker(f, failing);
  const retried = (await f.inject('/v1/jobs', f.request)).json();
  await until(
    () => f.service.get(retried.id).attempts === 1 && f.service.get(retried.id).status === 'queued',
  );
  f.db.prepare('UPDATE workers SET enabled = 0 WHERE id = ?').run(failingId);
  const visual = (await f.inject('/v1/jobs', image)).json();

  const created = (await route(f, headers, 'test-model', 'text-only')).json();
  assert.equal(created.failed, 1);
  assert.equal(created.rerouted, 1);
  const refused = f.service.get(visual.id);
  assert.equal(refused.status, 'failed');
  assert.equal(JSON.parse(refused.error).code, 'vision_unsupported');

  // The job put back in the queue after the failure is served by the new model.
  const worker = await mockWorker(t, { models: ['text-only'] });
  addWorker(f, worker, 1, ['text-only']);
  await until(() => {
    f.scheduler.tick();
    return f.service.get(retried.id).status === 'succeeded';
  });
  assert.equal(worker.requests[0].model, 'text-only');
});
