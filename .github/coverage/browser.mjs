import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import instrument from 'istanbul-lib-instrument';
import coverage from 'istanbul-lib-coverage';
import ts from 'typescript';

const origin = new URL(process.env.DAYMARK_URL);
assert.equal(origin.hostname, '127.0.0.1');
const filename = 'web/src/pages/index.astro';
const source = await readFile(new URL('../../' + filename, import.meta.url), 'utf8');
const scripts = [...source.matchAll(/<script>([\s\S]*?)<\/script>/g)];
assert.equal(scripts.length, 1, 'Keep the denominator in step with the authored Astro script blocks');
const { index, 1: block } = scripts[0];
const aligned = '\n'.repeat(source.slice(0, index).split('\n').length - 1) + block;
const instrumenter = instrument.createInstrumenter({ esModules: true, parserPlugins: ['typescript'] });
const counted = instrumenter.instrumentSync(aligned, filename);
const js = ts.transpileModule(counted, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;
const html = await (await fetch(origin)).text();
const scriptTags = [...html.matchAll(/<script type="module" src="([^"]+)"/g)];
assert.equal(scriptTags.length, 1, 'Expected exactly one built browser module');
const browser = await chromium.launch({
  ...(process.env.DAYMARK_CHROMIUM ? { executablePath: process.env.DAYMARK_CHROMIUM } : {}),
  chromiumSandbox: process.env.GITHUB_ACTIONS !== 'true',
});
try {
  const page = await browser.newPage({ acceptDownloads: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  const scriptUrl = new URL(scriptTags[0][1], origin).href;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin.origin) return route.abort();
    return url.href === scriptUrl
      ? route.fulfill({ contentType: 'application/javascript', body: js })
      : route.continue();
  });
  const exact = (path) => page.locator(path);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const show = (text) => page.getByText(text, { exact: true }).first().waitFor();
  const hidden = (path) => exact(path).waitFor({ state: 'hidden' });
  async function add(title, notes = '') {
    await exact('#new-title').fill(title);
    await exact('#new-notes').fill(notes);
    await exact('#task-form button').click();
    await show(title);
  }
  async function newest(title) {
    await page.waitForFunction(expected => document.querySelector('#task-list h3')?.textContent === expected, title);
  }
  async function upload(snapshot) {
    await exact('#import-file').setInputFiles({
      name: 'fixture.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(snapshot)),
    });
  }
  async function api(path, options = {}) {
    const response = await fetch(new URL('/api' + path, origin), options);
    assert.ok(response.ok, `${options.method || 'GET'} ${path}: ${response.status} ${await response.clone().text()}`);
    return response;
  }
  const createOutsidePage = (title) => api('/tasks', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
  });
  const dialog = (answer) => page.once('dialog', d => answer ? d.accept() : d.dismiss());

  assert.equal((await page.goto(origin.href)).status(), 200);
  await show('A little room to begin.');
  await exact('#new-title').fill('  ');
  assert.equal(await exact('#new-title').evaluate(input => input.validity.valid), false);
  await add('Read notes', 'a short reference');
  await add('Make tea');
  await newest('Make tea');
  await exact('#task-list li').first().getByRole('button', { name: 'Move task down' }).click();
  await newest('Read notes');
  await exact('#task-list li').last().dragTo(exact('#task-list li').first());
  await newest('Make tea');

  await button('Edit Read notes').click();
  await page.getByLabel('Task title').fill('Read guide');
  await page.getByLabel('Task notes').fill('two lines\nwith a note');
  await page.getByLabel('Task title').fill(' ');
  await button('Save').click();
  assert.equal(await page.getByLabel('Task title').evaluate(input => input.validity.valid), false);
  await page.getByLabel('Task title').fill('Read guide');
  await button('Save').click();
  await show('Read guide');
  await button('Edit Read guide').click();
  await button('Cancel').click();
  await show('Read guide');
  await page.keyboard.press('Control+k');
  assert.equal(await exact('#search-input').evaluate(input => input === document.activeElement), true);
  await exact('#search-input').fill('unmatched');
  await show('No matching tasks.');
  await exact('#search-input').fill('two lines');
  await show('Read guide');
  await exact('#search-input').press('Escape');
  await show('Make tea');

  // Hold an older search response until a newer one is visibly rendered.
  const olderSearch = new URL('/api/tasks?q=two+lines', origin);
  const isOlderSearch = url => url.pathname === olderSearch.pathname
    && url.searchParams.get('q') === olderSearch.searchParams.get('q');
  let releaseOlder;
  let requestHeld;
  const held = new Promise(resolve => { requestHeld = resolve; });
  const release = new Promise(resolve => { releaseOlder = resolve; });
  await page.route(isOlderSearch, async route => {
    const response = await route.fetch();
    requestHeld();
    await release;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await exact('#search-input').fill('two lines');
    await Promise.race([held, page.waitForTimeout(5000).then(() => { throw new Error('Earlier search was not sent'); })]);
    await exact('#search-input').fill('Make tea');
    await show('Make tea');
    await hidden('h3:text-is("Read guide")');
    const oldReply = page.waitForResponse(response => isOlderSearch(new URL(response.url())));
    releaseOlder();
    await (await oldReply).finished();
    await page.evaluate(() => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await exact('#task-list h3').allTextContents(), ['Make tea']);
  } finally {
    releaseOlder();
  }
  await exact('#search-input').press('Escape');
  await show('Read guide');

  await button('Mark Read guide complete').click();
  await exact('[data-view="completed"]').click();
  await show('Read guide');
  await exact('#search-input').fill('Read');
  await exact('.state-pill').getByText('Completed').waitFor();
  await exact('#search-input').press('Enter');
  await exact('#search-input').press('Escape');
  await button('Reopen Read guide').click();
  await exact('[data-view="active"]').click();
  await show('Read guide');
  await button('Move Read guide to trash').click();
  await exact('[data-view="trashed"]').click();
  await show('Read guide');
  await exact('#search-input').fill('Read');
  await exact('.state-pill').getByText('Trash').waitFor();
  await exact('#search-input').press('Escape');
  await button('Restore task').click();
  await show('Your trash is clear.');
  await exact('[data-view="active"]').click();
  await button('Move Read guide to trash').click();
  await exact('[data-view="trashed"]').click();
  await show('Read guide');
  dialog(false);
  await button('Empty trash').click();
  assert.equal(await exact('#task-list li').count(), 1);
  dialog(true);
  await button('Empty trash').click();
  await show('Your trash is clear.');

  const download = page.waitForEvent('download');
  await exact('#export-button').click();
  const file = await download;
  assert.equal(file.suggestedFilename(), 'todo-list.json');
  const snapshot = JSON.parse(await readFile(await file.path(), 'utf8'));
  assert.deepEqual(snapshot.tasks.map(task => task.title), ['Make tea']);
  await upload({
    ...snapshot,
    tasks: [
      snapshot.tasks[0],
      { ...snapshot.tasks[0], id: randomUUID(), title: 'Previously active', state: 'trashed',
        state_before_trash: 'active', trashed_at: snapshot.exported_at },
      { ...snapshot.tasks[0], id: randomUUID(), title: 'Previously completed', state: 'trashed',
        state_before_trash: 'completed', completed_at: snapshot.exported_at, trashed_at: snapshot.exported_at },
    ],
  });
  await exact('#import-dialog[open]').waitFor();
  await show('Trash · from Active');
  await show('Trash · from Completed');
  await button('Close preview').click();
  await hidden('#import-dialog');
  assert.deepEqual((await (await api('/tasks')).json()).tasks.map(task => task.title), ['Make tea']);
  await exact('#history-button').click();
  await show('No recovery points yet. They are created before an import or restore.');
  await button('Close recovery history').click();
  await upload({ ...snapshot, format_version: 999 });
  await exact('#notice.notice-bad').waitFor();
  assert.match(await exact('#notice').innerText(), /version/i);
  await upload({ ...snapshot, tasks: [{ ...snapshot.tasks[0], notes: 'A completed item', state: 'completed', completed_at: snapshot.exported_at }] });
  await exact('#import-dialog[open]').waitFor();
  await button('Close preview').click();
  await hidden('#import-dialog');
  await upload({ ...snapshot, tasks: [{ ...snapshot.tasks[0], notes: 'A completed item', state: 'completed', completed_at: snapshot.exported_at }] });
  await exact('#import-dialog[open]').waitFor();
  await exact('#cancel-import').click();
  await hidden('#import-dialog');
  await upload({ ...snapshot, tasks: [] });
  await show('This export contains no tasks.');
  await page.route('**/api/import-previews/*/apply', route =>
    route.fulfill({ status: 503, body: 'temporarily unavailable' }), { times: 1 });
  await exact('#apply-import').click();
  await show('Request failed (503).');
  assert.ok(await exact('#import-dialog').isVisible());
  await createOutsidePage('Changed in another tab');
  await exact('#apply-import').click();
  await exact('#import-warning').waitFor();
  assert.match(await exact('#apply-import').innerText(), /Confirm replacement/);
  await exact('#apply-import').click();
  await hidden('#import-dialog');
  await show('A little room to begin.');

  await exact('#history-button').click();
  await exact('.restore-version').waitFor();
  await page.route('**/api/recovery-points/*/restore', route =>
    route.fulfill({ status: 503, body: 'temporarily unavailable' }), { times: 1 });
  dialog(true);
  await exact('.restore-version').click();
  await show('Request failed (503).');
  assert.ok(await exact('#history-dialog').isVisible());
  await createOutsidePage('Another new task');
  dialog(false);
  await exact('.restore-version').click();
  assert.ok(await exact('#history-dialog').isVisible());
  dialog(true);
  await exact('.restore-version').click();
  await show('The current list changed after you opened this point. Review the snapshot below, then confirm the restore again.');
  dialog(true);
  await exact('.restore-version').click();
  await hidden('#history-dialog');
  await show('Changed in another tab');
  await show('Make tea');
  await exact('#history-button').click();
  await exact('.history-delete').first().waitFor();
  const prior = await exact('.history-delete').count();
  dialog(false);
  await exact('.history-delete').first().click();
  assert.equal(await exact('.history-delete').count(), prior);
  dialog(true);
  await exact('.history-delete').first().click();
  await page.waitForFunction(n => document.querySelectorAll('.history-delete').length === n, prior - 1);
  await button('Close recovery history').click();
  const exportPath = new URL('/api/export', origin).href;
  await page.route(exportPath, r => r.fulfill({ status: 503, body: 'temporarily unavailable' }), { times: 1 });
  await exact('#export-button').click();
  await show('Could not export the To Do List.');

  const historyPath = new URL('/api/recovery-points', origin).href;
  await page.route(historyPath, r => r.fulfill({ status: 503, body: 'temporarily unavailable' }), { times: 1 });
  await exact('#history-button').click();
  await show('Request failed (503).');
  await button('Close recovery history').click();

  // An empty list is itself a recoverable version, not missing history.
  async function applyAndWaitForClose() {
    const modal = exact('#import-dialog');
    await modal.evaluate(dialog => {
      dialog.dataset.testCloseFired = 'no';
      dialog.addEventListener('close', () => { dialog.dataset.testCloseFired = 'yes'; }, { once: true });
    });
    const reply = page.waitForResponse(response => response.request().method() === 'POST'
      && /\/api\/import-previews\/[^/]+\/apply$/.test(new URL(response.url()).pathname));
    await exact('#apply-import').click();
    const response = await reply;
    assert.equal(response.status(), 200, await response.text());
    await hidden('#import-dialog');
    await exact('#import-dialog[data-test-close-fired="yes"]').waitFor({ state: 'attached' });
  }
  await upload({ ...snapshot, tasks: [] });
  await show('This export contains no tasks.');
  await applyAndWaitForClose();
  await show('A little room to begin.');
  await upload(snapshot);
  await exact('#import-dialog[open]').waitFor();
  await applyAndWaitForClose();
  await show('Make tea');
  await exact('#history-button').click();
  await show('No tasks in this version.');
  await button('Close recovery history').click();

  await add('First disposable task');
  await add('Second disposable task');
  await button('Move First disposable task to trash').click();
  await hidden('h3:text-is("First disposable task")');
  await button('Move Second disposable task to trash').click();
  await hidden('h3:text-is("Second disposable task")');
  await exact('[data-view="trashed"]').click();
  await show('Second disposable task');
  const confirmPlural = page.waitForEvent('dialog');
  const emptyTrashClick = button('Empty trash').click();
  const plural = await confirmPlural;
  assert.match(plural.message(), /delete 2 tasks/i);
  await plural.dismiss();
  await emptyTrashClick;
  assert.equal(await exact('#task-list li').count(), 2);
  dialog(true);
  await button('Empty trash').click();
  await show('Your trash is clear.');
  assert.deepEqual(errors, []);

  const raw = await page.evaluate(() => window.__coverage__);
  assert.deepEqual(Object.keys(raw), [filename]);
  if (process.env.DAYMARK_SHOW_MISSES) {
    const { b, branchMap } = raw[filename];
    for (const [key, hits] of Object.entries(b)) {
      if (hits.includes(0)) console.log(branchMap[key].type, branchMap[key].line, hits.join('/'), source.split(String.fromCharCode(10))[branchMap[key].line - 1]);
    }
  }
  const report = coverage.createCoverageMap(raw).getCoverageSummary().toJSON();
  console.log(JSON.stringify({ authoredBrowserScript: filename, lines: report.lines, branches: report.branches }, null, 2));
} finally {
  await browser.close();
}
