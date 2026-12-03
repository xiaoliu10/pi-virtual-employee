/**
 * Regression: an update check that HANGS (no resolve, no reject, no terminal
 * event) used to leave the `checking` flag true forever, and every later check
 * — the manual button or the 6h schedule — early-returned the frozen 「检查中」
 * state (field 2026-10-26: a 0.2.153 client sat on the stuck button for days
 * while the feed itself was fine). checkNow now races a hard deadline and
 * resets the flag in a finally.
 *
 * The module under test is the REAL electron/updater.ts, bundled with `electron`
 * and `electron-updater` replaced by controllable stubs. Each test builds its
 * OWN module instance (own stub emitter, own harness, own state) so leftover
 * hung promises or armed retry timers from one case cannot pollute another.
 * Timings are injected through env at instance creation; everything runs in
 * well under a second.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
// Each makeUpdater() registers two exit handlers; 10+ instances trip node's
// default listener cap. The handlers are intentional per-instance cleanup.
process.setMaxListeners(0);

/** Build a fresh updater instance with its own stub autoUpdater + harness. */
async function makeUpdater({ checkTimeoutMs = 300, retryDelayMs = 150 } = {}) {
	const workDir = mkdtempSync(join(root, "node_modules/.update-check-test-"));
	// Per-instance harness key: leftover timers from an older instance must only
	// touch THEIR harness — a shared global harness lets a previous case's armed
	// retry call THIS case's stub and pollute its call counts.
	const harnessKey = JSON.stringify(workDir);
	process.on("exit", () => { try { rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ } });
	const electronStub = join(workDir, "electron-stub.mjs");
	writeFileSync(electronStub, `export const app = { isPackaged: true, getVersion: () => "0.2.153", getPath: () => ${JSON.stringify(workDir)}, quit() {} };\nexport class BrowserWindow {}\n`);
	const updaterStub = join(workDir, "electron-updater-stub.mjs");
	writeFileSync(
		updaterStub,
		`
import { EventEmitter } from "node:events";
class AutoUpdaterStub extends EventEmitter {
	autoDownload = false;
	autoInstallOnAppQuit = false;
	disableWebInstaller = false;
	requestHeaders = null;
	async checkForUpdates() {
		const h = globalThis.__autoUpdaterHarnesses[${harnessKey}];
		h.calls.push("check");
		return h.check(h);
	}
	async downloadUpdate() {
		const h = globalThis.__autoUpdaterHarnesses[${harnessKey}];
		h.calls.push("download");
		return [];
	}
	quitAndInstall() {}
	setFeedURL() {}
}
const autoUpdater = new AutoUpdaterStub();
globalThis.__autoUpdater = autoUpdater;
export default { autoUpdater };
`,
	);
	const { build } = await import("esbuild"); // dynamic: esbuild resolves its binary by process.platform at call time
	await build({
		stdin: { contents: `export * from "${join(root, "electron/updater.ts")}";`, resolveDir: root, loader: "ts" },
		outfile: join(workDir, "updater.mjs"),
		bundle: true,
		platform: "node",
		format: "esm",
		packages: "external",
		alias: { electron: electronStub, "electron-updater": updaterStub },
	});
	// Fake packaged-Windows and inject the test timings AFTER the esbuild call
	// (platform-dependent binary resolution) and BEFORE importing the bundle
	// (the updater reads the timings at module load).
	const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
	const originalTimeoutEnv = process.env.VE_UPDATE_CHECK_TIMEOUT_MS;
	const originalRetryEnv = process.env.VE_UPDATE_RETRY_DELAY_MS;
	Object.defineProperty(process, "platform", { value: "win32", configurable: true });
	process.env.VE_UPDATE_CHECK_TIMEOUT_MS = String(checkTimeoutMs);
	process.env.VE_UPDATE_RETRY_DELAY_MS = String(retryDelayMs);
	const updater = await import(pathToFileURL(join(workDir, "updater.mjs")).href + `?t=${Math.random()}`);
	updater.initUpdaterEventsForTest();
	const harness = { calls: [], check: () => new Promise(() => {}) };
	globalThis.__autoUpdaterHarnesses ??= {};
	globalThis.__autoUpdaterHarnesses[workDir] = harness;
	const autoUpdater = globalThis.__autoUpdater;
	const settle = (ms) => new Promise((r) => setTimeout(r, ms));
	// Leave the process as we found it: this file relies on node's per-file
	// process isolation today, but a future single-process glob runner must not
	// inherit a faked platform or injected timings.
	process.on("exit", () => {
		if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		if (originalTimeoutEnv === undefined) delete process.env.VE_UPDATE_CHECK_TIMEOUT_MS;
		else process.env.VE_UPDATE_CHECK_TIMEOUT_MS = originalTimeoutEnv;
		if (originalRetryEnv === undefined) delete process.env.VE_UPDATE_RETRY_DELAY_MS;
		else process.env.VE_UPDATE_RETRY_DELAY_MS = originalRetryEnv;
	});
	return { updater, harness, autoUpdater, settle, callsOf: (name) => harness.calls.filter((c) => c === name).length };
}

