/**
 * Auto-update via electron-updater (generic provider → Gitee Releases).
 *
 * Gate: only the packaged Windows build runs the updater — dev and macOS are
 * no-ops (renderer still gets a state so the UI shows the current version and
 * no misleading buttons). Strategy is "auto-check, confirm-download": startup
 * checks after 15s, then every 6h; a found update is announced but only
 * downloaded when the user clicks download. Once downloaded, the user clicks
 * "restart & install"; normal app quit never installs implicitly, so every
 * install passes through our guarded cleanup + watchdog path.
 *
 * Unattended mode (headless servers, config general.autoUpdate=true): after
 * download completes, a poll waits for the engine to be idle (no in-flight
 * agent turn) and then restarts into the installer automatically. The poll
 * gives up after 24h and leaves the update ready for a later explicit trigger.
 *
 * The renderer is the display surface: every state change is pushed as
 * "update:event", and on mount the renderer pulls "update:getState" so events
 * that fired before it subscribed (the startup check fires ~15s in) aren't
 * lost. IPC is idempotent against re-entry — a second check while one is in
 * flight just returns the current state.
 */
import { app, type BrowserWindow } from "electron";
import { DownloadRetryController } from "./update-download-retry.js";
import { applyUpdaterCacheIsolation } from "./updater-cache-isolation.js";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { basename, join, sep } from "node:path";
import electronUpdater from "electron-updater";

const { autoUpdater } = electronUpdater;

/** The update feed: a stable URL pointing at the `latest` release tag. */
const UPDATE_FEED = "https://gitee.com/xiaoliu10/pi-virtual-employee/releases/download/latest";
const FIRST_CHECK_DELAY_MS = 15_000;
const RECHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Unattended mode: how often to re-check engine idleness after a download. */
const IDLE_POLL_MS = 60_000;
/** Unattended mode: give up waiting for idle after this long. */
const IDLE_WAIT_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** Let the final IM/HTTP response flush after draining new work. */
/** Final-reply flush window before teardown starts. Env-injectable so the
 *  install-preflight regression suite does not spend 5s per case. */
const REPLY_FLUSH_DELAY_MS = Number(process.env.VE_INSTALL_REPLY_FLUSH_MS) > 0
	? Number(process.env.VE_INSTALL_REPLY_FLUSH_MS)
	: 5_000;
/** Watchdog: how long the app waits for its own graceful exit before the hard
 *  tree-kill hands the install to the detached watchdog. */
const APP_EXIT_GRACE_MS = Number(process.env.VE_INSTALL_EXIT_GRACE_MS) > 0
	? Number(process.env.VE_INSTALL_EXIT_GRACE_MS)
	: 10_000;
/** How long the legacy fallback may sit without quitting before we reclaim the
 *  app (see LEGACY_HANDOVER_RECOVERY_MS). Env-injectable for tests. */
const LEGACY_HANDOVER_RECOVERY_MS = Number(process.env.VE_INSTALL_LEGACY_RECOVERY_MS) > 0
	? Number(process.env.VE_INSTALL_LEGACY_RECOVERY_MS)
	: 90_000;
const WATCHDOG_DIR = "update-watchdog";
const UPDATE_LOG_DIR = "logs";
const UPDATE_LOG_FILE = "updater.log";
/** Circuit-breaker state: repeated failures for the same target version. */
const FAILURE_FILE = "update-failures.json";
/** After this many failed install attempts for one target version, stop auto-installing it. */
// #region immutable:updater-breakers
const MAX_ATTEMPTS_PER_VERSION = 2;
/**
 * MACHINE-level breaker: consecutive failed installs ACROSS different target
 * versions. A box whose old uninstaller is broken fails identically for every
 * new release (0.2.17, 0.2.18, 0.2.21 — three outages, one per version bump,
 * each per-version counter reset to zero). When the consecutive count across
 * versions reaches this, auto-INSTALL stops entirely (checks/downloads still
 * work) until one successful manual repair install clears the streak.
 */
const MAX_CONSECUTIVE_INSTALL_FAILURES = 2;
/** Outer ceiling for the whole install teardown. MUST stay above the sum of
 *  every per-step budget in electron/install-cleanup.ts (27s), otherwise one
 *  slow step starves the rest and the install aborts on OUR cleanup — which is
 *  exactly how a healthy box reached 「安装前清理超过 10 秒」 (v0.2.172). */
const PREPARE_INSTALL_TIMEOUT_DEFAULT_MS = 35_000;
// #endregion immutable:updater-breakers
/**
 * Test override lives OUTSIDE the guarded region on purpose: an env var that
 * can shrink the ceiling to 1ms would bypass the "must exceed the step budget
 * sum" guarantee the region above pins (subagent review P3-4).
 */
export const PREPARE_INSTALL_TIMEOUT_MS = Number(process.env.VE_INSTALL_PREPARE_TIMEOUT_MS) > 0
	? Number(process.env.VE_INSTALL_PREPARE_TIMEOUT_MS)
	: PREPARE_INSTALL_TIMEOUT_DEFAULT_MS;

interface FailureRecord {
	attempts: number;
	lastError: string;
	lastAttemptAt: string;
}

interface FailureFileShape {
	/** per-version counters (legacy + per-target granularity) */
	versions?: Record<string, FailureRecord>;
	/** consecutive install failures across versions, machine-level */
	consecutiveFailures?: number;
	lastConsecutiveError?: string;
	/**
	 * An install attempt in flight: written BEFORE the app quits for NSIS,
	 * reconciled at next startup. This makes failure accounting independent of
	 * the watchdog (which may be blocked by endpoint security — observed:
	 * "watchdog armed" with zero script output on every outage) and of the
	 * hard-exit timer (the natural-quit path never recorded anything).
	 */
	pending?: { target: string; fromVersion: string; startedAt: string };
}

/** Persistent failure counters (survives restarts → breaks loops). */
function loadFailures(): FailureFileShape {
	try {
		const raw = JSON.parse(readFileSync(join(app.getPath("userData"), FAILURE_FILE), "utf8")) as FailureFileShape | Record<string, FailureRecord>;
		// Legacy shape (flat per-version map) → migrate.
		if (raw && !("versions" in raw) && typeof raw === "object") {
			return { versions: raw as Record<string, FailureRecord>, consecutiveFailures: 0 };
		}
		return raw ?? { versions: {}, consecutiveFailures: 0 };
	} catch {
		return { versions: {}, consecutiveFailures: 0 };
	}
}

function saveFailures(map: FailureFileShape): void {
	try {
		mkdirSync(join(app.getPath("userData")), { recursive: true });
		writeFileSync(join(app.getPath("userData"), FAILURE_FILE), JSON.stringify(map, null, 2), "utf8");
	} catch (err) {
		log("WARN", `failed to persist failure record: ${err instanceof Error ? err.message : String(err)}`);
	}
}

function recordFailure(version: string, error: string): number {
	const map = loadFailures();
	const versions = map.versions ?? {};
	const prev = versions[version] ?? { attempts: 0, lastError: "", lastAttemptAt: "" };
	versions[version] = { attempts: prev.attempts + 1, lastError: error.slice(0, 500), lastAttemptAt: new Date().toISOString() };
	const consecutive = (map.consecutiveFailures ?? 0) + 1;
	saveFailures({ versions, consecutiveFailures: consecutive, lastConsecutiveError: error.slice(0, 500) });
	return versions[version].attempts;
}

function clearFailure(version: string): void {
	const map = loadFailures();
	const versions = map.versions ?? {};
	if (map.versions?.[version] || versions[version]) {
		delete versions[version];
		saveFailures({ versions, consecutiveFailures: map.consecutiveFailures ?? 0, lastConsecutiveError: map.lastConsecutiveError });
	}
}

function failureAttempts(version: string): number {
	return loadFailures().versions?.[version]?.attempts ?? 0;
}

/** Machine-level consecutive-install-failure count (across target versions). */
function consecutiveInstallFailures(): number {
	return loadFailures().consecutiveFailures ?? 0;
}

/**
 * Clear the machine-level streak: called when the RUNNING app is newer than the
 * last failed target — proof that an install (the manual repair, typically)
 * finally succeeded on this box.
 */
function clearConsecutiveFailures(): void {
	const map = loadFailures();
	if ((map.consecutiveFailures ?? 0) > 0) {
		log("INFO", "clearing machine-level consecutive install-failure streak (install succeeded)");
		saveFailures({ versions: map.versions ?? {}, consecutiveFailures: 0 });
	}
}

/** True when auto-INSTALL must be blocked machine-wide (manual repair needed). */
function machineBreakerOpen(): boolean {
	return consecutiveInstallFailures() >= MAX_CONSECUTIVE_INSTALL_FAILURES;
}

/**
 * Record an install attempt in flight, BEFORE the app quits for NSIS. Reconciled
 * at next startup by reconcilePendingInstall(): if the running version never
 * reached the target, the install failed (the app only came back via the
 * watchdog/manual restart on the OLD version) — count it. This closes the gap
 * where the natural-quit path (NSIS kills the app, quit completes, the 15s
 * hard-exit timer never fires) recorded NOTHING, so the breaker could never
 * trip no matter how many outages happened.
 */
function markPendingInstall(target: string): void {
	const map = loadFailures();
	saveFailures({ ...map, pending: { target, fromVersion: app.getVersion(), startedAt: new Date().toISOString() } });
	log("INFO", `pending install recorded: ${app.getVersion()} -> ${target}`);
}

/**
 * Drop the in-flight marker when we abort BEFORE quitting (v0.2.172).
 *
 * markPendingInstall() is written first so a real attempt that never reaches the
 * target is counted at next startup. But when the attempt is abandoned in-process
 * (install preparation failed, app never quit), leaving the marker makes startup
 * reconciliation count the SAME abandoned attempt a second time — one field abort
 * appeared as 「连续 2 次跨版本失败」 and tripped the machine breaker, disabling
 * auto-install forever. Clearing it keeps the counter honest: one attempt, at
 * most one failure.
 */
// #region immutable:updater-pending-accounting
function abortPendingInstall(): void {
	try {
		const map = loadFailures();
		if (!map.pending) return;
		log("WARN", `install preparation aborted before quit: dropping pending marker for ${map.pending.target} (no attempt was made)`);
		const { pending: _drop, ...rest } = map;
		saveFailures(rest);
	} catch (err) {
		log("WARN", `failed to drop pending install marker: ${err instanceof Error ? err.message : String(err)}`);
	}
}

/**
 * Whether an in-process abort may drop the pending marker.
 *
 * Only when NO watchdog owns the attempt. With an armed watchdog the installer
 * still runs after this PID dies (phase0a waits for it), so that IS a real
 * attempt and its failure must be counted at next startup — dropping the marker
 * there would lose a failure and leave the machine breaker blind
 * (subagent review P1-3). Extracted so the rule is testable: the arm-success +
 * quit-throws path cannot be driven end-to-end from a stub harness.
 */
export function dropPendingMarkerForAbort(handoverArmed: boolean): boolean {
	if (handoverArmed) {
		log("WARN", "install preparation aborted AFTER the watchdog took ownership — keeping the pending marker so the attempt is counted at next startup");
		return false;
	}
	abortPendingInstall();
	return true;
}

