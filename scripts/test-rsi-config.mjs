import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, "node_modules/.rsi-config-test-"));
after(() => rm(dir, { recursive: true, force: true }));
const bundle = join(dir, "config.mjs");
await build({
	stdin: {
		contents: 'export { ConfigStore, DEFAULTS } from "./src/db/config-store.ts"; export { ROOT_CATALOG } from "./src/engine/tools/settings.ts";',
		resolveDir: root,
		loader: "ts",
	},
	outfile: bundle,
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
});
const { ConfigStore, DEFAULTS, ROOT_CATALOG } = await import(pathToFileURL(bundle).href);

function fixture(t) {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
	t.after(() => db.close());
	const store = new ConfigStore(db);
	const persisted = () => JSON.parse(db.prepare("SELECT value FROM config WHERE key = 'appconfig'").get().value);
	return { db, store, persisted };
}
const patch = (enabled) => ({ rsi: { scriptEfficiency: { enabled } } });
const enabled = (config) => config.rsi.scriptEfficiency.enabled;

test("DEFAULTS and fresh config keep RSI off; reads never notify", (t) => {
	const { store } = fixture(t);
	assert.equal(enabled(DEFAULTS), false);
	let calls = 0;
	store.subscribe(() => { calls++; });
	assert.equal(enabled(store.all()), false);
	store.all();
	assert.equal(calls, 0);
});

test("read, update and import normalization accept only exact true", (t) => {
	const { db, store, persisted } = fixture(t);
	for (const value of [true, false, "true", "false", 1, 0, null, undefined, {}, []]) {
		const input = patch(value);
		db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('appconfig', ?)").run(JSON.stringify(input));
		assert.equal(enabled(store.all()), value === true);
		assert.equal(enabled(persisted()), value === true);
		assert.equal(enabled(store.replaceAll(input)), value === true);
		// Explicit undefined follows existing deepMerge semantics (no write).
		if (value !== undefined) {
			store.update(patch(true));
			assert.equal(enabled(store.update(input)), value === true);
			assert.equal(enabled(persisted()), value === true);
		}
	}
	for (const input of [{ rsi: null }, { rsi: { scriptEfficiency: null } }, {}]) {
		assert.equal(enabled(store.replaceAll(input)), false);
	}
});

test("updates persist before synchronous subscribers; reads and unsubscribe are silent", (t) => {
	const { store, persisted } = fixture(t);
	const seen = [];
	let secondCalls = 0;
	const unsubscribe = store.subscribe(() => {
		seen.push(enabled(persisted()));
		assert.equal(enabled(store.all()), seen.at(-1));
	});
	const unsubscribeSecond = store.subscribe(() => { secondCalls++; });
	store.update(patch(true));
	assert.deepEqual(seen, [true]);
	assert.equal(secondCalls, 1);
	assert.equal(enabled(persisted()), true);
	store.all();
	assert.deepEqual(seen, [true]);
	unsubscribeSecond();
	store.update(patch(false));
	assert.deepEqual(seen, [true, false]);
	assert.equal(secondCalls, 1);
	unsubscribe();
	unsubscribe();
	store.update(patch(true));
	assert.deepEqual(seen, [true, false]);
	assert.equal(enabled(DEFAULTS), false);
});

test("replaceAll resets missing RSI to defaults and synchronously notifies after persist", (t) => {
	const { store, persisted } = fixture(t);
	store.update(patch(true));
	const seen = [];
	const unsubscribe = store.subscribe(() => { seen.push(enabled(persisted())); });
	assert.equal(enabled(store.replaceAll({})), false);
	assert.deepEqual(seen, [false]);
	store.replaceAll(patch(true));
	assert.deepEqual(seen, [false, true]);
	unsubscribe();
	store.replaceAll({});
	assert.deepEqual(seen, [false, true]);
});

test("failed persistence never notifies subscribers", (t) => {
	const { db, store } = fixture(t);
	store.all();
	let calls = 0;
	store.subscribe(() => { calls++; });
	db.exec("CREATE TRIGGER reject_config BEFORE UPDATE ON config BEGIN SELECT RAISE(ABORT, 'write rejected'); END");
	assert.throws(() => store.update(patch(true)), /write rejected/);
	assert.throws(() => store.replaceAll(patch(true)), /write rejected/);
	assert.equal(calls, 0);
});

test("settings ROOT_CATALOG exposes the RSI opt-in and disable semantics", () => {
	for (const text of ["脚本自动优化（RSI）", "rsi.scriptEfficiency.enabled", "默认 false", "自动分析、验证并应用", "验证失败保留旧版本", "可回滚", "停止新优化并丢弃未应用候选", "不影响运行中任务"]) {
		assert.ok(ROOT_CATALOG.rsi.includes(text), text);
	}
});