test("a hung check times out, reports an error, and does NOT wedge the checking flag", async () => {
	const { updater, harness, callsOf } = await makeUpdater();
	harness.check = () => new Promise(() => {}); // never settles, no events
	const s1 = await updater.checkNow();
	assert.equal(s1.phase, "error", "the deadline must convert a silent hang into an error state");
	assert.match(s1.message ?? "", /timeout/, "the message must carry the transient-failure keyword so the bounded retry picks it up");
	// The regression: before the fix, `checking` stayed true and every later
	// check early-returned the frozen state. The follow-up check must actually
	// reach electron-updater again (>=1: armed auto-retries may add calls too).
	const before = callsOf("check");
	await updater.checkNow();
	assert.ok(callsOf("check") >= before + 1, `a follow-up check must not be blocked (before=${before}, after=${callsOf("check")})`);
	assert.equal(updater.getUpdateState().phase, "error");
});

test("a normal check still ends in a terminal phase and leaves the flag clear", async () => {
	const { updater, harness, autoUpdater } = await makeUpdater();
	harness.check = () => {
		queueMicrotask(() => {
			autoUpdater.emit("checking-for-update");
			queueMicrotask(() => autoUpdater.emit("update-not-available"));
		});
		return Promise.resolve();
	};
	const s = await updater.checkNow();
	assert.equal(s.phase, "none", "update-not-available must land on the none phase");
	// And another check right after is allowed (the flag did not stick).
	await updater.checkNow();
	assert.equal(harness.calls.filter((c) => c === "check").length, 2);
});

test("a transient feed failure still arms the bounded auto-retry (2 extra attempts)", async () => {
	const { updater, harness, settle, callsOf } = await makeUpdater();
	const t0 = Date.now();
	const timeline = [];
	harness.check = () => {
		timeline.push(Date.now() - t0);
		return Promise.reject(new Error("HTTP 404: not found"));
	};
	await updater.checkNow();
	await settle(700);
	assert.equal(callsOf("check"), 3, `expected initial + 2 bounded retries, got ${callsOf("check")} at ${JSON.stringify(timeline)}`);
	const s = updater.getUpdateState();
	assert.equal(s.phase, "error");
});

test("a zombie update-available (window closed) records but does NOT auto-download", async () => {
	const { updater, harness, autoUpdater, settle, callsOf } = await makeUpdater();
	// The check hangs past the deadline, then reports an update LATER. Unattended
	// mode is the dangerous case: without the window gate this would start a 97MB
	// download minutes after the user was told the check timed out.
	updater.setupUnattended({ enabled: () => true, isIdle: () => true });
	harness.check = () => new Promise((resolve) => {
		setTimeout(() => {
			autoUpdater.emit("checking-for-update");
			autoUpdater.emit("update-available", { version: "9.9.9" });
			resolve();
		}, 450);
	});
	await updater.checkNow(); // times out at 300ms
	await settle(450); // beyond the zombie at ~450ms
	assert.equal(callsOf("download"), 0, "a closed window must never auto-start a download");
	// The information itself is real and kept (better than hiding it).
	const state = updater.getUpdateState();
	assert.ok(["available", "error"].includes(state.phase), `unexpected phase ${state.phase}`);
	assert.notEqual(state.phase, "checking");
});