/**
 * Startup reconciliation of markPendingInstall. MUST run once per app start.
 * Success (running >= target) also clears the machine streak — this is the
 * only place a successful SILENT install (no hard-exit, no watchdog action)
 * gets recognized, so the breaker resets the moment an update actually works.
 */
function reconcilePendingInstall(): void {
	const map = loadFailures();
	const pending = map.pending;
	if (!pending) return;
	const current = app.getVersion();
	if (compareVersions(current, pending.target) >= 0) {
		log("INFO", `startup: pending install ${pending.fromVersion} -> ${pending.target} SUCCEEDED (running ${current})`);
		const { pending: _drop, ...rest } = map;
		saveFailures(rest);
		clearFailure(pending.target);
		clearConsecutiveFailures();
	} else {
		log("ERROR", `startup: pending install ${pending.fromVersion} -> ${pending.target} FAILED (still running ${current}) — counting failure`);
		const { pending: _drop, ...rest } = map;
		saveFailures(rest);
		recordFailure(pending.target, `startup reconciliation: still on ${current} after attempting ${pending.target}`);
	}
}

// #endregion immutable:updater-pending-accounting

/**
 * A per-user NSIS install MUST have its uninstall registry entry. A missing
 * entry (or an UninstallString pointing at a deleted exe) means the previous
 * install was broken or manually mangled — and since every upgrade runs the
 * OLD uninstaller first, any new auto-install attempt will fail with
 * "Failed to uninstall old application files". Detect that at startup and
 * block auto-update until the deployment is repaired by a manual install.
 */
