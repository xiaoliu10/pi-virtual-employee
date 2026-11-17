import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, 'node_modules/.rsi-auth-'));
after(() => rm(dir, { recursive: true, force: true }));
const bundle = join(dir, 'config.mjs');
await build({ stdin: { contents: 'export {ConfigStore, DEFAULTS} from "./src/db/config-store.ts"; export {createManageSettingsTool, ROOT_CATALOG} from "./src/engine/tools/settings.ts";', resolveDir: root, loader: 'ts' }, outfile: bundle, bundle: true, platform: 'node', format: 'esm', packages: 'external' });
const { ConfigStore, DEFAULTS, createManageSettingsTool, ROOT_CATALOG } = await import(pathToFileURL(bundle).href);
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  t.after(() => db.close());
  const store = new ConfigStore(db);
  store.replaceAll({ security: { adminStaffIds: ['test-admin'] } });
  const stored = () => {
    try { return JSON.parse(db.prepare("SELECT value FROM config WHERE key='appconfig'").get().value); }
    catch (error) { assert.fail(`Persisted config must be valid JSON: ${error}`); }
  };
  return { store, db, stored };
}
const patch = enabled => ({ rsi: { enabled } });

test('new profiles and legacy script flags never implicitly authorize unified RSI', t => {
  const { store, db } = fixture(t);
  assert.deepEqual(DEFAULTS.rsi, { enabled: false });
  assert.deepEqual(store.all().rsi, { enabled: false });
  db.prepare("UPDATE config SET value=? WHERE key='appconfig'").run(JSON.stringify({ rsi: { scriptEfficiency: { enabled: true } } }));
  assert.deepEqual(store.all().rsi, { enabled: false });
  assert.ok(ROOT_CATALOG.rsi.includes('rsi.enabled'));
});

test('only boolean true enables; imported profiles always require local reauthorization', t => {
  const { store, db } = fixture(t);
  store.update(patch(true));
  assert.equal(store.all().rsi.enabled, true);
  for (const invalid of ['true', 1, null, {}, []]) {
    store.update(patch(invalid));
    assert.equal(store.all().rsi.enabled, false);
  }
  db.prepare("UPDATE config SET value=? WHERE key='appconfig'").run(JSON.stringify({ rsi: { enabled: 'true' } }));
  assert.equal(store.all().rsi.enabled, false);
  store.replaceAll(patch(true));
  assert.equal(store.all().rsi.enabled, false);
  store.update(patch(true));
  store.replaceAll({});
  assert.equal(store.all().rsi.enabled, false);
});

test('notifications follow persistence synchronously and survive listener failures', t => {
  const { store, stored } = fixture(t);
  let count = 0;
  store.subscribe(() => { throw Error('listener'); });
  store.subscribe(config => { config.rsi.enabled = false; });
  const unsubscribe = store.subscribe(config => {
    count++;
    assert.equal(config.rsi.enabled, stored().rsi.enabled);
    assert.equal(store.all().rsi.enabled, config.rsi.enabled);
  });
  store.all(); assert.equal(count, 0);
  store.update(patch(true)); assert.equal(count, 1); assert.equal(store.all().rsi.enabled, true);
  store.update(patch(false)); assert.equal(count, 2);
  store.replaceAll(patch(true)); assert.equal(count, 3);
  unsubscribe(); store.update(patch(true)); assert.equal(count, 3);
});

test('failed config commit never notifies listeners', t => {
  const { store, db } = fixture(t);
  let count = 0;
  store.subscribe(() => { count++; });
  db.exec("CREATE TRIGGER reject_rsi BEFORE UPDATE ON config BEGIN SELECT RAISE(ABORT, 'test-write-failure'); END");
  assert.throws(() => store.update(patch(true)), /test-write-failure/);
  assert.equal(count, 0); assert.equal(store.all().rsi.enabled, false);
});

test('conversation writes preserve admin, source, confirmation and full-access rules', async t => {
  const { store } = fixture(t);
  let actor = { senderId: 'test-admin', chatType: 'single', channel: 'dingtalk', text: '确认开启持续改进' };
  const tool = createManageSettingsTool({ config: store, conversationId: 'dt:test', resolveActor: () => actor, onConfigChanged: () => {} });
  const set = value => tool.execute('set', { action: 'set', path: 'rsi.enabled', value });
  let notifications = 0;
  store.subscribe(() => { notifications++; });
  assert.equal((await set(true)).details?.refused, undefined);
  assert.equal(store.all().rsi.enabled, true); assert.equal(notifications, 1);
  assert.match((await tool.execute('get', { action: 'get', path: 'rsi.enabled' })).content[0].text, /true/);
  actor = { ...actor, text: '关闭持续改进' };
  assert.equal((await set(false)).details?.refused, true); assert.equal(store.all().rsi.enabled, true);
  store.update({ security: { adminFullAccess: true } });
  assert.equal((await set(false)).details?.refused, undefined); assert.equal(store.all().rsi.enabled, false);
  actor = { ...actor, senderId: 'viewer', text: '确认' };
  assert.equal((await set(true)).details?.refused, true);
  actor = { ...actor, senderId: 'test-admin', chatType: 'group' };
  assert.equal((await set(true)).details?.refused, true);
  assert.equal(store.all().rsi.enabled, false);
});

test('profiles keep separate authorization and subscriptions', t => {
  const a = fixture(t), b = fixture(t);
  let bChanges = 0; b.store.subscribe(() => { bChanges++; });
  a.store.update(patch(true));
  assert.equal(a.store.all().rsi.enabled, true);
  assert.equal(b.store.all().rsi.enabled, false); assert.equal(bChanges, 0);
});