test("a late zombie check error cannot overwrite a later successful check's available state", async () => {
	// Real electron-updater timing: dispatchError EMITS "error" BEFORE rejecting
	// checkForUpdates()'s promise. The old stub only rejected, so the zombie
	// guard branch never executed and this assertion passed vacuously.
	//
	// Reachable race this guard actually protects: check #1 hangs past the
	// deadline; check #2 then succeeds and finds an update (phase = available);
	// check #1's "error" finally arrives. It must NOT knock phase back to
	// "error", or the user's downloadNow() would be blocked by its phase gate
	// (`if (lastState.phase !== "available") return`) — the manual download
	// would look permanently unavailable while nothing is wrong.
	// Retry delay far outside the test window so the timeout's bounded auto-retry
	// cannot race the manually-driven check #2 and the zombie event.
	const { updater, harness, autoUpdater, settle } = await makeUpdater({ retryDelayMs: 100_000 });
	let call = 0;
	harness.check = () => {
		call += 1;
		if (call === 1) {
			// Hung check: emit a REAL error event (then reject) only after the
			// deadline has closed check #1's window.
			return new Promise((_resolve, reject) => {
				setTimeout(() => {
					autoUpdater.emit("error", new Error("HTTP 500: zombie check"));
					reject(new Error("HTTP 500: zombie check"));
				}, 450);
			});
		}
		// Check #2 (after the timeout): a healthy check that finds an update.
		queueMicrotask(() => {
			autoUpdater.emit("checking-for-update");
			autoUpdater.emit("update-available", { version: "9.9.9" });
		});
		return Promise.resolve();
	};
	const first = await updater.checkNow(); // times out at 300ms
	assert.equal(first.phase, "error", "fixture: check #1 timed out");
	await updater.checkNow(); // check #2 succeeds → available
	assert.equal(updater.getUpdateState().phase, "available", "fixture: check #2 found the update");
	await settle(500); // check #1's zombie error lands at ~450ms
	assert.equal(
		updater.getUpdateState().phase,
		"available",
		"a zombie check error must not clobber the later successful check (would block manual download)",
	);
	// The 100s retry timer from check #1's timeout must not keep the process alive.
	updater.stopUpdater();
});

test("a late zombie event cannot resurrect the checking phase", async () => {
	const { updater, harness, autoUpdater, settle } = await makeUpdater();
	// A check that hangs past the deadline, then eventually settles with
	// terminal events: the abandoned call's late events must still produce a
	// self-consistent state, never 「检查中」.
	harness.check = () => new Promise((resolve) => {
		setTimeout(() => {
			autoUpdater.emit("checking-for-update");
			autoUpdater.emit("update-not-available");
			resolve();
		}, 450);
	});
	await updater.checkNow(); // times out at 300ms → error
	await settle(700); // let the zombie settle at ~450ms (2.3x margin, not 1.5x)
	assert.notEqual(updater.getUpdateState().phase, "checking", "no path may leave the renderer stuck on 「检查中」");
});

test("a late checking-for-update cannot re-wedge the button on 「检查中」 (review P2-1)", async () => {
	const { updater, harness, autoUpdater, settle, callsOf } = await makeUpdater({ retryDelayMs: 100_000 });
	// Check A hangs forever (its feed never answers); the deadline abandons it.
	harness.check = () => new Promise(() => {});
	const first = await updater.checkNow();
	assert.equal(first.phase, "error", "fixture: the deadline fired");
	// A's feed finally answers, but only with the opening event — no terminal
	// event ever follows. Before the window gate this set `checking = true`
	// with NO owner left to reset it, freezing the button exactly like the
	// original field failure.
	autoUpdater.emit("checking-for-update");
	await updater.checkNow(); // a manual re-click must still reach electron-updater
	assert.ok(callsOf("check") >= 2, `the button must not be wedged (check calls=${callsOf("check")})`);
	updater.stopUpdater();
});

test("check A's zombie update-available inside check B's window never auto-downloads (review P2-2)", async () => {
	const { updater, harness, autoUpdater, settle, callsOf } = await makeUpdater({ retryDelayMs: 100_000 });
	updater.setupUnattended({ enabled: () => true, isIdle: () => true });
	let call = 0;
	harness.check = () => {
		call += 1;
		if (call === 1) {
			// A hangs past the deadline; its update-available arrives LATE, after
			// B has already opened its own window — the boolean window cannot
			// tell this event apart from B's, so attribution must come from the
			// per-call promise path (A's windowAlive is already false).
			return new Promise((resolve) => {
				setTimeout(() => {
					autoUpdater.emit("update-available", { version: "9.9.9-zombie" });
					resolve();
				}, 450);
			});
		}
		// B HANGS, so its window stays OPEN when A's zombie arrives. This is the
		// exact mis-attribution shape: checkWindowOpen is true (it is B's), so an
		// event-driven auto-download would fire for A's zombie. Only per-call
		// attribution (A's windowAlive=false) prevents it.
		return new Promise(() => {});
	};
	await updater.checkNow(); // A times out at 300ms
	const pendingB = updater.checkNow(); // B opens its window and hangs
	await settle(500); // A's zombie update-available lands at ~450ms, INSIDE B's open window
	assert.equal(callsOf("download"), 0, "a zombie update-available must never start a download, even inside a later check's open window");
	updater.stopUpdater();
	await pendingB; // B's own deadline closes it (updaterStopped suppresses the retry)
});

