/** Regression: the private-repo update-feed token (general.updateFeedToken) must
 * never leave the machine inside an exported `.pve` employee package — it is a
 * repo credential, not employee state. Same contract as apiKey/appSecret. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { after } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tmp = await mkdtemp(join(root, "node_modules/.export-secrets-test-"));
after(() => rm(tmp, { recursive: true, force: true }));
await build({
	entryPoints: [join(root, "src/io/employee-package.ts")],
	outfile: join(tmp, "employee-package.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
});
const { sanitizeSecrets } = await import(pathToFileURL(join(tmp, "employee-package.mjs")).href);

test("sanitizeSecrets strips the update-feed token from exported config", () => {
	const config = {
		general: { updateFeedToken: "sekret-feed-token", autoUpdate: true, autostart: false },
		model: { suppliers: [{ id: "s1", apiKey: "sekret-key" }] },
		widget: { token: "sekret-widget" },
	};
	const out = sanitizeSecrets(config);
	assert.equal(out.general.updateFeedToken, "", "the feed token is a repo credential and must be stripped");
	assert.equal(out.model.suppliers[0].apiKey, "", "leaf apiKey keeps its contract");
	assert.equal(out.widget.token, "", "widget token keeps its contract");
	assert.equal(out.general.autoUpdate, true, "non-secret fields pass through");
});

test("sanitizeSecrets leaves non-secret general fields intact", () => {
	const config = { general: { updateFeedToken: "", autoUpdate: "download_only", messageRetentionDays: 30 } };
	const out = sanitizeSecrets(config);
	assert.equal(out.general.autoUpdate, "download_only");
	assert.equal(out.general.messageRetentionDays, 30);
});
