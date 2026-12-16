import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { basename, resolve } from 'node:path';

const base = new URL(process.env.DAYMARK_URL);
assert.equal(base.hostname, '127.0.0.1');
async function ask(method, path, { status = 200, body, etag, code } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (etag) headers['If-Match'] = etag;
  const response = await fetch(new URL('/api' + path, base), {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = response.status === 204 ? undefined : await response.json();
  assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
  if (code) assert.equal(data.error.code, code);
  return { data, tag: response.headers.get('etag') };
}
const get = path => ask('GET', path);
const listed = () => get('/tasks');
const task = async (title, notes) => (await ask('POST', '/tasks', { body: { title, notes } })).data;

await ask('GET', '/tasks?state=dreaming', { status: 400, code: 'invalid_state' });
for (const state of ['active', 'completed', 'trashed']) await get('/tasks?state=' + state);
for (const body of [{ title: '  ' }, { title: 'x'.repeat(501) }, { title: 'Valid', notes: 'x'.repeat(20001) }, null]) {
  await ask('POST', '/tasks', { status: 400, body });
}
let a = await task('  Read API contract  ', 'line one\nline two');
assert.equal(a.title, 'Read API contract');
const b = await task('Keep this active');
a = (await listed()).data.tasks.find(t => t.id === a.id);
const first = '/tasks/' + a.id;
const missing = '/tasks/' + randomUUID();
const completed = { state: 'completed' };
const edit = { title: 'Updated' };
await ask('PATCH', first, { body: {}, status: 400, code: 'empty_update' });
await ask('PATCH', first, { body: { state: 'trashed' }, status: 400, code: 'invalid_state' });
await ask('PATCH', first, { body: edit, status: 428 });
await ask('PATCH', missing, { body: edit, etag: a.etag, status: 404 });
await ask('DELETE', missing, { etag: a.etag, status: 404 });
await ask('POST', missing + '/restore', { etag: a.etag, status: 404 });
await ask('POST', first + '/restore', { etag: a.etag, status: 409, code: 'task_not_trashed' });
const old = a;
a = (await ask('PATCH', first, { body: completed, etag: a.etag })).data;
assert.equal(a.state, 'completed');
const edited = (await ask('PATCH', first, { body: { notes: 'line one\nline two' }, etag: a.etag })).data;
assert.equal(edited.completed_at, a.completed_at);
a = edited;
const repeat = (await ask('PATCH', first, { body: completed, etag: old.etag })).data;
assert.deepEqual(repeat, a);
await ask('PATCH', first, { body: edit, etag: old.etag, status: 412, code: 'stale_resource' });
await ask('DELETE', first, { etag: old.etag, status: 412, code: 'stale_resource' });
a = (await ask('DELETE', first, { etag: a.etag })).data;
assert.equal(a.state_before_trash, 'completed');
await ask('PATCH', first, { body: edit, etag: a.etag, status: 409, code: 'task_in_trash' });
await ask('DELETE', first, { etag: a.etag, status: 409, code: 'task_in_trash' });
await ask('POST', first + '/restore', { etag: old.etag, status: 412, code: 'stale_resource' });
const trashed = a;
a = (await ask('POST', first + '/restore', { etag: a.etag })).data;
assert.equal(a.state, 'completed');
assert.equal((await get('/tasks?q=LINE%20TWO')).data.tasks[0].id, a.id);
assert.equal((await get('/tasks?q=Keep')).data.tasks[0].id, b.id);
const list = await listed();
const orderedIds = list.data.tasks.filter(t => t.state === 'active').map(t => t.id);
assert.ok(orderedIds.length > 1);
assert.equal((await ask('PUT', '/tasks/order', { etag: list.tag, body: { ids: orderedIds } })).tag, list.tag);
await ask('PUT', '/tasks/order', { etag: list.tag, body: { ids: orderedIds.slice(1) }, status: 400, code: 'invalid_order' });
await ask('PUT', '/tasks/order', { etag: list.tag, body: { ids: orderedIds.map(() => b.id) }, status: 400, code: 'invalid_order' });
await ask('PUT', '/tasks/order', { etag: list.tag, body: { ids: orderedIds.map(id => id === b.id ? randomUUID() : id) }, status: 400, code: 'invalid_order' });
await ask('PUT', '/tasks/order', { etag: '"list:0"', body: { ids: [] }, status: 412, code: 'stale_resource' });
await ask('DELETE', '/trash', { etag: '"list:0"', status: 412, code: 'stale_resource' });
assert.equal((await ask('DELETE', '/trash', { etag: list.tag })).data.deleted, 0);

const snapshot = (await get('/export')).data;
assert.equal(snapshot.format_version, 1);
const now = snapshot.exported_at;
const valid = { ...old, notes: '', active_position: 0 };
delete valid.etag;
const malformed = [
  [{ ...snapshot, exported_at: 'yesterday' }, 'invalid_export'],
  [{ ...snapshot, tasks: [{ ...valid, title: '  ' }] }, 'invalid_title'],
  [{ ...snapshot, tasks: [{ ...valid, title: 'é'.repeat(501) }] }, 'invalid_title'],
  [{ ...snapshot, tasks: [{ ...valid, notes: 'a'.repeat(20001) }] }, 'invalid_notes'],
  [{ ...snapshot, tasks: [{ ...valid, id: 'not-a-uuid' }] }, 'invalid_task_id'],
  [{ ...snapshot, tasks: [valid, valid] }, 'invalid_task_id'],
  [{ ...snapshot, tasks: [{ ...valid, active_position: -1 }] }, 'invalid_export'],
  [{ ...snapshot, tasks: [{ ...valid, created_at: 'yesterday' }] }, 'invalid_export'],
  [{ ...snapshot, tasks: [{ ...valid, active_position: 1 }] }, 'invalid_order'],
  [{ ...snapshot, tasks: [valid, { ...valid, id: b.id }] }, 'invalid_order'],
  [{ ...snapshot, tasks: [{ ...valid, completed_at: now }] }, 'invalid_export'],
  [{ ...snapshot, tasks: [{ ...valid, completed_at: 'yesterday' }] }, 'invalid_export'],
  [{ ...snapshot, tasks: [{ ...valid, trashed_at: now }] }, 'invalid_export'],
  [{ ...snapshot, tasks: [{ ...valid, state_before_trash: 'active' }] }, 'invalid_export'],
  [{ ...snapshot, tasks: [{ ...valid, state: 'completed' }] }, 'invalid_export'],
  [{ ...snapshot, tasks: [{ ...valid, state: 'completed', completed_at: now, trashed_at: now }] }, 'invalid_export'],
  [{ ...snapshot, tasks: [{ ...valid, state: 'completed', completed_at: now, state_before_trash: 'active' }] }, 'invalid_export'],
  [{ ...snapshot, tasks: [{ ...valid, state: 'trashed' }] }, 'invalid_export'],
  [{ ...snapshot, tasks: [{ ...valid, state: 'trashed', trashed_at: now }] }, 'invalid_export'],
  [{ ...snapshot, tasks: [{ ...valid, state: 'trashed', trashed_at: now, state_before_trash: 'completed' }] }, 'invalid_export'],
];
for (const [body, code] of malformed) await ask('POST', '/import-previews', { body, status: 400, code });
const inactive = { ...trashed, active_position: 1 };
delete inactive.etag;
const explicit = { ...snapshot, tasks: [{ ...valid, id: b.id }, inactive] };
const preview = (await ask('POST', '/import-previews', { body: explicit })).data;
const apply = '/import-previews/' + preview.id + '/apply';
const stale = await ask('POST', apply, { etag: '"list:0"', status: 412, code: 'stale_list' });
assert.deepEqual(stale.data.preview.incoming_tasks.map(t => t.id), [b.id, a.id]);
const replacement = await ask('POST', apply, { etag: stale.data.preview.list_etag });
assert.equal(replacement.data.applied, true);
assert.deepEqual((await ask('POST', apply, { etag: stale.data.preview.list_etag })).data, replacement.data);
assert.deepEqual((await listed()).data.counts, { active: 1, completed: 0, trashed: 1 });
const recovery = '/recovery-points/' + replacement.data.recovery_point_id;
assert.ok((await get(recovery)).data.tasks.some(t => t.id === b.id));
const notFound = randomUUID();
await ask('POST', '/import-previews/' + notFound + '/apply', { etag: replacement.tag, status: 404 });
await ask('GET', '/recovery-points/' + notFound, { status: 404 });
await ask('POST', '/recovery-points/' + notFound + '/restore', { etag: replacement.tag, status: 404 });
await ask('DELETE', '/recovery-points/' + notFound, { status: 404 });
await ask('DELETE', recovery, { status: 204 });
await ask('GET', recovery, { status: 404 });
console.log('Daymark HTTP contracts passed: validation, conflict semantics, task state, ordering, snapshot staging/idempotency, and recovery deletion.');

// Fault fixtures operate only on the fresh database created by local-run.sh.
if (process.argv[2]) {
  const root = resolve(process.argv[2]);
  assert.match(basename(root), /^daymark-test\.[A-Za-z0-9]+$/);
  const rename = (from, to) => execFileSync('python3', ['-c', `
import pathlib, sqlite3, sys
root, source, target = sys.argv[1:]
database = pathlib.Path(root, "tasks.sqlite3").resolve(strict=True)
assert database == pathlib.Path(root, "tasks.sqlite3")
assert (source, target) in {
    ("tasks", "test_unavailable_tasks"), ("test_unavailable_tasks", "tasks"),
    ("app_meta", "test_unavailable_meta"), ("test_unavailable_meta", "app_meta"),
    ("recovery_points", "test_unavailable_recovery"), ("test_unavailable_recovery", "recovery_points"),
}
with sqlite3.connect(database.as_uri() + "?mode=rw", uri=True) as connection:
    connection.execute(f'ALTER TABLE "{source}" RENAME TO "{target}"')
`, root, from, to]);
  const before = await listed();
  const staged = (await ask('POST', '/import-previews', { body: snapshot })).data;
  const pendingPath = '/import-previews/' + staged.id + '/apply';
  const existing = before.data.tasks[0];
  const itemPath = '/tasks/' + existing.id;
  const expectError = (method, path, options = {}) =>
    ask(method, path, { ...options, status: 500, code: 'internal_error' });
  rename('tasks', 'test_unavailable_tasks');
  try {
    await expectError('GET', '/tasks');
    await expectError('GET', '/export');
    await expectError('POST', '/tasks', { body: { title: 'Cannot be saved' } });
    await expectError('PATCH', itemPath, { etag: existing.etag, body: { title: 'Cannot edit' } });
    await expectError('DELETE', itemPath, { etag: existing.etag });
    await expectError('POST', itemPath + '/restore', { etag: existing.etag });
    await expectError('PUT', '/tasks/order', { etag: before.tag, body: { ids: [] } });
    await expectError('DELETE', '/trash', { etag: before.tag });
    await expectError('POST', '/import-previews', { body: snapshot });
    await expectError('POST', pendingPath, { etag: '"list:0"' });
    await expectError('POST', pendingPath, { etag: before.tag });
  } finally {
    rename('test_unavailable_tasks', 'tasks');
  }
  const points = (await get('/recovery-points')).data;
  assert.ok(points.length > 0, 'the browser staged a real recovery point');
  const retainedPoint = '/recovery-points/' + points[0].id;
  rename('app_meta', 'test_unavailable_meta');
  try {
    await expectError('GET', '/tasks');
    await expectError('POST', '/import-previews', { body: snapshot });
    await expectError('POST', pendingPath, { etag: '"list:0"' });
    await expectError('GET', retainedPoint);
    await expectError('POST', retainedPoint + '/restore', { etag: before.tag });
  } finally {
    rename('test_unavailable_meta', 'app_meta');
  }
  rename('recovery_points', 'test_unavailable_recovery');
  try {
    await expectError('GET', '/recovery-points');
    await expectError('GET', recovery);
    await expectError('POST', recovery + '/restore', { etag: before.tag });
    await expectError('DELETE', recovery);
  } finally {
    rename('test_unavailable_recovery', 'recovery_points');
  }
  assert.deepEqual(await listed(), before, 'an unavailable schema must not change task state or list revision');
  console.log('Database error handling passed with isolated missing-schema fixtures.');
}