test("a healthy check still auto-downloads in unattended mode (the per-call path works)", async () => {
	const { updater, harness, autoUpdater, callsOf } = await makeUpdater({ retryDelayMs: 100_000 });
	updater.setupUnattended({ enabled: () => true, isIdle: () => true });
	harness.check = () => {
		queueMicrotask(() => {
			autoUpdater.emit("checking-for-update");
			autoUpdater.emit("update-available", { version: "9.9.9" });
		});
		return Promise.resolve();
	};
	await updater.checkNow();
	// downloadNow is invoked from the promise continuation, which has already
	// run by the time checkNow resolves.
	assert.equal(callsOf("download"), 1, "unattended + available must download exactly once");
	updater.stopUpdater();
});

test("stopUpdater disarms the in-flight check's retry ladder (review P3)", async () => {
	const { updater, harness, settle, callsOf } = await makeUpdater({ checkTimeoutMs: 200, retryDelayMs: 150 });
	harness.check = () => Promise.reject(new Error("HTTP 404: feed not found"));
	await updater.checkNow(); // arms a retry at +150ms
	updater.stopUpdater(); // will-quit happens before the retry fires
	const before = callsOf("check");
	await settle(400);
	assert.equal(callsOf("check"), before, "no further check may fire after stopUpdater");
});

test("feed auth: a configured token rides the Authorization header on check and download", async () => {
	const { updater, harness, autoUpdater, settle } = await makeUpdater({ retryDelayMs: 100_000 });
	updater.setFeedAuthToken("sekret-feed-token");
	harness.check = () => {
		queueMicrotask(() => {
			autoUpdater.emit("checking-for-update");
			autoUpdater.emit("update-available", { version: "9.9.9" });
		});
		return Promise.resolve();
	};
	await updater.checkNow();
	assert.match(autoUpdater.requestHeaders.authorization, /^token sekret-feed-token$/, "check must carry the private-repo token");
	await updater.downloadNow();
	assert.match(autoUpdater.requestHeaders.authorization, /^token sekret-feed-token$/, "download must carry the same token");
	updater.stopUpdater();
	await settle(50);
});

test("feed auth: an empty token clears the header (anonymous fallback)", async () => {
	const { updater, autoUpdater, settle } = await makeUpdater({ retryDelayMs: 100_000 });
	updater.setFeedAuthToken("sekret");
	assert.match(autoUpdater.requestHeaders.authorization, /sekret$/);
	updater.setFeedAuthToken("");
	const headers = { ...autoUpdater.requestHeaders };
	assert.ok(!("authorization" in headers), "clearing must drop the header entirely, not send an empty value");
	updater.setFeedAuthToken(undefined);
	assert.ok(!("authorization" in { ...autoUpdater.requestHeaders }), "undefined also clears");
	updater.stopUpdater();
	await settle(50);
});

test("feed auth: a mid-session token change reaches the NEXT check without a restart", async () => {
	const { updater, harness, autoUpdater, settle } = await makeUpdater({ retryDelayMs: 100_000 });
	updater.setFeedAuthToken("old-token");
	harness.check = () => {
		queueMicrotask(() => {
			autoUpdater.emit("checking-for-update");
			autoUpdater.emit("update-not-available");
		});
		return Promise.resolve();
	};
	await updater.checkNow();
	assert.match(autoUpdater.requestHeaders.authorization, /old-token$/);
	updater.setFeedAuthToken("new-token"); // settings-page save path
	harness.check = () => {
		queueMicrotask(() => { autoUpdater.emit("checking-for-update"); autoUpdater.emit("update-not-available"); });
		return Promise.resolve();
	};
	await updater.checkNow();
	assert.match(autoUpdater.requestHeaders.authorization, /new-token$/, "the next check must use the freshly saved token");
	assert.ok(!/old-token/.test(autoUpdater.requestHeaders.authorization), "the stale token must be fully replaced");
	updater.stopUpdater();
	await settle(50);
});

test("sanitizeUpdateError: gitee 403 HTML walls collapse to one line; token URLs are redacted", async () => {
	const { updater } = await makeUpdater();
	const wall = "403 Forbidden ...\n<!DOCTYPE html><html><head><title>您的访问受限 (403)</title></head><body>huge markup</body></html>";
	const sanitized = updater.sanitizeUpdateError(wall);
	assert.ok(!sanitized.includes("<!DOCTYPE html>"), "no HTML may reach the log/UI");
	assert.ok(sanitized.length <= 300, "the wall must collapse to a bounded single line");
	assert.match(sanitized, /403/);
	const withToken = "error at https://gitee.com/x/repo/releases/download/latest/latest.yml?noCache=1abc&token=supersecret-value end";
	const out2 = updater.sanitizeUpdateError(withToken);
	assert.ok(!out2.includes("supersecret-value"), "token query values must be redacted");
	assert.match(out2, /token=\*\*\*/);
	updater.stopUpdater();
});