export function inspectInstallHealth(): { healthy: boolean; reason?: string } {
	if (!enabled()) return { healthy: true };
	// electron-builder NSIS per-user key:
	// HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\<appId-or-guid>
	// Reading via PowerShell avoids pulling winreg into the main bundle.
	try {
		const child = spawn(
			"reg.exe",
			["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall", "/s", "/f", "Pi Virtual Employee", "/d"],
			{ stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
		);
		let out = "";
		child.stdout?.on("data", (d: Buffer) => { out += d.toString(); });
		let settled = false;
		const done = new Promise<boolean>((resolve) => {
			child.once("error", () => resolve(false));
			child.once("exit", () => {
				settled = true;
				resolve(out.includes("Pi Virtual Employee"));
			});
		});
		void done.then((found) => {
			if (!found) {
				log("ERROR", "install health: no HKCU uninstall registry entry found — install is broken; blocking auto-update until a manual repair install");
				setState({ phase: "error", currentVersion: app.getVersion(), message: "检测到安装不完整（缺少卸载注册表项），自动更新已暂停。请手动运行最新版安装包修复。" });
			}
		});
		// Non-blocking health probe; if reg.exe hangs, settle after 10s.
		setTimeout(() => {
			if (!settled) {
				settled = true;
				child.kill();
			}
		}, 10_000).unref();
	} catch {
		/* probe failure must never break startup */
	}
	return { healthy: true }; // provisional; async result flips state if broken
}

function updaterLogPath(): string {
	return join(app.getPath("userData"), UPDATE_LOG_DIR, UPDATE_LOG_FILE);
}

/** Redact token values and Gitee 403 HTML walls out of anything that reaches
 * logs or the settings-page error line. */
export function sanitizeUpdateError(text: string): string {
	let out = text;
	// Gitee rejects anonymous private-repo asset GETs with a full HTML wall; keep
	// only the head so the settings page shows one line, not 10KB of markup.
	if (/<!doctype html>/i.test(out)) {
		const head = out.slice(0, out.toLowerCase().indexOf("<!doctype html>")).trim();
		out = `${head || "HTTP 403"}（更新源返回了 403 页面：私有仓库需要配置更新源令牌，或仓库仍匿名不可读）`.slice(0, 300);
		return out;
	}
	// Strip any token-shaped assignment (e.g. `?token=…` or `access_token=…`).
	out = out.replace(/([?&](?:access_)?token=)[^\s&"']+/gi, "$1***");
	return out.slice(0, 500);
}

/** Re-apply the Authorization header on the updater from the given token
 * (empty clears it). Called at startup, on config save, and before every
 * check/download so a mid-session change takes effect without a restart. */
export function applyFeedAuth(token: string | undefined): void {
	const value = (token ?? "").trim();
	const current = autoUpdater.requestHeaders?.["authorization"];
	if (!value && !current) return;
	if (value && current === `token ${value}`) return; // idempotent: no re-log spam on every 6h check
	if (value) {
		autoUpdater.requestHeaders = { ...autoUpdater.requestHeaders, authorization: `token ${value}` };
		log("INFO", "update feed authorization header set (private repo mode)");
	} else {
		const rest = { ...autoUpdater.requestHeaders };
		delete rest.authorization;
		autoUpdater.requestHeaders = rest;
		log("INFO", "update feed authorization header cleared (anonymous mode)");
	}
}

/** Persist updater logs — packaged headless deployments have no visible console. */
function log(level: "INFO" | "WARN" | "ERROR", message: unknown): void {
	const text = typeof message === "string" ? message : String(message);
	const line = `[${new Date().toISOString()}] [${level}] ${sanitizeUpdateError(text)}`;
	if (level === "ERROR") console.error(line);
	else if (level === "WARN") console.warn(line);
	else console.log(line);
	try {
		mkdirSync(join(app.getPath("userData"), UPDATE_LOG_DIR), { recursive: true });
		appendFileSync(updaterLogPath(), line + "\n", "utf8");
	} catch {
		/* logging must never break update */
	}
}

const fileLogger = {
	info: (message?: unknown) => log("INFO", message ?? ""),
	warn: (message?: unknown) => log("WARN", message ?? ""),
	error: (message?: unknown) => log("ERROR", message ?? ""),
	debug: (message: string) => log("INFO", message),
};

/** Downloaded installer captured from update-downloaded for the watchdog. */
let downloadedInstallerPath: string | undefined;
/** Current private-repo feed token (config-driven). Empty = anonymous. */
let feedAuthToken = "";

/** Set/clear the feed token live. Wired from config:set in main; applied
 * immediately on the next check/download without a restart. */
export function setFeedAuthToken(token: string | undefined): void {
	feedAuthToken = (token ?? "").trim();
	applyFeedAuth(feedAuthToken);
}
/** Awaitable cleanup injected by main: browser, IM and local HTTP server. */
let prepareToInstall: (() => Promise<void>) | null = null;

export type UpdateState =
	| { phase: "idle"; currentVersion: string }
	| { phase: "checking"; currentVersion: string }
	| { phase: "available"; currentVersion: string; version: string; releaseNotes?: string; manualUrl: string }
	| { phase: "none"; currentVersion: string }
	| { phase: "downloading"; currentVersion: string; version: string; percent: number }
	| { phase: "ready"; currentVersion: string; version: string }
	| { phase: "error"; currentVersion: string; message: string };

let lastState: UpdateState = { phase: "idle", currentVersion: app.getVersion() };
/** Timestamp of the last COMPLETED update check (available / not-available).
 * Has to live outside UpdateState itself: the state union changes on every
 * download tick, and restarts must not treat "never checked" as stale. Used by
 * the manage_update status tool to flag stale "已是最新" conclusions. */
let lastCheckAt: number | undefined;
export function lastCheckTime(): number | undefined {
	return lastCheckAt;
}
let window: BrowserWindow | null = null;
let recheckTimer: NodeJS.Timeout | undefined;
let idlePollTimer: NodeJS.Timeout | undefined;
let checking = false;
/** Set by stopUpdater() (will-quit). An in-flight check's deadline timer and
 *  its retry ladder must not fire after that: stopUpdater can only clear the
 *  timer it owns, so the rest short-circuit on this flag (review P3). */
let updaterStopped = false;
/** True only while a checkNow() invocation owns the check window. Event
 * handlers use it to tell a LIVE check's terminal event from a ZOMBIE one: a
 * check abandoned by the 90s deadline can still emit update-available / error
 * minutes later, and those must not start a download or clobber the download
 * state machine (subagent review 2026-10-26 — the window this very fix opened
 * by releasing `checking`). */
let checkWindowOpen = false;
/** Guards double-wiring (the test hook throws instead of attaching twice). */
let eventsWired = false;
let downloading = false;
/** True only between downloadNow() and its terminal downloaded/error/cancelled event.
 *  The same autoUpdater "error" event reports check failures and download failures;
 *  pendingVersion alone cannot distinguish them after a prior update-available. */
let downloadInFlight = false;
/** Guard against re-entrant install: set once quitAndInstall has been issued. */
let installing = false;
let pendingVersion: string | undefined;
let pendingReleaseNotes: string | undefined;
/** One-shot request from an IM admin: install once the current update is downloaded. */
let requestedInstall = false;

/**
 * Unattended mode: download + install without a human at the UI. Wired by
 * main.ts to config (general.autoUpdate) and the engine's idle signal. Both
 * are getters so config changes apply without re-wiring.
 */
let unattendedEnabled: () => boolean = () => false;
let isEngineIdle: () => boolean = () => true;
/**
 * download_only mode: auto-check + auto-download still run, but the install
 * step NEVER runs unattended — the update stays "ready" until an admin
 * explicitly requests it (IM manage_update update, or the settings button).
 * Intended for hosts whose unattended NSIS install wedges (proven: the manual
 * silent install finishes in 14s, the unattended one wedges every time).
 */
let unattendedInstallBlocked: () => boolean = () => false;
/** Notifies admins (via IM) when a download_only update sits ready for install. */
let notifyReady: ((version: string, manualUrl: string) => void) | null = null;
/** Before installing, pause new IM turns; released on failure/timeout. */
let beginDrain: (() => void) | null = null;
let endDrain: (() => void) | null = null;

/** main.ts hooks the engine idle check + autoUpdate config in here. */
export function setupUnattended(opts: {
	enabled: () => boolean;
	isIdle: () => boolean;
	/** True when unattended INSTALL must not run (download_only mode). */
	installBlocked?: () => boolean;
	/** Called once per download when the update sits ready in download_only mode. */
	notifyReady?: (version: string, manualUrl: string) => void;
	beginDrain?: () => void;
	endDrain?: () => void;
	prepareToInstall?: () => Promise<void>;
}): void {
	unattendedEnabled = opts.enabled;
	isEngineIdle = opts.isIdle;
	unattendedInstallBlocked = opts.installBlocked ?? (() => false);
	notifyReady = opts.notifyReady ?? null;
	beginDrain = opts.beginDrain ?? null;
	endDrain = opts.endDrain ?? null;
	prepareToInstall = opts.prepareToInstall ?? null;
}

/** Whether this build can download and restart into a Windows update. */
export function updateCapability(): { supported: boolean; reason?: string } {
	if (process.platform !== "win32") return { supported: false, reason: "当前系统不是 Windows，仅 Windows 打包版支持自动更新" };
	if (!app.isPackaged) return { supported: false, reason: "开发模式不支持自动更新" };
	return { supported: true };
}

/** Whether the updater actually runs (packaged Windows only). */
function enabled(): boolean {
	return app.isPackaged && process.platform === "win32";
}

/** Push the current state to the renderer (no-op if the window is gone). */
function push(): void {
	const wc = window?.webContents;
	if (wc && !wc.isDestroyed()) wc.send("update:event", lastState);
}

/** Set + push in one step. */
function setState(next: UpdateState): void {
	lastState = next;
	push();
}

/** Coerce electron-updater release notes (string | { notes }) to plain text. */
function coerceNotes(notes: unknown): string | undefined {
	if (typeof notes === "string" && notes.trim()) return notes.trim();
	if (notes && typeof notes === "object" && typeof (notes as { notes?: string }).notes === "string") {
		return (notes as { notes: string }).notes.trim();
	}
	return undefined;
}

/** Manual-download URL for the given version (fallback when auto-download fails).
 * A browser cannot carry our Authorization header, so a private-repo asset URL
 * would 403 — point at the Gitee Release page instead (login → download). */
function manualUrl(version: string): string {
	if (feedAuthToken) return "https://gitee.com/xiaoliu10/pi-virtual-employee/releases/tag/" + (version ? "v" + version : "latest");
	return `${UPDATE_FEED}/Pi-Virtual-Employee-Setup-${version}-x64.exe`;
}

const downloadRetries = new DownloadRetryController();

/**
 * Sweep old install-dir backups (`<instDir>.old-*`) older than 7 days. The
 * watchdog removes its own backup after a successful install, and manual
 * rescues (rename + fresh install per the runbook) leave theirs for rollback —
 * either way, leftovers accumulate (~0.4GB each). 7 days is a comfortable
 * observation window; anything older is junk. Runs at startup and before each
 * update check (idempotent, near-free).
 */
const BACKUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function sweepOldInstallBackups(): void {
	if (process.platform !== "win32") return;
	const localAppData = process.env.LOCALAPPDATA;
	if (!localAppData) return;
	const programsDir = join(localAppData, "Programs");
	const prefix = "Pi Virtual Employee.old-";
	let entries: string[];
	try {
		entries = readdirSync(programsDir);
	} catch {
		return;
	}
	const cutoff = Date.now() - BACKUP_RETENTION_MS;
	for (const name of entries) {
		if (!name.startsWith(prefix)) continue;
		const full = join(programsDir, name);
		try {
			if (statSync(full).mtimeMs > cutoff) continue;
			rmSync(full, { recursive: true, force: true });
			log("INFO", `swept old install backup (>7d): ${full}`);
		} catch (err) {
			// Locked leftovers (files held open during a wedged install) retry on
			// the next sweep — never fatal.
			log("WARN", `could not sweep old install backup ${full}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
}

/** Test hook: attach the event wiring without setupAutoUpdater's Windows-only
 * filesystem/probe steps, so the packaged-module regression test can drive
 * checkNow against a stubbed autoUpdater. */
export function initUpdaterEventsForTest(): void {
	if (eventsWired) throw new Error("updater events already wired");
	wireEvents();
}


/** Wire electron-updater events → UpdateState. Called once at setup. */
function wireEvents(): void {
	eventsWired = true;
	autoUpdater.on("checking-for-update", () => {
		// Same zombie window gate as the terminal events: a late
		// checking-for-update from an abandoned check must NOT re-arm `checking`
		// — nothing owns resetting it after that (the deadline's finally already
		// ran), so the button would wedge on 「检查中」 again, which is the very
		// failure this timeout fix exists to eliminate (review P2-1).
		if (!checkWindowOpen) {
			log("WARN", "late checking-for-update arrived after its check window closed — ignoring");
			return;
		}
		checking = true;
		setState({ phase: "checking", currentVersion: app.getVersion() });
	});
	autoUpdater.on("update-available", (info: { version?: string; releaseNotes?: unknown } = {}) => {
		checking = false;
		lastCheckAt = Date.now();
		pendingVersion = info.version;
		downloadRetries.versionAvailable(info.version);
		pendingReleaseNotes = coerceNotes(info.releaseNotes);
		setState({
			phase: "available",
			currentVersion: app.getVersion(),
			version: info.version ?? "",
			releaseNotes: pendingReleaseNotes,
			manualUrl: manualUrl(info.version ?? ""),
		});
		// Auto-download deliberately does NOT happen here. electron-updater events
		// carry no owner: after check A times out and check B opens a new window,
		// A's late update-available is INDISTINGUISHABLE from B's own event, so a
		// window flag cannot attribute it (review P2-2 — a zombie could still
		// start a 97MB download inside B's window). Auto-download is therefore
		// driven by checkNow's per-call promise path, whose per-call flag has
		// exact attribution. This handler only RECORDS the information.
		if (!checkWindowOpen) {
			log("WARN", `late update-available for ${info.version ?? "?"} arrived after its check window closed — recording it without auto-download`);
		}
	});
	autoUpdater.on("update-not-available", () => {
		checking = false;
		lastCheckAt = Date.now();
		// A zombie not-available (window already closed by the deadline) must not
		// erase an admin's one-shot install intent or the download retry ladder —
		// it only reports what it found (review 2026-10-26).
		if (!checkWindowOpen) {
			log("WARN", "late update-not-available arrived after its check window closed — not touching install intent or download retries");
			setState({ phase: "none", currentVersion: app.getVersion() });
			return;
		}
		downloadRetries.reset();
		requestedInstall = false;
		setState({ phase: "none", currentVersion: app.getVersion() });
	});
	autoUpdater.on("download-progress", (progress: { percent?: number }) => {
		setState({
			phase: "downloading",
			currentVersion: app.getVersion(),
			version: pendingVersion ?? "",
			percent: Math.round(progress.percent ?? 0),
		});
	});
	autoUpdater.on("update-downloaded", (info: { version?: string; downloadedFile?: string } = {}) => {
		downloading = false;
		downloadInFlight = false;
		// A completed download clears the bounded download-retry ladder for this version.
		downloadRetries.reset(info.version);
		downloadedInstallerPath = info.downloadedFile;
		const targetVersion = info.version ?? pendingVersion ?? "unknown";
		log("INFO", `update downloaded: version=${targetVersion} file=${downloadedInstallerPath ?? "unknown"}`);
		setState({ phase: "ready", currentVersion: app.getVersion(), version: targetVersion });
		// download_only mode: never install unattended — park at "ready" and tell
		// an admin the update is waiting (once per download). Explicit requests
		// (IM manage_update update / settings button) set requestedInstall and
		// still proceed below.
		if (unattendedInstallBlocked() && !requestedInstall) {
			log("INFO", `download_only: update ${targetVersion} parked at ready — install requires an explicit admin request`);
			notifyReady?.(targetVersion, manualUrl(targetVersion));
			return;
		}
		if (!unattendedEnabled() && !requestedInstall) return;
		// Machine-level breaker: consecutive installs failed across DIFFERENT
		// target versions (0.2.17→0.2.18→0.2.21 pattern). Each per-version
		// counter resets on a version bump, so the per-target breaker below never
		// caught it — the box's old uninstaller breaks every upgrade identically.
		// Stop auto-INSTALL entirely until a manual repair install succeeds.
		if (machineBreakerOpen()) {
			requestedInstall = false;
			log("ERROR", `machine breaker open: ${consecutiveInstallFailures()} consecutive install failures across versions; auto-install disabled until manual repair`);
			setState({ phase: "error", currentVersion: app.getVersion(), message: `本机已连续 ${consecutiveInstallFailures()} 次自动安装失败（跨版本），已停止自动安装。请手动运行最新安装包修复一次，成功后自动更新自动恢复。` });
			return;
		}
		// Circuit breaker: this target already failed MAX_ATTEMPTS_PER_VERSION
		// times on this machine. Do NOT loop again — a broken old-uninstaller
		// makes every retry fail identically, and each failed attempt takes the
		// service down for minutes. Leave the update ready + manual URL.
		if (failureAttempts(targetVersion) >= MAX_ATTEMPTS_PER_VERSION) {
			requestedInstall = false;
			log("ERROR", `circuit breaker open: ${targetVersion} already failed ${MAX_ATTEMPTS_PER_VERSION}+ times; NOT auto-installing again. Manual install required.`);
			setState({ phase: "error", currentVersion: app.getVersion(), message: `版本 ${targetVersion} 在本机已连续安装失败 ${MAX_ATTEMPTS_PER_VERSION} 次，已停止自动重试。请手动运行安装包修复（下载链接在设置页）。` });
			return;
		}
		scheduleIdleRestart();
	});
	autoUpdater.on("error", (err: Error) => {
		const message = err.message || String(err);
		// Two very different errors share this event: a CHECK error and a DOWNLOAD
		// error. A check error arriving after its window closed (the deadline
		// already reported it) must not clear `downloading`/`downloadInFlight` or
		// overwrite a live download's state — that would wedge the download state
		// machine while electron-updater's own downloadPromise keeps running
		// (review 2026-10-26).
		// downloadInFlight is the reliable discriminator: downloadNow() sets it
		// synchronously BEFORE downloadUpdate() and only a terminal download event
		// clears it. So an in-flight download always has it set, and an error while
		// it is set belongs to that download (or is a late check error that must
		// not kill it). With no download in flight and the check window closed,
		// this is a late CHECK error whose deadline already reported it — ignore.
		const isZombieCheckError = !checkWindowOpen && !downloadInFlight;
		if (isZombieCheckError) {
			log("WARN", `late check error arrived after its window closed (${message}) — leaving download state untouched`);
			return;
		}
		checking = false;
		downloading = false;
		endDrain?.();
		setState({ phase: "error", currentVersion: app.getVersion(), message: sanitizeUpdateError(message) });
		const wasDownloadAttempt = downloadInFlight;
		downloadInFlight = false;
		const decision = wasDownloadAttempt
			? downloadRetries.handleFailure(pendingVersion, message, () => {
			// Reset to "available" so downloadNow's phase gate lets the bounded retry in.
			setState({
				phase: "available",
				currentVersion: app.getVersion(),
				version: pendingVersion ?? "",
				releaseNotes: pendingReleaseNotes,
				manualUrl: manualUrl(pendingVersion ?? ""),
			});
			void downloadNow().catch(() => {});
			})
			: { action: "ignore" as const };
		if (decision.action === "retry") {
			log("WARN", `transient download failure (${message}) — retry ${decision.attempt}/${decision.maxAttempts} in ${Math.round(decision.delayMs / 1000)}s; leaving electron-updater cache cleanup to electron-updater itself`);
			return;
		}
		if (decision.action === "stop") {
			// Download failures deliberately do NOT call recordFailure(): that file feeds
			// INSTALL breakers, while no install was attempted. The next scheduled check
			// resets this per-version ladder and gets another bounded retry window.
			log("ERROR", `download failed ${decision.attempts} times for ${pendingVersion} (${message}) — waiting for the next scheduled check`);
			requestedInstall = false;
			return;
		}
		requestedInstall = false;
	});
	autoUpdater.on("update-cancelled", () => {
		downloading = false;
		downloadInFlight = false;
		downloadRetries.reset();
		setState({ phase: "idle", currentVersion: app.getVersion() });
	});
}

/**
 * Unattended mode: poll the engine until it's idle (no in-flight agent turn),
 * then restart into the installer. Stops after IDLE_WAIT_TIMEOUT_MS — the
 * downloaded update still applies on the next normal quit, so giving up just
 * defers the restart rather than losing it.
 */
function scheduleIdleRestart(): void {
	// Once install has been issued, another download event / IM request must not
	// re-enter — the installer is already running.
	if (installing) return;
	if (idlePollTimer) clearInterval(idlePollTimer);
	const deadline = Date.now() + IDLE_WAIT_TIMEOUT_MS;
	idlePollTimer = setInterval(() => {
		if (installing) {
			clearInterval(idlePollTimer);
			idlePollTimer = undefined;
			return;
		}
		if (Date.now() > deadline) {
			clearInterval(idlePollTimer);
			idlePollTimer = undefined;
			requestedInstall = false;
			endDrain?.();
			return;
		}
		if (!isEngineIdle()) return;
		clearInterval(idlePollTimer);
		idlePollTimer = undefined;
		// Stop new IM turns first, then re-check before restarting. The first poll
		// fires only after this callback returns, so the current turn's reply has
		// time to leave engine.send() and reach the IM adapter.
		beginDrain?.();
		if (!isEngineIdle()) {
			scheduleIdleRestart();
			return;
		}
		quitAndInstall();
	}, IDLE_POLL_MS);
}

/** Scheduled-task name used to launch the watchdog parent-independently. */
const WATCHDOG_TASK_NAME = "PiVE-Update-Watchdog";

/** The --profile args this instance was launched with (empty for default). */
function profileArgs(): string[] {
	const i = process.argv.indexOf("--profile");
	if (i >= 0 && process.argv[i + 1]) return ["--profile", process.argv[i + 1]];
	const eq = process.argv.find((a) => a.startsWith("--profile="));
	return eq ? [eq] : [];
}

/**
 * Parse the wmic process table into the set of running profile names.
 * Exported for tests: the wmic call itself cannot run off a Windows box, but
 * the parsing rules below are where the field bug lived, so they are tested
 * against the REAL wmic /value output captured on 192.0.2.10 (2026-11-04).
 *
 * Empty-string entry = the default profile. A main process WITHOUT --profile
 * is NOT necessarily the default profile: a launch through a shortcut or a
 * PowerShell Start-Process arg-mangling can strip the flag while the app still
 * redirects its userData into profiles/<name> (main.ts). Reading a child's
 * --user-data-dir is the ONLY way to tell "real default" from "named profile
 * whose args were lost" — treating the latter as default relaunches it with NO
 * identity, and every later snapshot then inherits the empty entry
 * (field history: profiles=[Nova,] on every update since 2026-09-30, plus an
 * extra identity-less instance each time).
 */
export function parseRunningProfilesFromWmic(text: string): string[] {
	interface ProcRow { pid: number; ppid: number; cmd: string }
	const rows: ProcRow[] = [];
	let current: Partial<ProcRow> = {};
	// Redirected WMIC output uses CRCRLF on Windows. Splitting only CRLF
	// leaves a trailing CR in each field, so the anchored regex below drops
	// every row and the watchdog restores only its own profile. Accept all
	// CR/LF runs before parsing the fields (including LF-only fixtures).
	for (const line of text.split(/[\r\n]+/)) {
		const m = /^(CommandLine|ParentProcessId|ProcessId)=(.*)$/.exec(line);
		if (!m) continue;
		if (m[1] === "CommandLine") current.cmd = m[2].trim();
		else if (m[1] === "ParentProcessId") current.ppid = Number(m[2].trim());
		else if (m[1] === "ProcessId") current.pid = Number(m[2].trim());
		if (current.cmd !== undefined && current.pid !== undefined && current.ppid !== undefined) {
			rows.push({ pid: current.pid, ppid: current.ppid, cmd: current.cmd });
			current = {};
		}
	}
	const profiles = new Set<string>();
	for (const row of rows) {
		// Electron child processes (renderer/GPU/utility) embed the exe path
		// plus --type=... and carry no --profile — counting them fabricated
		// an empty default-profile entry (field: profiles=[b,,a]). They are
		// EVIDENCE for a parent's identity below, never an entry themselves.
		if (/--type=/.test(row.cmd)) continue;
		if (!row.cmd.includes("Pi Virtual Employee.exe")) continue;
		const p = /--profile[= ]([A-Za-z0-9_-]+)(?=[\s"]|$)/.exec(row.cmd);
		if (p) { profiles.add(p[1]); continue; }
		// Identity recovery needs AT LEAST TWO children agreeing on the same
		// profile (independent review P1-1): a single child cannot be told apart
		// from an ORPHANED child whose ppid value was reused by an unrelated
		// main process — recovering from that would start the instance with the
		// WRONG identity (it would hold the real profile's DB and lock), which
		// is worse than a bare extra instance. Electron normally spawns GPU +
		// utility + renderer children, so a live instance has several; an
		// orphan cluster usually has just one.
		const names: string[] = [];
		for (const child of rows) {
			if (child.ppid !== row.pid || !/--type=/.test(child.cmd)) continue;
			// Quoted or unquoted; stop at the next flag so an unquoted value
			// containing a space cannot smear into the next argument.
			const ud = /--user-data-dir=(?:"([^"]+)"|(.+?))(?=\s+--|$)/.exec(child.cmd);
			const dir = ud?.[1] ?? ud?.[2];
			// Windows paths are case-insensitive; the app writes "profiles".
			const name = dir && /[\\/]profiles[\\/]([A-Za-z0-9_-]+)[\\/]?$/i.exec(dir.trim())?.[1];
			if (name && name.toLowerCase() !== "default") names.push(name);
		}
		const recovered = names.length >= 2 && names.every((n) => n === names[0]) ? names[0] : "";
		// No/insufficient/conflicting evidence (just started, or an orphan) →
		// conservative "": same as before, never worse. A wrong guess would be
		// far worse than a bare extra instance.
		profiles.add(recovered);
	}
	return [...profiles];
}

/**
 * Profiles of every RUNNING instance of this app on the box (NSIS kills by
 * image name, so all of them go down together — the watchdog must bring back
 * exactly the set that was alive, no more). Snapshotted via wmic just before
 * the quit; empty-string entry = the default profile. On wmic failure we fall
 * back to this instance's own args only.
 */
function snapshotRunningProfiles(): string[] {
	if (process.platform !== "win32") return [];
	try {
		const out = spawnSync(
			"wmic.exe",
			["process", "where", "name='Pi Virtual Employee.exe'", "get", "commandline,processid,parentprocessid", "/value"],
			{ encoding: "utf8", windowsHide: true, timeout: 10_000 },
		);
		// wmic is deprecated/absent on Windows 11: an empty table would silently
		// reduce the snapshot to THIS instance only, stranding every sibling
		// profile on the old version with no signal (review P2-4).
		if (out.status !== 0 || !(out.stdout ?? "").trim()) {
			log("WARN", `snapshotRunningProfiles: wmic unavailable/empty (status=${out.status}) — only this instance's own profile will be restored`);
		}
		const profiles = new Set(parseRunningProfilesFromWmic(out.stdout ?? ""));
		// Always include self so a wmc miss can't strand the updating instance.
		profiles.add(profileArgs()[1] ?? "");
		return [...profiles];
	} catch {
		return [profileArgs()[1] ?? ""];
	}
}

/**
 * Independent PowerShell watchdog — the sole INSTALLER DRIVER and restarter of
 * the app after an update. Runs outside Electron, launched via the Task
 * Scheduler (schtasks children have no parent linkage to the dying app); when
 * schtasks is unavailable the fallback chain is WMI Win32_Process.Create
 * (reparented to WmiPrvSE, survives the app's taskkill /T) and last a detached
 * spawn.
 *
 * Why the watchdog RUNS the installer instead of watching electron-updater's:
 * electron-updater starts NSIS while the app is still tearing down, and that
 * race wedged the uninstall-old step on at least one host SEVEN outages in a
 * row — while the identical manual sequence (app fully dead → kill stale
 * installers → installer /S → relaunch) succeeded every single time (12-14s).
 * So the app now exits itself and the watchdog performs the install:
 *
 * 1. Waits for the app to exit (max 120s) — if it never exits, the install was
 *    abandoned and the watchdog stands down.
 * 2. Kills stale installers, runs the captured installer copy with /S (max
 *    300s — the proven silent install takes seconds), and relaunches the app
 *    exe DIRECTLY via Start-Process with the pre-quit profile snapshot (a
 *    multi-profile box gets every instance restored; no interactive desktop
 *    needed). A wedged install is killed, bumped to the machine-level failure
 *    counter, and the launch proceeds on whatever is installed — service
 *    first; a failed update waits for a manual repair.
 */
/**
 * Build the PowerShell watchdog script as a pure string.
 *
 * Extracted from startInstallWatchdog so the script's contract is testable
 * without launching a real installer (the field failure on 2026-11-05 —
 * upgrade to 0.2.193 recorded FAILED because the rename hit a still-held
 * app.asar — was invisible to every existing suite).
 */
export function buildWatchdogScript(input: {
	updaterLogPath: string;
	appExe: string;
	markerPath: string;
	relaunch: string;
	installerCopy: string;
	armPid: number;
	failureFileName: string;
	watchdogTaskName: string;
}): string {
	const {
		updaterLogPath, appExe, markerPath, relaunch, installerCopy,
		armPid, failureFileName, watchdogTaskName,
	} = input;
	const exeName = "Pi Virtual Employee";
	const FATAL = ""; // (reserved)
	void FATAL;
	return [
			"$ErrorActionPreference = 'SilentlyContinue'",
			"function Log($m) { Add-Content -Path $log -Value \"[$([DateTime]::UtcNow.ToString('o'))] $m\" }",
			`$log = '${escapePowerShellSingleQuoted(updaterLogPath)}'`,
			`$appExe = '${escapePowerShellSingleQuoted(appExe)}'`,
			`$marker = '${escapePowerShellSingleQuoted(markerPath)}'`,
			`$profileLaunch = @(${relaunch})`,
			`$exeName = '${escapePowerShellSingleQuoted(exeName)}'`,
			`$installerCopy = '${escapePowerShellSingleQuoted(installerCopy)}'`,
			// The arming app's own PID. phase0a must wait for THIS process to
			// exit — not for the image name to vanish: a sibling profile on the
			// same install keeps the image name alive, which made phase0a stand
			// down forever while the arming instance sat dead (0.2.36 field:
			// instance B offline 11 min while instance A still ran).
			`$armPid = ${armPid}`,
			// Remove the scheduled task that launched us — the app also sweeps a
			// stale task at startup, this covers the normal exit paths.
			`& schtasks.exe /Delete /TN '${escapePowerShellSingleQuoted(watchdogTaskName)}' /F | Out-Null`,
			"Log ('watchdog: started pid=' + $PID + ' profiles=[' + ($profileLaunch -join ',') + ']')",
			// update-failures.json lives one directory up from logs/updater.log.
			// The watchdog is an independent PowerShell process, so it bumps the
			// machine-level consecutive-failure counter itself when the installer
			// wedges — belt-and-braces alongside the app-side pending marker.
			`$failuresFile = Join-Path (Split-Path (Split-Path $log -Parent) -Parent) '${failureFileName}'`,
			"function TestApp { return [bool](Get-Process -Name $exeName -ErrorAction SilentlyContinue) }",
			"function TestInstaller { return [bool](Get-Process | Where-Object { $_.ProcessName -like 'Pi-Virtual-Employee-Setup*' }) }",
			"function KillStaleInstallers {",
			"  Get-Process | Where-Object { $_.ProcessName -like 'Pi-Virtual-Employee-Setup*' } | Stop-Process -Force",
			"}",
			"function LaunchApp {",
			"  if (-not (Test-Path $appExe)) { return $false }",
			// A watchdog spawned from the app process inherits its environment —
			// on hosts where ELECTRON_RUN_AS_NODE (or any ELECTRON_*) is set,
			// Start-Process would launch the exe as a bare Node process that
			// exits instantly ("direct app launch failed"). Launch the app with
			// a clean environment, like a fresh user launch.
			"  Get-ChildItem Env:ELECTRON_* -ErrorAction SilentlyContinue | Remove-Item -ErrorAction SilentlyContinue",
			"  # The arming instance is already dead, but a sibling profile that",
			"  # never entered quitAndInstall may still be running the OLD version",
			"  # from the renamed dir (rename+fresh install leaves it untouched).",
			"  # Bounce every remaining instance so the snapshotted set comes back",
			"  # uniformly on the new version — without this the old sibling would",
			"  # win the single-instance lock and survive the update on the old",
			"  # version.",
			"  Get-Process -Name $exeName -ErrorAction SilentlyContinue | Stop-Process -Force",
			"  Start-Sleep -Seconds 2",
			"  foreach ($p in $profileLaunch) {",
			"    if ($p) { Start-Process -FilePath $appExe -ArgumentList @('--profile', $p) }",
			"    else { Start-Process -FilePath $appExe }",
			"  }",
			"  Start-Sleep -Seconds 30",
			"  return (TestApp)",
			"}",
			"function BumpFailureCount {",
			"  try {",
			"    $obj = [ordered]@{ versions = [ordered]@{}; consecutiveFailures = 1; lastConsecutiveError = 'watchdog: installer wedged, service restored to previous version (or failed to restore)' }",
			"    if (Test-Path $failuresFile) { $raw = Get-Content -Raw -Path $failuresFile | ConvertFrom-Json; if ($raw.versions) { $obj.versions = $raw.versions }; if ($raw.consecutiveFailures) { $obj.consecutiveFailures = [int]$raw.consecutiveFailures + 1 } }",
			"    $obj | ConvertTo-Json -Depth 5 | Set-Content -Path $failuresFile -Encoding UTF8",
			"    Log ('watchdog: bumped machine-level failure count to ' + $obj.consecutiveFailures)",
			"  } catch { Log ('watchdog: failed to write failure record: ' + $_.Exception.Message) }",
			"}",
			// Phase 0a: this watchdog may come up BEFORE the app has quit.
			// Wait for the ARMING PID to exit (the hard-exit timer bounds the
			// app at ~10-15s; 120s is generous). If it never exits, the install
			// was abandoned and we stand down — the app is still alive then, so
			// there is nothing to relaunch. (PID reuse inside the window would
			// only make us wait out the 120s — fail-safe.)
			"Log 'watchdog phase0a: waiting for app to exit (max 120s)'",
			"$grace = (Get-Date).AddSeconds(120)",
			"while ((Get-Date) -lt $grace -and (Get-Process -Id $armPid -ErrorAction SilentlyContinue)) { Start-Sleep -Seconds 2 }",
			"if (Get-Process -Id $armPid -ErrorAction SilentlyContinue) { Log 'watchdog: arming app never exited — install abandoned, standing down'; Set-Content -Path $marker -Value 'ok'; exit 0 }",
			// Phase 1: the arming app is gone, but a sibling profile that never
			// entered quitAndInstall may still hold the install dir open — the
			// rename below would then fail and fall back to the in-place NSIS
			// path whose uninstall-old step wedged 8/8 on the cloud box. Bounce
			// every remaining instance first (the arming app is already dead,
			// so this only takes old-version siblings); after this even the
			// in-place fallback runs in the app-fully-dead configuration that
			// every manual rescue proved fast.
			"Log 'watchdog phase1: app exited; killing stale installers and running the update silently'",
			// KILL THE TREE, NOT JUST THE MAIN PROCESS (field 2026-11-05):
			// Stop-Process -Force kills only the main process; Electron's
			// renderer/gpu/utility children outlive it for a moment and keep the
			// old app.asar FILE MAPPING alive. The rename below then fails with
			// 'access denied' and NSIS falls back to the in-place path, exiting
			// code=2 — the whole upgrade is recorded as FAILED while the app is
			// still on the old version. taskkill /T takes the tree down the same
			// way the app's own killOwnProcessTree does.
			"Get-Process -Name $exeName -ErrorAction SilentlyContinue | ForEach-Object {",
			"  $killed = $_.Id",
			"  & taskkill.exe /pid $killed /t /f 2>&1 | Out-Null",
			"  if (Get-Process -Id $killed -ErrorAction SilentlyContinue) { Stop-Process -Id $killed -Force -ErrorAction SilentlyContinue }",
			"}",
			// Children can linger a beat after their parent's handle closes; wait
			// for the exe set to drain instead of a fixed 2s guess.
			"$drain = (Get-Date).AddSeconds(15)",
			"while ((Get-Date) -lt $drain -and (Get-Process -Name $exeName -ErrorAction SilentlyContinue)) { Start-Sleep -Milliseconds 500 }",
			"KillStaleInstallers",
			"Start-Sleep -Seconds 2",
			// Root cause of all 8 outages on the cloud box (field, 2026-09-06):
			// NSIS installing IN PLACE over the old tree wedges in the
			// uninstall-old-files step (5min+, zero file writes, WorkingSet 2.2MB)
			// every single time — while renaming the old install dir away and
			// letting NSIS do a FRESH install completes in ~15s. So rename first;
			// fall back to in-place only if the rename is blocked by a locked file.
			"$instDir = Split-Path $appExe -Parent",
			"$oldDir = ''",
			// Retry: a file mapping released microseconds ago still refuses the
			// rename, and ONE refusal used to drop us onto the in-place path
			// (which wedges). Three spaced attempts turn a transient linger into
			// a success; genuine locks still fall through to the in-place path.
			"$renameErr = ''",
			"for ($attempt = 1; $attempt -le 3; $attempt++) {",
			"  try {",
			"    $oldName = (Split-Path $instDir -Leaf) + '.old-' + (Get-Date -Format 'yyyyMMdd-HHmmss')",
			"    Rename-Item -Path $instDir -NewName $oldName -ErrorAction Stop",
			"    $oldDir = Join-Path (Split-Path $instDir -Parent) $oldName",
			"    Log ('watchdog phase1: old install dir renamed out of the way -> ' + $oldDir + ' (attempt ' + $attempt + ')')",
			"    break",
			"  } catch {",
			"    $oldDir = ''",
			"    $renameErr = $_.Exception.Message",
			"    if ($attempt -lt 3) { Start-Sleep -Seconds 3 }",
			"  }",
			"}",
			"if (-not $oldDir) { Log ('watchdog phase1: rename failed after 3 attempts (locked?) — installing in place: ' + $renameErr) }",
			"$instProc = Start-Process -FilePath $installerCopy -ArgumentList '/S' -PassThru",
			"$instDeadline = (Get-Date).AddSeconds(300)",
			"while ($instProc -and (-not $instProc.HasExited) -and ((Get-Date) -lt $instDeadline)) { Start-Sleep -Seconds 5 }",
			"if (-not $instProc) {",
			"  Log 'watchdog phase1: silent install failed to start'",
			"} elseif (-not $instProc.HasExited) {",
			"  Log 'watchdog phase1: silent install wedged; killing it and bumping failure count'",
			"  BumpFailureCount",
			"  Stop-Process -Id $instProc.Id -Force",
			"  Start-Sleep -Seconds 5",
			"} else {",
			"  Log ('watchdog phase1: silent install exited code=' + $instProc.ExitCode)",
			"}",
			"$d2 = (Get-Date).AddSeconds(120)",
			"while ((Get-Date) -lt $d2 -and (TestInstaller)) { Start-Sleep -Seconds 5 }",
			"Start-Sleep -Seconds 3",
			// Fresh install succeeded → the renamed old tree is junk; reclaim it.
			// Locked leftovers stay on disk rather than risking the relaunch.
			"if ($oldDir -and (Test-Path $appExe)) {",
			"  Remove-Item -Path $oldDir -Recurse -Force -ErrorAction SilentlyContinue",
			"  if (Test-Path $oldDir) { Log ('watchdog phase1: old install dir kept (locked): ' + $oldDir) } else { Log 'watchdog phase1: old install dir removed' }",
			"}",
			// Direct launch of the installed exe — no desktop required.
			"if (LaunchApp) { Log 'watchdog: service relaunched (update installed, or previous version restored after a wedged install)'; Set-Content -Path $marker -Value 'ok'; exit 0 }",
			// The fresh install never produced an exe — roll the renamed old tree
			// back into place and restore service on the previous version.
			"if ($oldDir -and -not (Test-Path $appExe)) {",
			"  Log 'watchdog: new install did not produce the exe — rolling back to the renamed old install dir'",
			"  Remove-Item -Path $instDir -Recurse -Force -ErrorAction SilentlyContinue",
			"  Rename-Item -Path $oldDir -NewName (Split-Path $instDir -Leaf) -ErrorAction SilentlyContinue",
			"  if (LaunchApp) { Log 'watchdog: service relaunched (previous version restored after a failed install)'; Set-Content -Path $marker -Value 'ok'; exit 0 }",
			"}",
			"Log 'watchdog: direct app launch failed — exe missing or damaged; manual repair install required'",
			"exit 2",
	].join("\r\n");
}

function startInstallWatchdog(): "wmi" | "schtasks" | "detached" | "failed" {
	if (process.platform !== "win32" || !downloadedInstallerPath) {
		log("WARN", "watchdog skipped: downloaded installer path unavailable");
		return "failed";
	}
	try {
		const dir = join(app.getPath("userData"), WATCHDOG_DIR);
		mkdirSync(dir, { recursive: true });
		const installerCopy = join(dir, basename(downloadedInstallerPath));
		const scriptPath = join(dir, "watch-update.ps1");
		const wrapperPath = join(dir, "watch-update.cmd");
		const markerPath = join(dir, "completed.txt");
		rmSync(markerPath, { force: true });
		copyFileSync(downloadedInstallerPath, installerCopy);
		const exeName = "Pi Virtual Employee";
		const appExe = process.execPath;
		// Snapshot the RUNNING instances now — after the quit it's too late
		// (NSIS kills them all). Empty-string entry = default profile.
		const runningProfiles = snapshotRunningProfiles();
		const relaunch = runningProfiles.map((p) => `'${escapePowerShellSingleQuoted(p)}'`).join(", ");
		const script = buildWatchdogScript({
			updaterLogPath: updaterLogPath(),
			appExe,
			markerPath,
			relaunch,
			installerCopy,
			armPid: process.pid,
			failureFileName: FAILURE_FILE,
			watchdogTaskName: WATCHDOG_TASK_NAME,
		});
		writeFileSync(scriptPath, script, "utf8");
		// Task Scheduler's /TR is length- and quote-limited; a tiny .cmd wrapper
		// keeps it to a single quoted path.
		writeFileSync(wrapperPath, `@echo off\r\npowershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${scriptPath}"\r\n`, "utf8");

		// Arm SYNCHRONOUSLY (spawnSync, blocking). The previous chain relied on
		// async child-exit callbacks — the app could quit (or taskkill its own
		// tree) before ANY callback fired, leaving zero watchdog processes alive
		// behind an "install handed to watchdog" line (0.2.31 field failure,
		// twice). When this function returns, the watchdog either exists outside
		// our process tree, or the caller knows exactly why not.
		const psExe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		const inner = `${psExe} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${scriptPath}"`;
		// Field finding (0.2.31, twice): Win32_Process.Create returned ReturnValue 0
		// and the app logged "armed via WMI", yet no watchdog process ever existed
		// on the box — the created process died instantly (bare `powershell.exe`
		// fails to resolve inside the WMI host context). The arm now uses the
		// absolute powershell path, sets an explicit CurrentDirectory, and VERIFIES
		// the created PID is still alive 3s later — falling through to the next
		// mechanism when it isn't, instead of trusting ReturnValue.
		const wmiCommand = [
			`$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${inner.replace(/'/g, "''")}'; CurrentDirectory = '${escapePowerShellSingleQuoted(dir)}' }`,
			"if ($r.ReturnValue -ne 0) { Write-Output ('CREATE-FAIL ' + $r.ReturnValue); exit 1 }",
			"Start-Sleep -Seconds 3",
			"if (Get-Process -Id $r.ProcessId -ErrorAction SilentlyContinue) { Write-Output ('ALIVE ' + $r.ProcessId) } else { Write-Output ('DIED ' + $r.ProcessId); exit 1 }",
		].join("; ");

		// 1) WMI: Win32_Process.Create parents the watchdog to WmiPrvSE.exe —
		//    outside both our job object and the taskkill /T tree-kill.
		try {
			const wmi = spawnSync(psExe, ["-NoProfile", "-NonInteractive", "-Command", wmiCommand], {
				encoding: "utf8", timeout: 30_000, windowsHide: true,
			});
			const wmiOut = wmi.stdout?.trim() ?? "";
			if (wmi.status === 0 && wmiOut.startsWith("ALIVE")) {
				log("INFO", `watchdog armed via WMI Win32_Process: pid=${wmiOut.split(/\s+/)[1] ?? "?"} installer=${installerCopy}`);
				return "wmi";
			}
			log("WARN", `watchdog WMI create failed (exit=${wmi.status} out=${wmiOut || "(none)"}) — trying schtasks`);
		} catch (err) {
			log("WARN", `watchdog WMI create threw: ${err instanceof Error ? err.message : String(err)} — trying schtasks`);
		}

		// 2) schtasks: the Task Scheduler service owns the watchdog (also tree-
		//    independent). Create + Run, both synchronous.
		try {
			const startAt = new Date(Date.now() + 2 * 60_000);
			const hhmm = `${String(startAt.getHours()).padStart(2, "0")}:${String(startAt.getMinutes()).padStart(2, "0")}`;
			const create = spawnSync("schtasks.exe", ["/Create", "/F", "/TN", WATCHDOG_TASK_NAME, "/SC", "ONCE", "/ST", hhmm, "/TR", `"${wrapperPath}"`], {
				encoding: "utf8", timeout: 20_000, windowsHide: true,
			});
			if (create.status !== 0) {
				log("WARN", `watchdog schtasks create exit=${create.status} — falling back to detached spawn`);
			} else {
				const run = spawnSync("schtasks.exe", ["/Run", "/TN", WATCHDOG_TASK_NAME], { encoding: "utf8", timeout: 20_000, windowsHide: true });
				if (run.status === 0) {
					log("INFO", `watchdog armed via schtasks: installer=${installerCopy} relaunchArgs=[${profileArgs().join(" ")}]`);
					return "schtasks";
				}
				log("WARN", `watchdog schtasks run exit=${run.status} — falling back to detached spawn`);
			}
		} catch (err) {
			log("WARN", `watchdog schtasks failed: ${err instanceof Error ? err.message : String(err)} — falling back to detached spawn`);
		}

		// 2b) Register-ScheduledTask: same Task Scheduler ownership (tree-kill
		//     immune) via the cmdlet/CIM surface instead of schtasks.exe — on the
		//     cloud box schtasks.exe exits 1 on everything while the
		//     ScheduledTasks module is a different access path. Verify the task
		//     actually reached Running before trusting it.
		try {
			const regCommand = [
				`$action = New-ScheduledTaskAction -Execute '${escapePowerShellSingleQuoted(psExe)}' -Argument '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${scriptPath}"'`,
				"$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1)",
				`Register-ScheduledTask -TaskName '${WATCHDOG_TASK_NAME}' -Action $action -Trigger $trigger -Force | Out-Null`,
				`Start-ScheduledTask -TaskName '${WATCHDOG_TASK_NAME}'`,
				"Start-Sleep -Seconds 3",
				`$st = (Get-ScheduledTask -TaskName '${WATCHDOG_TASK_NAME}' -ErrorAction SilentlyContinue).State`,
				"if ($st -eq 'Running') { Write-Output 'TASK-RUNNING' } else { Write-Output ('TASK-STATE ' + $st); exit 1 }",
			].join("; ");
			const reg = spawnSync(psExe, ["-NoProfile", "-NonInteractive", "-Command", regCommand], {
				encoding: "utf8", timeout: 30_000, windowsHide: true,
			});
			const regOut = reg.stdout?.trim() ?? "";
			if (reg.status === 0 && regOut.includes("TASK-RUNNING")) {
				log("INFO", `watchdog armed via Register-ScheduledTask: installer=${installerCopy}`);
				return "schtasks";
			}
			log("WARN", `watchdog Register-ScheduledTask failed (exit=${reg.status} out=${regOut || "(none)"}) — falling back to detached spawn`);
		} catch (err) {
			log("WARN", `watchdog Register-ScheduledTask threw: ${err instanceof Error ? err.message : String(err)} — falling back to detached spawn`);
		}

		// 3) Last resort: detached spawn. This watchdog is still a child in the
		//    PPID tree, so the caller MUST NOT taskkill the tree in this mode —
		//    it signals the mode back via the return value.
		spawnWatchdogDirect(scriptPath, installerCopy);
		return "detached";
	} catch (err) {
		log("ERROR", `watchdog setup failed: ${err instanceof Error ? err.message : String(err)}`);
		return "failed";
	}
}

/** Fallback watchdog launch (previous, less reliable mechanism). The child
 *  powershell inherits our environment — strip ELECTRON_* (notably
 *  ELECTRON_RUN_AS_NODE) so nothing it launches degrades to a bare Node
 *  process, and so its own child processes start from a clean slate. */
function spawnWatchdogDirect(scriptPath: string, installerCopy: string): void {
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (/^ELECTRON_/i.test(key)) delete env[key];
	}
	const child = spawn(
		"powershell.exe",
		["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
		{ detached: true, stdio: "ignore", windowsHide: true, env },
	);
	child.once("error", (err) => log("ERROR", `watchdog process failed: ${err.message}`));
	child.unref();
	log("INFO", `watchdog armed via detached spawn: pid=${child.pid ?? "unknown"} installer=${installerCopy}`);
}

/** Sweep a watchdog scheduled task left over from a previous run (startup). */
function cleanupWatchdogTask(): void {
	if (process.platform !== "win32") return;
	try {
		const child = spawn("schtasks.exe", ["/Delete", "/TN", WATCHDOG_TASK_NAME, "/F"], { stdio: "ignore", windowsHide: true });
		child.once("error", () => {});
		child.unref();
	} catch {
		/* best effort */
	}
}

function escapePowerShellSingleQuoted(value: string): string {
	return value.replace(/'/g, "''");
}

/**
 * Kill this process's own tree BEFORE the hard exit. process.exit(0) only ends
 * the Electron main/renderer processes — detached children (Playwright's
 * Chromium, node helpers spawned with detached:true) survive, keep handles on
 * files inside the app directory, and the NSIS old-uninstaller then hangs
 * forever in "Failed to uninstall old application files" waiting to delete
 * them (the 1h+ wedged-installer state behind three outages). taskkill /T
 * takes the whole tree by PID; fire-and-forget, best effort.
 */
function killOwnProcessTree(): void {
	if (process.platform !== "win32") return;
	try {
		const killer = spawn(
			`${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`,
			["/pid", String(process.pid), "/t", "/f"],
			{ stdio: "ignore", windowsHide: true, detached: true },
		);
		killer.unref();
		log("INFO", `killOwnProcessTree: taskkill /pid ${process.pid} /t /f dispatched`);
	} catch (err) {
		log("WARN", `killOwnProcessTree failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

/** Compare dotted versions numerically ("0.2.14" vs "0.2.9"). */
function compareVersions(a: string, b: string): number {
	const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
	const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
	for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
		const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/** Schedule the periodic recheck. */
function scheduleRecheck(): void {
	if (recheckTimer) clearInterval(recheckTimer);
	recheckTimer = setInterval(() => {
		void checkNow().catch(() => {});
	}, RECHECK_INTERVAL_MS);
}

/**
 * Install the downloaded update: silent re-install over the current install
 * (no UAC under oneClick per-user mode) + relaunch. The `installing` flag
 * prevents re-entry from concurrent triggers (update-downloaded event, IM
 * manage_update, renderer install button). If app.quit() hasn't completed in
 * 15s (Playwright/DingTalk child process holding the loop), force-exit so the
 * NSIS installer isn't left waiting forever.
 */
/**
 * Install an already-downloaded update IMMEDIATELY — the admin's explicit
 * 「立刻安装」/「确认更新到最新版」. Skips the idle wait: forceAbort takes down
 * in-flight agent turns first, then the standard guarded quit runs (drain →
 * watchdog arm → NSIS). Bypasses unattendedInstallBlocked: an explicit admin
 * command IS the confirmation download_only mode asks for. The machine-level
 * failure breaker is still enforced (quitAndInstall refuses and leaves
 * `installing` false, which we surface as an error).
 */
export function installNow(forceAbort?: () => void): { ok: boolean; error?: string } {
	if (!enabled()) return { ok: false, error: "当前环境不支持自动更新" };
	if (installing) return { ok: false, error: "安装已在进行中" };
	if (!pendingVersion) return { ok: false, error: "没有已下载待安装的新版本（先用 action=update 下载）" };
	log("INFO", `install-now requested: current=${app.getVersion()} target=${pendingVersion}`);
	try {
		forceAbort?.();
	} catch (err) {
		log("WARN", `install-now force-abort failed: ${err instanceof Error ? err.message : err}`);
	}
	beginDrain?.();
	quitAndInstall();
	if (!installing) {
		return { ok: false, error: "安装被拒绝：本机连续安装失败熔断中——请手动下载安装包修复一次" };
	}
	return { ok: true };
}

export function quitAndInstall(): void {	if (!enabled() || installing) return;
	// Machine-level breaker: repeated cross-version install failures (usually a
	// broken old uninstaller) — refuse to take the app down again; a manual
	// repair install is the documented exit.
	if (machineBreakerOpen()) {
		log("ERROR", "quitAndInstall blocked: machine breaker open (consecutive install failures)");
		setState({
			phase: "error",
			currentVersion: app.getVersion(),
			message: `本机已连续 ${consecutiveInstallFailures()} 次自动安装失败，已禁用自动安装。请手动下载最新安装包修复一次，成功后自动恢复。`,
		});
		return;
	}
	installing = true;
	requestedInstall = false;
	const targetVersion = pendingVersion ?? "unknown";
	log("INFO", `install requested: current=${app.getVersion()} target=${targetVersion}`);
	// Persist the attempt BEFORE quitting: if the app comes back still on the
	// old version, startup reconciliation counts the failure (the breaker then
	// trips in-process — no dependence on the watchdog being alive).
	markPendingInstall(targetVersion);

	// electron-updater starts NSIS BEFORE calling app.quit(). Drain new work,
	// allow the final response to flush, then close Chromium/IM/HTTP before NSIS
	// starts; otherwise the old process tree can keep the silent installer stuck.
	void (async () => {
		// Per-attempt handover state (see the arm site below): whether a watchdog
		// owns this attempt, and the legacy-fallback reclaimer.
		let handoverArmed = false;
		let legacyRecoveryTimer: NodeJS.Timeout | undefined;
		try {
			beginDrain?.();
			await new Promise((resolve) => setTimeout(resolve, REPLY_FLUSH_DELAY_MS));
			if (prepareToInstall) {
				// Teardown is best-effort and CANNOT fail the install (v0.2.172):
				// our own process quits right after this, and process exit releases
				// every handle a slow step failed to release (DB addon mapping, IM
				// sockets, Playwright pages, HTTP keep-alives). The old behaviour —
				// reject on a 10s ceiling that the per-step budgets alone could exceed
				// — aborted healthy installs and, worse, recorded the abort as an
				// install failure (see abortPendingInstall).
				let cleanupTimer: NodeJS.Timeout | undefined;
				const cleanupOutcome = await Promise.race([
					prepareToInstall()
						.then(() => "ok" as const)
						.catch((err: unknown) => {
							// Content suppressed: teardown errors may carry paths/tokens.
							log("WARN", `install cleanup rejected (${err instanceof Error ? err.constructor.name : typeof err}) — proceeding, exit releases the rest`);
							return "failed" as const;
						}),
					new Promise<"timeout">((resolve) => {
						cleanupTimer = setTimeout(() => resolve("timeout"), PREPARE_INSTALL_TIMEOUT_MS);
					}),
				]);
				if (cleanupTimer) clearTimeout(cleanupTimer);
				if (cleanupOutcome === "timeout") {
					log("WARN", `install cleanup exceeded ${PREPARE_INSTALL_TIMEOUT_MS >= 1_000 ? `${Math.round(PREPARE_INSTALL_TIMEOUT_MS / 1_000)}s` : `${PREPARE_INSTALL_TIMEOUT_MS}ms`} — proceeding with install; exit releases remaining handles`);
				} else if (cleanupOutcome === "failed") {
					// A rejected teardown still installs: the watchdog + forced exit
					// own the NSIS handover from here.
					log("WARN", "install cleanup incomplete — continuing to watchdog handover");
				}
			}
			// Arm the watchdog synchronously (spawnSync — blocking). When this
			// returns, the watchdog either exists OUTSIDE our process tree
			// ("wmi"/"schtasks" — taskkill /T cannot reach it), or is a PPID
			// child ("detached" — caller must skip the tree-kill), or every
			// mechanism failed ("failed" — legacy fallback below).
			const armed = startInstallWatchdog();
			// Remember whether the watchdog owns the attempt: `app.quit()` throwing
			// AFTER a successful arm must NOT drop the pending marker, because the
			// watchdog will still run the installer once this PID dies — that is a
			// real attempt whose failure needs counting at next startup
			// (subagent review P1-3).
			handoverArmed = armed !== "failed";

			const hardExitTimer = setTimeout(() => {
				// Forced exit: outcome is unknowable from here, and the watchdog
				// owns the install from here on. Failure accounting is the startup
				// reconciliation's job now (pending marker written above) —
				// double-counting here made a single failed install trip the
				// breaker twice as fast.
				log("ERROR", "app.quit() 未在宽限期内退出，强制退出，移交 watchdog");
				// A "detached" watchdog is a PPID child of this process —
				// taskkill /T would take it down with the tree. Skip the
				// tree-kill in that mode: the watchdog's own KillStaleInstallers
				// and wedged-install branch handle the leftovers.
				if (armed !== "detached") killOwnProcessTree();
				process.exit(0);
			}, APP_EXIT_GRACE_MS);
			hardExitTimer.unref();
			if (armed === "failed") {
				// Every arm mechanism failed (WMI, schtasks, detached). Quitting
				// now would leave the app DOWN with nothing to install — fall
				// back to the legacy in-process NSIS path and accept the wedge
				// risk: a possible hang beats a certain outage.
				log("ERROR", "watchdog arm failed on every mechanism — falling back to legacy quitAndInstall (wedge risk accepted)");
				autoUpdater.quitAndInstall(true, false);
				// electron-updater's install() swallows its own errors and returns
				// false WITHOUT quitting in that case. Nothing would then end the IM
				// drain or clear `installing`: the robot answered 「系统正在安装应用
				// 更新」 forever and the pending marker turned into a phantom failure
				// (subagent review P2-3). Reclaim the app if no quit happened.
				legacyRecoveryTimer = setTimeout(() => {
					if (installing === false) return;
					log("ERROR", "legacy install fallback never quit the app — reclaiming (drain off, installing reset, pending dropped)");
					installing = false;
					endDrain?.();
					abortPendingInstall();
					setState({
						phase: "error",
						currentVersion: app.getVersion(),
						message: "自动安装未能启动（安装器未接手）。请手动运行安装包，或稍后重试。",
					});
				}, LEGACY_HANDOVER_RECOVERY_MS);
				legacyRecoveryTimer.unref?.();
				return;
			}
			// The app NEVER invokes electron-updater's NSIS path: it starts the
			// installer while the app is still tearing down, and that race wedged
			// the uninstall-old step on every attempt on at least one host
			// (7/7) — while the identical manual sequence (app fully dead →
			// installer /S → relaunch, which is exactly what the armed watchdog
			// now performs) succeeded every time. The app just quits; the
			// watchdog does the rest.
			log("INFO", `install handed to watchdog (${armed}): app quitting now; watchdog runs installer /S after exit`);
			app.quit();
		} catch (err) {
			installing = false;
			if (legacyRecoveryTimer) clearTimeout(legacyRecoveryTimer);
			endDrain?.();
			const message = err instanceof Error ? err.message : String(err);
			log("ERROR", `install preparation failed: ${message}`);
			// NOT an install failure (v0.2.172): nothing was installed, so recording
			// it inflated the per-version and machine-wide breakers until
			// auto-install switched itself off. Drop the pending marker ONLY when no
			// watchdog owns the attempt — with an armed watchdog the install still
			// runs after we die, and its failure must be counted at next startup
			// (subagent review P1-3).
			dropPendingMarkerForAbort(handoverArmed);
			setState({ phase: "error", currentVersion: app.getVersion(), message: sanitizeUpdateError(`安装失败：${message}`) });
		}
	})();
}

/** User-initiated check (and the periodic recheck path). Returns current state. */
// The Gitee `latest` release is deleted + recreated on every publish, so for
// ~1-2 minutes per publish the feed 404s. A scheduled check landing in that
// window must not stick as an error until the next 6h tick — retry quickly,
// bounded (2 consecutive transient failures then wait for the schedule), and
// reset on any successful check.
let feedRetryStreak = 0;
let feedRetryTimer: NodeJS.Timeout | undefined;
/** Hard wall-clock ceiling for ONE metadata check. electron-updater's promise
 * can hang with no terminal event (feed/CDN stall, redirect chain dying
 * silently); when that happened the `checking` flag stayed true forever and
 * EVERY later check — the manual button or the 6h schedule — early-returned
 * the frozen 「检查中」 state (field 2026-10-26: a 0.2.153 client sat on the
 * stuck button for days). The deadline converts a silent hang into the
 * ordinary transient-failure path below (error state + bounded retries). A
 * late event from the abandoned check still produces a self-consistent state
 * transition, so no generation tracking is needed. Both timings are env-
 * overridable so the regression test runs in milliseconds. */
const CHECK_TIMEOUT_MS = Number(process.env.VE_UPDATE_CHECK_TIMEOUT_MS) || 90_000;
const CHECK_RETRY_DELAY_MS = Number(process.env.VE_UPDATE_RETRY_DELAY_MS) || 90_000;

export async function checkNow(): Promise<UpdateState> {
	if (!enabled() || updaterStopped) return lastState;
	if (checking) return lastState;
	// electron-updater does not mutually exclude checkForUpdates() and downloadUpdate().
	// Never start a second metadata check while this instance is downloading or while a
	// bounded retry is waiting: both paths touch the same shared pending/ cache.
	if (downloading || downloadInFlight || downloadRetries.hasPendingRetry()) return lastState;
	// This is the start of a fresh check window. Resetting here (not only on
	// update-available/update-not-available) means a feed 404 during publishing cannot
	// leave a poisoned 3-attempt count for the download that follows later.
	downloadRetries.reset();
	// Do NOT sweep electron-updater's shared cache here: profiles Nova/Orion run as
	// separate processes but use one user-level cache, and our check cannot tell our
	// temp file from another profile's in-flight file. electron-updater clears its
	// own pending directory on failed downloads. Keep only install-dir backup cleanup.
	sweepOldInstallBackups();
	let retryNeeded = false;
	checkWindowOpen = true;
	// Per-call liveness: this flag belongs to THIS checkNow invocation alone.
	// The shared checkWindowOpen boolean cannot tell "check A's late event"
	// from "check B's live event" once B has reopened the window; this local
	// flag can, because A's finally clears only A's flag.
	let windowAlive = true;
	try {
		applyFeedAuth(feedAuthToken);
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				if (updaterStopped) return; // will-quit: nobody is listening anymore
				reject(new Error(`检查更新超时（timeout）：更新源 ${Math.round(CHECK_TIMEOUT_MS / 1000)} 秒无响应`));
			}, CHECK_TIMEOUT_MS);
			autoUpdater.checkForUpdates().then(
				() => {
					clearTimeout(timer);
					// Auto-download (unattended mode / admin install request) is
					// driven HERE, from this call's own promise — never from the
					// update-available event, which carries no owner. electron-
					// updater emits update-available before resolving, so the
					// state is already "available" at this point.
					if (windowAlive && lastState.phase === "available" && (unattendedEnabled() || requestedInstall)) {
						void downloadNow().catch(() => {});
					}
					resolve();
				},
				(err: unknown) => { clearTimeout(timer); reject(err instanceof Error ? err : new Error(String(err))); },
			);
		});
		feedRetryStreak = 0;
	} catch (err) {
		const message = sanitizeUpdateError((err as Error).message || String(err));
		setState({ phase: "error", currentVersion: app.getVersion(), message });
		// Transient feed failure (publish-window 404, Gitee/CDN hiccup, or the
		// deadline above)? Retry after a short delay instead of waiting out the
		// 6h schedule.
		if (/404|403|429|5\d\d|timeout|ENOTFOUND|ECONNRESET/i.test(message) && feedRetryStreak < 2) {
			feedRetryStreak += 1;
			retryNeeded = true;
			log("WARN", `update check failed transiently (${message}) — rechecking in ${Math.round(CHECK_RETRY_DELAY_MS / 1000)}s (attempt ${feedRetryStreak}/2)`);
		}
	} finally {
		// The check window this call owned is over — resolved, rejected, or timed
		// out — whether or not electron-updater emitted a terminal event. Without
		// this, one hung check leaves `checking` true forever and the guard at the
		// top serves the frozen 「检查中」 state to every later click. Resetting
		// after the normal path is harmless: the terminal-event handlers already
		// set it false.
		checking = false;
		// Schedule the retry only AFTER the window closed. Scheduling it from the
		// catch (while the old check is still in flight) used to let two retries
		// overlap and defeat the bounded-retry count (observed 4 calls where 3
		// were expected: the second retry fires while the first is still running).
		checkWindowOpen = false;
		windowAlive = false;
		if (retryNeeded && !updaterStopped) {
			if (feedRetryTimer) clearTimeout(feedRetryTimer);
			feedRetryTimer = setTimeout(() => {
				feedRetryTimer = undefined;
				void checkNow().catch(() => {});
			}, CHECK_RETRY_DELAY_MS);
		}
	}
	return lastState;
}

/** User-initiated download of the already-announced update. */
export async function downloadNow(): Promise<UpdateState> {
	if (!enabled()) return lastState;
	if (downloading) return lastState;
	// A bounded retry re-enters here right after an error, and the caller resets
	// the phase to "available" for exactly this reason. Accept that, but never
	// start a download from an unrelated terminal state (idle/none/downloaded).
	if (lastState.phase !== "available") return lastState;
	downloading = true;
	downloadInFlight = true;
	try {
		applyFeedAuth(feedAuthToken);
		await autoUpdater.downloadUpdate();
	} catch {
		// electron-updater emits "error" synchronously BEFORE rejecting this promise
		// (AppUpdater.downloadUpdate's dispatchError runs first), so that listener owns
		// state, the bounded retry ladder, and requestedInstall. Duplicating cleanup here
		// would mark the manual intent dead before a scheduled retry can download.
	}
	return lastState;
}

export type UpdateRequest =
	| { started: true; mode: "checking" | "downloading" | "pending" | "installing"; state: UpdateState }
	| { started: false; reason: string; state: UpdateState };

/**
 * Conversation-triggered update: an admin has already authorized the request,
 * so this routine owns check → download → idle install end to end. It is
 * fire-and-forget by design — the caller replies first, and the updater only
 * restarts after all in-flight turns have drained.
 */
export function requestUpdateAndInstall(): UpdateRequest {
	const capability = updateCapability();
	if (!capability.supported) {
		return { started: false, reason: capability.reason ?? "当前环境不支持自动更新", state: lastState };
	}
	if (!enabled()) {
		return { started: false, reason: "自动更新不可用", state: lastState };
	}

	requestedInstall = true;
	switch (lastState.phase) {
		case "idle":
		case "none":
		case "error":
			void checkNow().catch(() => {});
			return { started: true, mode: "checking", state: lastState };
		case "available":
			void downloadNow().catch(() => {});
			return { started: true, mode: "downloading", state: lastState };
		case "checking":
		case "downloading":
			return { started: true, mode: "pending", state: lastState };
		case "ready":
			scheduleIdleRestart();
			return { started: true, mode: "installing", state: lastState };
	}
}

/** Current state (renderer pulls this on mount). */
export function getUpdateState(): UpdateState {
	return lastState;
}

/** Stop the periodic recheck timer (called from will-quit). */
export function stopUpdater(): void {
	updaterStopped = true;
	downloadRetries.stop();
	if (feedRetryTimer) {
		clearTimeout(feedRetryTimer);
		feedRetryTimer = undefined;
	}
	checkWindowOpen = false;
	if (recheckTimer) {
		clearInterval(recheckTimer);
		recheckTimer = undefined;
	}
	if (idlePollTimer) {
		clearInterval(idlePollTimer);
		idlePollTimer = undefined;
	}
}

/**
 * Initialize the updater after the main window exists. No-op in dev/macOS.
 * The startup check is fire-and-forget — it must never block app startup.
 */
/**
 * Keep each profile's update cache in its own directory.
 *
 * electron-updater names the cache dir from `updaterCacheDirName` in
 * app-update.yml — a STATIC build-time value, identical for every profile on
 * the machine. Two profiles downloading the same version therefore write to
 * the SAME `<localAppData>/pi-virtual-employee-updater/pending/temp-*.exe` and
 * each instance's `emptyDir(pending)` wipes the others' finished downloads —
 * the exact ENOENT family on the 2026-11-12 box (rename temp ENOENT / watchdog
 * copyfile ENOENT / installer spawn ENOENT) that tripped the machine breaker.
 *
 * The 2026-10-28 fix guarded on `setUpdaterCacheDir` — an API electron-updater
 * 6.8.9 does NOT have — so it silently returned for every profile and the
 * shared dir stayed (the box logs never showed a single `updater cache
 * isolated` line). The rebuilt isolation either HAPPENS (an INFO line names
 * the dir) or SAYS SO (a WARN) — never a silent return. Mechanism and
 * fail-soft policy live in updater-cache-isolation.ts (tested); this wrapper
 * only supplies the real electron-updater objects.
 */
/** Active profile name, derived from the userData path main.ts redirects. */
function currentProfileName(): string {
	const userData = app.getPath("userData");
	const marker = join("pi-virtual-employee", "profiles") + sep;
	const at = userData.indexOf(marker);
	return at >= 0 ? userData.slice(at + marker.length) : "default";
}

function isolateUpdaterCache(profileName: string): void {
	const base = join(process.env.LOCALAPPDATA ?? app.getPath("appData"), "pi-virtual-employee-updater");
	let Helper: (new (cacheDir: string) => { cacheDir: string }) | null = null;
	try {
		// electron-updater ships no exports map, so the deep path resolves against
		// the on-disk package in asar (same file layout as the 6.8.9 stack traces).
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		Helper = (require("electron-updater/out/DownloadedUpdateHelper") as { DownloadedUpdateHelper: new (cacheDir: string) => { cacheDir: string } }).DownloadedUpdateHelper;
	} catch (err) {
		// applyUpdaterCacheIsolation will report this as a non-isolated outcome;
		// the WARN below is the only trace — do not let helper loading break the updater.
		log("WARN", `could not load DownloadedUpdateHelper: ${err instanceof Error ? err.message : String(err)}`);
	}
	const outcome = applyUpdaterCacheIsolation(profileName, autoUpdater as never, Helper, base);
	if (outcome.isolated) log("INFO", `updater cache isolated for profile "${profileName}" -> ${outcome.cacheDir} (${outcome.detail})`);
	else if (profileName && profileName !== "default") log("WARN", `updater cache NOT isolated for profile "${profileName}": ${outcome.detail}`);
}

export function setupAutoUpdater(win: BrowserWindow): void {
	window = win;
	// Namespace the update cache per profile BEFORE any download starts.
	isolateUpdaterCache(currentProfileName());
	if (!enabled()) {
		// Non-Windows/dev: renderer still gets a stable "idle" state so the UI
		// shows the current version without offering update buttons.
		setState({ phase: "idle", currentVersion: app.getVersion() });
		return;
	}

	// Startup reconciliation: if the running version is >= any recorded failed
	// target, that install actually succeeded before relaunch — clear the count
	// so future updates to NEW versions aren't blocked by stale breakers.
	reconcilePendingInstall();
	sweepOldInstallBackups();
	const current = app.getVersion();
	for (const [version, record] of Object.entries(loadFailures().versions ?? {})) {
		if (compareVersions(current, version) >= 0) {
			log("INFO", `startup: running ${current} >= previously failed target ${version} — clearing failure record`);
			clearFailure(version);
			// An install DID succeed on this box → the machine-level streak is
			// over; re-enable auto-install.
			clearConsecutiveFailures();
		} else if (record.attempts >= MAX_ATTEMPTS_PER_VERSION) {
			log("WARN", `startup: ${version} remains blocked after ${record.attempts} failed attempts (last: ${record.lastError})`);
		}
	}
	if (machineBreakerOpen()) {
		log("WARN", `startup: machine breaker open (${consecutiveInstallFailures()} consecutive cross-version install failures) — auto-install stays off until a manual repair install succeeds`);
	}

	// Broken-install probe: per-user NSIS must have an HKCU uninstall entry.
	inspectInstallHealth();
	// Sweep a watchdog scheduled task the previous run may have left behind
	// (the script deletes its own task, this covers crash paths).
	cleanupWatchdogTask();

	autoUpdater.autoDownload = false;
	// Never let a normal app quit bypass prepareToInstall/watchdog. All unattended
	// installs run through our guarded quitAndInstall() path.
	autoUpdater.autoInstallOnAppQuit = false;
	// Gitee Releases serve assets via a 302 → foruda.gitee.com CDN that does NOT
	// advertise Accept-Ranges. electron-updater's differential downloader probes
	// ranges on every check, fails ("Server doesn't support Accept-Ranges"),
	// then falls back to a full 97MB re-download. The probe itself is wasted I/O
	// and the noisy fallback occasionally aborts. Disabling webInstaller makes
	// the generic provider always use the simple full-download path, which is
	// what actually worked here anyway.
	autoUpdater.disableWebInstaller = true;
	autoUpdater.logger = fileLogger;
	applyFeedAuth(feedAuthToken);
	try {
		autoUpdater.setFeedURL({ provider: "generic", url: UPDATE_FEED });
	} catch (err) {
		console.error("[updater] setFeedURL failed:", err);
	}
	wireEvents();
	setState({ phase: "idle", currentVersion: app.getVersion() });

	// Startup check (delayed so it never races app/boot) + periodic recheck.
	setTimeout(() => { void checkNow().catch(() => {}); }, FIRST_CHECK_DELAY_MS);
	scheduleRecheck();
}
