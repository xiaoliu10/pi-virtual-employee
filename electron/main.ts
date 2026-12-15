/**
 * Electron main process.
 *
 * Owns the single-employee runtime: opens the SQLite DB (in userData), wires up
 * config/history/engine, starts the local HTTP+SSE transport (the renderer
 * streams chat through it), the IM adapter manager, and autostart. All
 * GUI-facing state (config, tasks, autostart) flows over IPC.
 */
import os from "node:os";
import { app, BrowserWindow, clipboard, dialog, ipcMain, screen, shell } from "electron";
import { mkdir, readFile, writeFile, copyFile, readdir, rm } from "node:fs/promises";
import { appendFileSync, existsSync, mkdirSync, realpathSync, renameSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import util from "node:util";
import { runInstallTeardown } from "./install-cleanup.js";
import { setConfiguredReportHosts } from "../src/im/credential-egress.js";

/** How soon a crash-recovered work window re-opens: one normal turn later, not a retry storm. */
const RECOVERED_WORK_DELAY_MS = 60_000;
/** Rows scanned to find a worker's last assistant turn (the pending A/B/C choice). */
const WORKER_LAST_ASSISTANT_TAIL = 20;
import { formatRecoveredNote, planRecoveredDelivery, resolveTaskSourceTarget } from "../src/engine/durable/recovered-delivery.js";
import { createWorkProgressNotifier, createRunProgressNotifier, resolveWorkProgressTarget } from "../src/scheduler/progress-wiring.js";
import { createProgressNotifier } from "../src/scheduler/progress-notify.js";
import { WorkerTaskStore } from "../src/router/worker-tasks.js";
import { WorkerService, buildSourceContextExcerpt } from "../src/router/worker-service.js";
import { openDatabase, closeDatabase } from "../src/db/sqlite.js";
import { ConfigStore, normalizeModelConfig, type ExternalProviderConfig, type Supplier } from "../src/db/config-store.js";
import { HistoryStore } from "../src/db/history-store.js";
import { ContextStore } from "../src/context/store.js";
import { KnowledgeService } from "../src/knowledge/knowledge-service.js";
import { BrowserService } from "../src/browser/browser-service.js";
import { BrowserRuntime, type RuntimeStatus } from "../src/browser/runtime.js";
import { createInstallRunner, DEFAULT_DOWNLOAD_HOSTS, revisionFromExecutablePath, headlessShellPath } from "../src/browser/installer.js";
import { chromium as playwrightChromium } from "playwright";
import { ComputerService } from "../src/computer/computer-service.js";
import { ScheduledTaskStore, type ScheduledTaskRow } from "../src/db/scheduled-task-store.js";
import { WorkItemStore } from "../src/db/work-item-store.js";
import { WorkService, buildWorkLearning } from "../src/scheduler/work-service.js";
import { isAdmin, isDeclaredAdmin, resolveRole, ROLE_RANK } from "../src/security/permissions.js";
import { SchedulerService, shouldPushScheduledResult, annotateLatePush } from "../src/scheduler/scheduler-service.js";
import { normalizeProgressIntervalMin } from "../src/scheduler/progress-notify.js";
import {
	type AutonomousChainState,
	buildAutonomousTurnPrefix,
	budgetExceeded,
	normalizeBudget,
	parseChainReply,
	parseChainState,
	buildLearnTurnAsk,
	budgetPauseLabel,
	turnProgressLabel,
	nextStallStep,
	STALL_QUIET_RETRIES,
} from "../src/scheduler/autonomous.js";
import { buildSkillReviewPrompt, isNoNewSkillReply } from "../src/engine/skills/skill-review.js";
import { TelemetryStore } from "../src/db/telemetry-store.js";
import { ProposalStore } from "../src/engine/proposals.js";
import { PromptLab } from "../src/db/prompt-lab.js";
import { ImprovementBudgetStore } from "../src/db/improvement-budget.js";
import { ImprovementStore } from "../src/db/improvement-store.js";
import { ImprovementRuntime } from "../src/engine/improvement/runtime.js";
import { ImprovementCoordinator } from "../src/engine/improvement/coordinator.js";
import { VersionBundles } from "../src/engine/improvement/versions.js";
import { PlaybookStore } from "../src/playbook/store.js";
import { PlaybookService } from "../src/playbook/service.js";
import { PILOT_FAMILY } from "../src/playbook/types.js";
import { RECONCILE_TEMPLATE } from "../src/playbook/reconcile-template.js";

import { createDirectoryImprovementHook } from "../src/engine/improvement/directory-adapter.js";
import { createCatalogImprovementHook } from "../src/engine/improvement/catalog-adapter.js";
import { createProcessObservationHook } from "../src/engine/improvement/process-observation-adapter.js";
import { createSpreadsheetImprovementHook } from "../src/engine/improvement/spreadsheet-adapter.js";
import { ImprovementControl } from "../src/engine/improvement/control.js";
import { ImprovementRunTracker } from "../src/engine/improvement/run-tracker.js";
import { ParameterFileManager } from "../src/engine/improvement/parameter-files.js";
import { DocumentService } from "../src/documents/document-service.js";
import { FileSystemService } from "../src/filesystem/filesystem-service.js";
import { ArtifactStore } from "../src/db/artifact-store.js";
import { ReportService } from "../src/reports/report-service.js";
import { DownloadStore } from "../src/downloads/download-store.js";
import { DownloadService } from "../src/downloads/download-service.js";
import { EmployeeEngine, type AuthLoginEventBridge } from "../src/engine/engine.js";
import { disposeShellCommands, stopBackgroundProcesses } from "../src/engine/tools/shell.js";
import { replyHasReportLink } from "../src/engine/tools/reports.js";
import { scheduledTimePrefix } from "../src/engine/tools/time.js";
import { buildSystemPrompt, defaultCoreRules } from "../src/engine/prompt.js";
import { AUTH_IPC } from "../src/shared/auth.js";
import type { AuthLoginState } from "../src/shared/auth.js";
import { startHttpTransport } from "../src/transport/http.js";
import type { Server } from "node:http";
import { setupAutoUpdater, getUpdateState, lastCheckTime, checkNow, downloadNow, quitAndInstall, installNow as installNowUpdate, stopUpdater, setupUnattended, updateCapability, requestUpdateAndInstall, setFeedAuthToken, type UpdateState } from "./updater.js";
import type { UpdateToolStatus } from "../src/engine/tools/update.js";
import { IMAdapterManager, availableChannels } from "../src/im/manager.js";
import { setDiagFile } from "../src/im/diag.js";
import { DeliveryLedger, scheduledOccurrenceId } from "../src/im/delivery-ledger.js";
import type { InboundActor } from "../src/im/types.js";
import {
	buildEmployeePackage,
	importEmployeePackage,
	applyPendingImport,
	pendingImportPath,
	type ExportOptions,
} from "../src/io/employee-package.js";
import AdmZip from "adm-zip";
import { parseSkillFile, SKILL_NAME_PATTERN } from "../src/engine/skills/skill-parser.js";

// __dirname is provided at runtime by the esbuild ESM shim banner (scripts/).
const isDev = !!process.env.VITE_DEV_SERVER_URL;

/**
 * Multi-instance support: each named profile gets its own userData directory
 * (DB + config + skills + history all isolate automatically). The default
 * profile keeps the original userData path for backward compatibility. Resolve
 * and redirect BEFORE app.whenReady — everything reading userData depends on it.
 */
const PROFILE_NAME_RE = /^[A-Za-z0-9_-]+$/;
import { acquireProfileLock as takeProfileLock, releaseProfileLock, type ProcessIdentity } from "./profile-lock.js";
import { profileUserDataDir, resolveDataRoot, workspaceRoot } from "./data-root.js";

/** Project the Electron updater state to the platform-agnostic tool status. */
function toUpdateToolStatus(state: UpdateState): UpdateToolStatus {
	return {
		currentVersion: state.currentVersion,
		phase: state.phase,
		targetVersion: "version" in state ? state.version : undefined,
		percent: state.phase === "downloading" ? state.percent : undefined,
		error: state.phase === "error" ? state.message : undefined,
		lastCheckAt: lastCheckTime(),
	};
}

function resolveProfile(argv: string[], env: NodeJS.ProcessEnv): string {
	const fromArg = (() => {
		const i = argv.indexOf("--profile");
		return i >= 0 ? argv[i + 1] : undefined;
	})();
	const name = (fromArg ?? env.PI_PROFILE ?? "default").trim();
	if (name !== "default" && !PROFILE_NAME_RE.test(name)) {
		console.error(`[main] invalid profile name "${name}" (allowed: A-Z a-z 0-9 _ -)`);
		app.quit();
		return "default";
	}
	return name;
}

/** Identity of the lock WE own; will-quit removes only our own file (field
 * 2026-11-02: an unconditional unlink let a dying instance delete its
 * successor's lock). Identity (`pid|startTime|token`) also defeats PID reuse. */
let profileLock: ProcessIdentity | null = null;

const activeProfile = resolveProfile(process.argv, process.env);
// Data root: env PI_DATA_ROOT > pinned marker > legacy-data protection >
// fresh-install E:->D:->C: probe. A pinned root that is unavailable is a hard
// error (never silently re-target — that looks exactly like data loss).
let dataRoot: string;
try {
	dataRoot = resolveDataRoot({ appData: app.getPath("appData"), env: process.env });
} catch (err) {
	// ANY failure in data-root resolution means we cannot safely locate the
	// profile data — a plain marker-write/fs error is just as fatal as a
	// DataRootUnavailableError (review 95d63207 N2: the instanceof guard used
	// to let non-unavailable errors escape with a console-only module crash).
	// showErrorBox is documented safe before ready; show synchronously, quit so
	// the process never opens a DB on an undefined/empty fallback root.
	const message = err instanceof Error ? err.message : String(err);
	console.error(`[main] data-root resolution failed: ${message}`);
	try {
		dialog.showErrorBox("数据目录初始化失败", message);
	} catch {
		/* headless / no display: the console error above is the last resort */
	}
	app.quit();
	throw err;
}
app.setPath("userData", profileUserDataDir(dataRoot, activeProfile));
// app.setPath doesn't create the dir; ensure it exists before writing the lock.
mkdirSync(app.getPath("userData"), { recursive: true });
// App logs live with the profile data (not the packaged app-name dir Electron
// would pick) — one known place for field diagnostics like im.log.
app.setPath("logs", path.join(app.getPath("userData"), "logs"));
profileLock = takeProfileLock(
	app.getPath("userData"),
	() => {
		// Another live instance owns this profile. app.quit() is asynchronous, so
		// the rest of module init would otherwise keep running and open the SAME
		// SQLite database — exactly the double-writer failure this lock prevents.
		// Exit immediately; we never acquired any resource that needs cleanup.
		app.exit(0);
	},
	{ log: (level, msg) => console[level === "INFO" ? "log" : level === "WARN" ? "warn" : "error"](msg) },
);
app.on("will-quit", () => {
	if (profileLock) releaseProfileLock(app.getPath("userData"), profileLock);
});

let mainWindow: BrowserWindow | null = null;
/** Invoked when the main window closes — used to abort a pending account login
 * (the renderer can no longer answer its prompts). Assigned in main(). */
let onMainWindowClosed: () => void = () => {};

function createWindow(): void {
	// Clamp the window to the ACTUAL work area (field 2026-11-07, the box):
	// 1024×768 display vs a 1360×860 default + 1060×680 minimum produced a
	// window with no OS handle at all — process alive, renderer running, and
	// nothing on screen for days. A window bigger than the screen must shrink
	// (and the minimums must shrink with it), never open off-screen.
	const work = screen.getPrimaryDisplay().workAreaSize;
	const width = Math.min(1360, work.width);
	const height = Math.min(860, work.height);
	// Keep a comfortable floor, but never one the display cannot satisfy.
	const minWidth = Math.min(1060, width);
	const minHeight = Math.min(680, height);
	console.log(`[main] createWindow: display=${work.width}x${work.height} window=${width}x${height}`);
	mainWindow = new BrowserWindow({
		width,
		height,
		minWidth,
		minHeight,
		titleBarStyle: "hiddenInset",
		backgroundColor: "#ffffff",
		// Window/taskbar icon in DEV (Linux/Win). Packaged apps take their
		// dock/exe icon from the bundle (mac) / NSIS config (win), so we don't
		// set it there.
		...(app.isPackaged ? {} : { icon: path.join(__dirname, "../../build/icon.png") }),
		webPreferences: {
			preload: path.join(__dirname, "preload.cjs"),
			contextIsolation: true,
			nodeIntegration: false,
		},
	});

	if (isDev) {
		mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL!);
	} else {
		mainWindow.loadFile(path.join(__dirname, "../renderer/dist/index.html"));
	}

	// No renderer-initiated child windows (review H5): every window.open is
	// denied in-app; https URLs are handed to the SYSTEM browser instead, so an
	// OAuth page can never render inside a window we do not control.
	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		try {
			if (new URL(url).protocol === "https:") void shell.openExternal(url);
		} catch {
			/* unparsable → just deny */
		}
		return { action: "deny" };
	});

	if (activeProfile !== "default") mainWindow.setTitle(`虚拟员工 — ${activeProfile}`);

	// Belt and braces for constrained displays: a window that for any reason
	// opened off-screen (multi-monitor removal, WM quirk, DPI change) must be
	// pulled back into view instead of leaving a live process the user cannot
	// reach. ready-to-show also guarantees the first paint happened.
	mainWindow.once("ready-to-show", () => {
		if (!mainWindow) return;
		console.log("[main] ready-to-show fired");
		const bounds = mainWindow.getBounds();
		const area = screen.getPrimaryDisplay().workArea;
		const offScreen =
			bounds.x + bounds.width < area.x + 40 ||
			bounds.y + bounds.height < area.y + 40 ||
			bounds.x > area.x + area.width - 40 ||
			bounds.y > area.y + area.height - 40;
		if (offScreen) {
			console.warn(`[main] window off-screen (${JSON.stringify(bounds)} vs ${JSON.stringify(area)}) — re-centering`);
			mainWindow.setBounds({
				x: area.x + Math.max(0, Math.floor((area.width - Math.min(bounds.width, area.width)) / 2)),
				y: area.y + Math.max(0, Math.floor((area.height - Math.min(bounds.height, area.height)) / 2)),
				width: Math.min(bounds.width, area.width),
				height: Math.min(bounds.height, area.height),
			});
		}
		mainWindow.show();
		mainWindow.focus();
	});

	mainWindow.on("closed", () => {
		mainWindow = null;
		onMainWindowClosed();
	});

	// Forward renderer console (incl. React errors) to the main-process log.
	mainWindow.webContents.on("console-message", (_e, level: number, message: string) => {
		if (level >= 2) console.log(`[renderer:${level}] ${message}`);
	});
	mainWindow.webContents.on("render-process-gone", (_e, details) => {
		console.error("[renderer] process gone:", details.reason);
	});
}

function applyAutostart(enabled: boolean): void {
	try {
		app.setLoginItemSettings({ openAtLogin: enabled });
	} catch (err) {
		// Unsigned dev builds can't register login items on macOS; non-fatal.
		console.warn("[main] could not set login item:", (err as Error).message);
	}
}

/** Recursively copy a directory tree (used to import skill directories). */
async function copyTree(src: string, dest: string): Promise<void> {
	await mkdir(dest, { recursive: true });
	const entries = await readdir(src, { withFileTypes: true });
	for (const entry of entries) {
		const from = path.join(src, entry.name);
		const to = path.join(dest, entry.name);
		if (entry.isDirectory()) await copyTree(from, to);
		else await copyFile(from, to);
	}
}

/**
 * Import a skill from a .zip whose root IS the skill directory: top-level
 * SKILL.md plus any number of bundled scripts/templates/subdirectories.
 *
 * Safety (zip-slip): every entry's relative path is normalized and rejected if
 * it escapes the skill dir (`..`, absolute, drive letters). `entryName` is never
 * joined raw — we split on `/` and let `path.join` re-normalize, then assert
 * the resolved dest stays under the skill dir.
 *
 * Top-level wrapper directory: zips often wrap content in `<name>/SKILL.md`.
 * If all entries share a single top-level segment we strip it so the skill
 * lands at `userSkillsDir/<skillName>/SKILL.md` (the form the loader expects).
 * Returns `{ok:false}` for any malformed structure so the caller reports it.
 */
async function importSkillZip(
	zipPath: string,
	userSkillsDir: string,
	confirmOverwrite?: (name: string) => Promise<"overwrite" | "skip" | "cancel">,
): Promise<
	| { ok: true; name: string; skipped?: boolean; canceled?: boolean }
	| { ok: false; error: string }
> {
	let zip: AdmZip;
	try {
		zip = new AdmZip(zipPath);
	} catch (err) {
		return { ok: false, error: `无法读取 zip：${(err as Error).message}` };
	}
	const entries = zip.getEntries().filter((e) => !e.isDirectory && !e.entryName.endsWith("/"));
	if (entries.length === 0) return { ok: false, error: "zip 内无可读文件" };

	// Normalize entry names to forward-slash relative paths; reject anything
	// that looks like an absolute or escaping path outright.
	const rels: string[] = [];
	for (const e of entries) {
		let rel = e.entryName.replace(/\\/g, "/").replace(/^\.\//, "");
		// Drop any leading "/" — an entryName that starts with "/" is absolute in zip terms.
		rel = rel.replace(/^\/+/, "");
		if (!rel || rel.includes("..") || /^[a-zA-Z]:/.test(rel)) {
			return { ok: false, error: `zip 内含非法路径，已拒绝：${e.entryName}` };
		}
		rels.push(rel);
	}

	// Detect & strip a shared top-level wrapper directory (e.g. my-skill/SKILL.md).
	const prefix = sharedTopLevelSegment(rels);
	const stripped = prefix ? rels.map((r) => r.slice(prefix.length)) : rels;

	// There must be a top-level SKILL.md for this to be a valid skill package.
	const hasSkillMd = stripped.some((r) => r === "SKILL.md");
	if (!hasSkillMd) {
		return { ok: false, error: "zip 顶层缺少 SKILL.md（若外层有包裹目录，应直接以 SKILL.md 为顶层）" };
	}

	// Skill name: prefer the SKILL.md frontmatter `name`; fall back to the zip
	// file name (minus extension). Both must satisfy the loader's name rule so
	// the imported directory is one the loader will actually load.
	const skillMdEntry = entries.find((e) =>
		e.entryName.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").slice(prefix?.length ?? 0) === "SKILL.md",
	)!;
	let name = "";
	try {
		const raw = skillMdEntry.getData().toString("utf8");
		const parsed = parseSkillFile("SKILL.md", raw);
		name = parsed.skill?.name ?? "";
	} catch {
		/* fall back to filename */
	}
	if (!name) {
		name = path.basename(zipPath, ".zip");
	}
	if (!SKILL_NAME_PATTERN.test(name)) {
		return { ok: false, error: `技能名「${name}」不合法：仅允许中文、小写字母、数字、连字符` };
	}

	const dest = path.join(userSkillsDir, name);
	// Same-name import: ask before replacing an existing skill so the user never
	// loses local edits silently. Clean the target first when overwriting so
	// stale files from a prior version don't linger.
	if (confirmOverwrite && existsSync(dest)) {
		const choice = await confirmOverwrite(name);
		if (choice === "cancel") return { ok: true, name, skipped: false, canceled: true };
		if (choice === "skip") return { ok: true, name, skipped: true };
	}
	await rm(dest, { recursive: true, force: true }).catch(() => {});
	await mkdir(dest, { recursive: true });

	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		const rel = stripped[i];
		// Final safety net: the resolved destination must stay under the skill dir.
		const target = path.resolve(dest, ...rel.split("/"));
		const base = path.resolve(dest);
		if (target !== base && !target.startsWith(base + path.sep)) {
			return { ok: false, error: `解压路径越界，已拒绝：${entry.entryName}` };
		}
		await mkdir(path.dirname(target), { recursive: true });
		await writeFile(target, entry.getData());
	}
	return { ok: true, name, skipped: false };
}

/** If every relative path shares the same first segment followed by `/`, return
 * that segment (with trailing `/`) so callers can strip the wrapper dir. */
function sharedTopLevelSegment(rels: string[]): string | null {
	const tops = rels.map((r) => (r.includes("/") ? r.slice(0, r.indexOf("/") + 1) : null));
	if (tops.length === 0) return null;
	const first = tops[0];
	if (!first) return null; // a path with no `/` means files live at zip root → no wrapper
	if (!tops.every((t) => t === first)) return null;
	return first;
}

/** Directory for a named (non-default) profile. */
function profileDir(name: string): string {
	return profileUserDataDir(dataRoot, name);
}

/**
 * Tee main-process console output to a log file. Packaged builds have no
 * visible console, so engine/im errors printed with console.* were invisible
 * to anyone debugging a headless box — an entire outage class ("this one group
 * went silent") stayed undiagnosable from the machine itself. ~5MB rotation
 * (main.log → main.log.old); original console behavior is preserved.
 */
function teeConsoleToDisk(file: string): void {
	try { mkdirSync(path.dirname(file), { recursive: true }); } catch { /* exists */ }
	const append = (line: string): void => {
		try {
			if (existsSync(file) && statSync(file).size > 5 * 1024 * 1024) {
				try { unlinkSync(`${file}.old`); } catch { /* no old yet */ }
				renameSync(file, `${file}.old`);
			}
		} catch { /* best effort */
		}
		try { appendFileSync(file, line); } catch { /* read-only volume etc. */
		}
	};
	const fmt = (parts: unknown[]): string => util.format(...parts);
	const orig = { log: console.log.bind(console), warn: console.warn.bind(console), error: console.error.bind(console) };
	const stamped = (parts: unknown[]): string => `[${new Date().toISOString()}] ${fmt(parts)}\n`;
	console.log = (...parts: unknown[]) => { orig.log(...parts); append(stamped(parts)); };
	console.warn = (...parts: unknown[]) => { orig.warn(...parts); append(stamped(parts)); };
	console.error = (...parts: unknown[]) => { orig.error(...parts); append(stamped(parts)); };
}

/** Relaunch the app into a different profile (used by "import as new employee"). */
function relaunchInto(profile: string): void {
	const args: string[] = [];
	const raw = process.argv.slice(1);
	for (let i = 0; i < raw.length; i++) {
		if (raw[i] === "--profile") {
			i++; // skip the value too
			continue;
		}
		if (raw[i]?.startsWith("--profile=")) continue;
		args.push(raw[i]);
	}
	args.push("--profile", profile);
	app.relaunch({ args });
	app.exit(0);
}

async function main(): Promise<void> {
	const userData = app.getPath("userData");
	// Files received over IM live inside the profile (not OS Temp) and are
	// allowlisted automatically — the employee must read what was just sent to
	// it without a settings round-trip (field 2026-09-18).
	const inboundDir = path.join(userData, "inbound");
	void mkdir(inboundDir, { recursive: true }).catch(() => {});
	// From here on, everything printed with console.* also lands in
	// logs/main.log — the headless box's only window into main-process errors.
	teeConsoleToDisk(path.join(userData, "logs", "main.log"));
	// Cross-platform packages ship target-native binaries as extraResources. In
	// dev, omit these overrides and let each npm package resolve its local build.
	const nativeDir = app.isPackaged ? path.join(process.resourcesPath, "native") : null;
	const sqliteBinding = nativeDir ? path.join(nativeDir, "better_sqlite3.node") : undefined;
	const vecExtension = nativeDir
		? path.join(nativeDir, process.platform === "win32" ? "vec0.dll" : process.platform === "darwin" ? "vec0.dylib" : "vec0.so")
		: undefined;
	const db = openDatabase(path.join(userData, "pi-employee.sqlite"), sqliteBinding);
	const config = new ConfigStore(db);
	const improvementControl = new ImprovementControl({ storage: new ImprovementBudgetStore(db) });
	const improvementRuns = new ImprovementRunTracker();
	const scriptParameterFiles = new ParameterFileManager(userData);
	improvementRuns.subscribe(scriptParameterFiles);
	const improvementStore = new ImprovementStore(db);
	const improvementVersions = new VersionBundles({ db, rootDir: path.join(realpathSync(userData), "improvement-versions") });
	// Confirmed-playbook pilot (docs/design/confirmed-playbook-reinforcement.md):
	// acceptance audit + verified-flow reuse, on the SAME version ledger as RSI but
	// its own family/scope. Phase 1 executes only the human-reviewed controlled
	// template (contract-hash checked); model-generated scripts are out of scope.
	const playbookStore = new PlaybookStore(db);
	const playbookService = new PlaybookService({
		store: playbookStore,
		versions: improvementVersions,
		isEnabled: () => { try { return config.all().general.playbook?.enabled === true; } catch { return false; } },
		inboundDir: path.join(userData, "inbound"),
		rankFor: (senderId) => ROLE_RANK[resolveRole(config, senderId)],
		now: () => Date.now(),
		// Phase-1 execution: dynamic-import the STAGED controlled-template entry
		// and call its exported run(params). Content is attributed by contract
		// hash (human-reviewed template ships with the app; model-generated
		// scripts are out of scope until the slice-2 sandbox lands).
		runVersion: async ({ version, entryPath, params }) => {
			if (version.contractHash !== RECONCILE_TEMPLATE.contractHash) {
				return { ok: false, error: "候选契约与已审模板不一致，拒绝执行" };
			}
			try {
				const mod = await import(pathToFileURL(entryPath).href) as { run?: (p: unknown) => { output?: { summary?: string }; verdict?: { ok?: boolean; reasons?: string[] } } };
				if (typeof mod.run !== "function") return { ok: false, error: "入口缺少 run()" };
				const r = mod.run(params);
				return { ok: true, output: r.output ? { summary: r.output.summary } : undefined, verdict: r.verdict ? { ok: r.verdict.ok === true, reasons: r.verdict.reasons ?? [] } : undefined };
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
		},
	});
	const improvementCoordinator = new ImprovementCoordinator({ db, store: improvementStore, versions: improvementVersions, control: improvementControl, enabled: () => config.all().rsi.enabled });
	const catalogPresentation = createCatalogImprovementHook({ coordinator: improvementCoordinator, enabled: () => config.all().rsi.enabled });
	const processObservation = createProcessObservationHook({ coordinator: improvementCoordinator, enabled: () => config.all().rsi.enabled });
	const spreadsheetSummary = createSpreadsheetImprovementHook({ coordinator: improvementCoordinator, enabled: () => config.all().rsi.enabled });
	const improvementRuntime = new ImprovementRuntime({ config, store: improvementStore, control: improvementControl, runs: improvementRuns, coordinator: improvementCoordinator });
	ipcMain.handle("improvement:status", () => improvementRuntime.status());
	ipcMain.handle("improvement:rollback", (_event, issueId: string) => improvementRuntime.rollback(issueId));
	const history = new HistoryStore(db);
	// CCL ledger (P1 WorkSession wiring): the engine commits work:<id> turns and
	// assembles their context from it; the work service reads the recovery brief.
	const contextStore = new ContextStore(db);
	const knowledge = new KnowledgeService(db, config, vecExtension);
	// Self-healing browser binary: the bundled Playwright looks for a specific
	// chromium-<rev> that is NOT shipped in the package. After an app upgrade the
	// wanted rev changes (field 2026-11-02: 1217 → 1234); this detects that and
	// installs it automatically using the app's own Electron binary as Node.
	const playwrightCli = path.join(
		path.dirname(require.resolve("playwright/package.json")),
		"cli.js",
	);
	const browserExecutablePath = (): string => {
		try {
			return playwrightChromium.executablePath();
		} catch {
			return "";
		}
	};
	const browserRuntime = new BrowserRuntime({
		executablePath: browserExecutablePath,
		exists: (file) => existsSync(file),
		// Headless (the default) launches the separate headless-shell binary;
		// windowed mode uses full Chromium. Require exactly what will launch so
		// a partial install / AV-quarantined binary is detected and repaired.
		requiredPaths: () => {
			const full = browserExecutablePath();
			if (!full) return [];
			return config.all().browser.headless ? [full, headlessShellPath(full)].filter(Boolean) : [full];
		},
		revision: () => revisionFromExecutablePath(browserExecutablePath()),
		runner: createInstallRunner({ electronExe: app.getPath("exe"), playwrightCli }),
		// Read on every ensure so a settings-page change to the download source
		// applies immediately. A configured host is tried first, then the official
		// CDN, then the built-in mirror.
		hosts: () => {
			const custom = config.all().browser.downloadHost.trim();
			return custom
				? [custom, ...DEFAULT_DOWNLOAD_HOSTS]
				: DEFAULT_DOWNLOAD_HOSTS;
		},
	});
	const publishBrowserRuntime = (status: RuntimeStatus): void => {
		const wc = mainWindow?.webContents;
		if (wc && !wc.isDestroyed()) wc.send("browser:runtimeStatusChanged", status);
	};
	browserRuntime.onChange(publishBrowserRuntime);
	const browser = new BrowserService(config, userData, browserRuntime);
	// Pre-fetch the runtime in the background when browser tools are enabled, so
	// the first task does not pay the download. Never blocks startup.
	if (config.all().browser.enabled) {
		void browserRuntime.ensure().catch(() => { /* status carries the error */ });
	}
	const computer = new ComputerService(config, userData);
	const scheduledTaskStore = new ScheduledTaskStore(db);
	const scheduler = new SchedulerService(scheduledTaskStore);

	// Document resources: uploaded files live under the configured documents dir
	// (default userData/documents). Create the default so the catalog has a home.
	const defaultDocumentsDir = path.join(userData, "documents");
	const documents = new DocumentService(db, config, defaultDocumentsDir);
	await mkdir(documents.dir(), { recursive: true }).catch(() => {});

	// Scoped local filesystem access for the employee (read-only listing + the
	// two-step authorized delete tool). No directory is pre-created here — the
	// service just resolves the configured whitelist at call time.
	const filesystem = new FileSystemService(config);
	filesystem.setImprovementCoordinator(createDirectoryImprovementHook({ coordinator: improvementCoordinator, enabled: () => config.all().rsi.enabled }));
	filesystem.addAllowedDir(inboundDir);
	// The per-profile script workspace is writable by default (write_text_file):
	// authoring a script must not require the user to first edit a whitelist.
	//
	// It lives OUTSIDE the profile dir on purpose. Inside, `scripts/` would sit
	// next to pi-employee.sqlite / config.json / skills / logs — and a single
	// junction (`mklink /J scripts\x ..`) would let write_text_file overwrite the
	// RBAC database and promote itself (independent review, reproduced).
	//
	// NOTE the default profile: main.ts only redirects userData for NAMED
	// profiles, so the default profile's userData IS <appData>/pi-virtual-employee
	// — the same root the workspace would live under. Putting the workspace there
	// made the sensitive-dir deny-list refuse every write (review round 2, P0-2).
	// It therefore lives in a SEPARATE root that never overlaps any profile.
	const scriptWorkspace = path.join(workspaceRoot(dataRoot), activeProfile, "scripts");
	// Create it up front: the guard resolves symlinks through the deepest EXISTING
	// ancestor, so a not-yet-created workspace would fail the first write — the
	// exact "can never author its first script" failure this feature exists to
	// remove (review round 2, P0-3). inboundDir is pre-created for the same reason.
	mkdirSync(scriptWorkspace, { recursive: true });
	filesystem.addAllowedDir(scriptWorkspace);
	// Defence in depth: refuse writes into the app's own data so a stray junction
	// can never reach the database, config, skills or logs. Only CRITICAL paths
	// are denied — denying the whole userData root would also deny anything the
	// user adds under it (and, for the default profile, the workspace itself).
	const appRoot = app.getPath("userData");
	filesystem.addSensitiveDir(path.join(appRoot, "logs"));
	filesystem.addSensitiveDir(path.join(appRoot, "skills"));
	filesystem.addSensitiveDir(path.join(appRoot, "proposals"));
	filesystem.addSensitiveDir(path.join(appRoot, "documents"));
	for (const dbFile of ["pi-employee.sqlite", "durable-default.sqlite"]) {
		filesystem.addSensitiveFile(path.join(appRoot, dbFile));
	}
	filesystem.addSensitiveFile(path.join(appRoot, "config.json"));

	// Browser downloads: capture into a managed workspace so the employee can
	// list/read/analyze downloaded files (Excel exports, etc.) without touching
	// the user's real Downloads folder. Funnel every Playwright download event.
	const downloadStore = new DownloadStore(db);
	const downloadService = new DownloadService(config, userData, downloadStore);
	await downloadService.dir();
	browser.setDownloadHandler((dl, page) => {
		void downloadService.handleDownload(dl, page);
	});
	// OS clipboard access for browser_paste_text: RDP/SSH canvas sessions only
	// accept CJK through a paste (keydown → remote scan code loses it), and the
	// client syncs the OS clipboard, not the page one.
	browser.setClipboardWriter((text) => clipboard.writeText(text));

	// Built-in skills ship under dist-electron/resources/skills (copied by the
	// build script). User-imported skills live under userData/skills.
	const builtinSkillsDir = path.join(__dirname, "resources", "skills");
	const userSkillsDir = path.join(userData, "skills");
	// Self-improvement proposals live next to the profile, as plain markdown the
	// operator (or a developer) can read, diff and delete.
	const proposalsDir = path.join(userData, "proposals");
	await mkdir(userSkillsDir, { recursive: true }).catch(() => {});

	// Clone path: if this profile was launched to absorb a pending employee
	// package, restore it now (before the engine reads config / skills load).
	await applyPendingImport({ db, config, knowledge, skillsDir: userSkillsDir });

	const initialCfg = config.all();
	improvementControl.setEnabled(initialCfg.rsi.enabled);

	// Kernel migration gray switch (docs/design/ve-pi-session-migration.md §12):
	// "pi-session" needs the pi runtime installed+verified before the engine
	// exists — a failed bootstrap keeps the app on the legacy kernel (loud log,
	// settings surface the state) instead of bricking the profile.
	let kernel: "legacy" | "pi-session" | "durable" = initialCfg.general.engineKernel ?? "legacy";
	// "durable" (crash recovery, docs/design/crash-recovery.md) needs NO runtime
	// bootstrap: pi-durable is an ordinary dependency. It is OPT-IN since the
	// 2026-11-09 single-kernel ruling (docs/design/router-worker-core.md §0/§1) —
	// legacy (agent-core) is the default again. It rolls back to legacy if its host
	// cannot open (e.g. the storage file is owned by another instance) — a failed
	// recovery path must never brick the profile.
	if (kernel === "pi-session") {
		const { ensurePiRuntime } = await import("../src/runtime/bootstrap.js");
		const result = await ensurePiRuntime({
			lockDir: path.join(process.resourcesPath ?? "", "pi-runtime-lock"),
			targetDir: path.join(userData, "pi-runtime"),
			registries: [initialCfg.general.piRegistryUrl || "https://registry.npmmirror.com", "https://registry.gitee-mirror.com", "https://registry.npmjs.org"].filter(Boolean),
			log: (line) => console.log(line),
		}).catch((err) => ({ status: "failed" as const, attempted: [], errors: [String(err)] }));
		// appendAppLog is declared later in main — tee through the same file the
		// console tees to (teeConsoleToDisk ran above, so console IS the log).
		const runtimeLog = (line: string) => console.log(line);
		if (result.status === "ready") {
			const { initPiRuntime } = await import("../src/engine/imports.js");
			try {
				await initPiRuntime(result.dir);
				runtimeLog(`[runtime] pi runtime ready (pi ${result.version}, source ${result.source}${result.fresh ? ", freshly installed" : ""})`);
			} catch (err) {
				runtimeLog(`[runtime] pi runtime import failed — legacy kernel: ${err instanceof Error ? err.message : err}`);
				kernel = "legacy";
			}
		} else {
			runtimeLog(`[runtime] pi runtime bootstrap failed — legacy kernel; attempted: ${result.attempted.join(", ") || "(none)"}; errors: ${result.errors.join(" | ")}`);
			kernel = "legacy";
		}
	}

	const reportService = new ReportService(new ArtifactStore(db), config);
	// Explicit annotation: options callbacks below reference `engine` (lazy —
	// arrow bodies run post-construction), and without the annotation TS infers
	// a self-referential any.
	const engine: EmployeeEngine = new EmployeeEngine(config, history, knowledge, browser, scheduler, documents, filesystem, reportService, downloadService, {
		builtinSkillsDir,
		userSkillsDir,
		shellAuditLogPath: path.join(userData, "logs", "shell-audit.log"),
		proposalsDir,
		// Every run keeps its own parameter file through actual process completion.
		userDataDir: userData,
		runObserver: improvementRuns,
		parameterFiles: scriptParameterFiles,
		catalogPresentation,
		processObservation,
		spreadsheetSummary,
		improvementStatus: () => improvementRuntime.status(),
		improvementRollback: id => improvementRuntime.rollback(id),
	}, {
		timeoutMs: (initialCfg.general.requestTimeoutMin || 0) * 60_000,
		kernel,
		// P1 WorkSession (router-worker-core.md §11): work:<id> sessions drive the
		// bare Agent with CCL-ledger context; IM/console keep the durable/legacy
		// paths until PR-4.
		contextStore,
		// Context-management P1: the engine inlines recent worker task summaries
		// into the conversation-context prefix. The store is created later (in
		// the workerService block) — resolve through the holder lazily.
		workerTaskSource: {
			listRecentForConversation: (cid, limit) => workerTaskStoreHolder.store?.listRecentForConversation(cid, limit) ?? [],
		},
		// Context-management P2: the second hop behind the prefix's worker:<id>.
		workerTaskDetail: (id) => workerTaskStoreHolder.store?.get(id),
		// Scratch sessions act for their origin chat (field 2026-11-07): inside a
		// worker, `manage_work_items list` said「当前来源会话还没有自主任务」while
		// the source chat owned one — tools resolved the worker's own id.
		resolveOriginConversation: (cid) => workerTaskStoreHolder.store?.sourceForConversation(cid),
	});
	/** Late-bound worker_tasks store (created with the workerService below). */
	const workerTaskStoreHolder: { store?: WorkerTaskStore } = {};
	// stdio MCP transports own child processes — disconnect them on quit
	// (best-effort: will-quit cannot await, fire and forget).
	// Electron's will-quit cannot await, and the process dies with the event loop:
	// a fire-and-forget dispose() can lose the race and leave stdio children alive
	// (review P1). Delay the quit once, with a hard bound, so the cleanup finishes.
	let mcpQuitGuard = false;
	app.on("will-quit", (event) => {
		if (mcpQuitGuard) return;
		event.preventDefault();
		mcpQuitGuard = true;
		const bounded = Promise.race([
			engine.disposeMcp().catch(() => {}),
			new Promise((resolve) => setTimeout(resolve, 3000)),
		]);
		void bounded.finally(() => app.quit());
	});
	engine.setComputerService(computer);
	// Model/foreground work has priority; resident background processes do not starve optimization.
	improvementControl.setForegroundProbe(() => !engine.isIdle() || improvementRuns.snapshot().some(run => !run.background));
	const improvementTick = setInterval(() => {
		improvementControl.tick();
	}, 1000);
	improvementTick.unref();
	// Run telemetry: the employee's own record of how its turns went (my_stats tool;
	// later, the input to a self-improvement proposal loop). Pruned at startup,
	// alongside the other housekeeping sweeps.
	const telemetry = new TelemetryStore(db);
	engine.setTelemetryStore(telemetry);
	const unsubscribeImprovementTelemetry = telemetry.subscribe(event => improvementRuntime.observeTelemetry(event));
	engine.setProposalStore(new ProposalStore(proposalsDir));

	// Work items (autonomous work phase 2): mined from daily conversations,
	// confirmed by an admin, worked across self-scheduled windows.
	const workItemStore = new WorkItemStore(db);
	engine.workItems = workItemStore;
	// Prompt lab: evaluation cases + variants + history for prompt.rules. The
	// red-line cases are seeded once so a fresh box can evaluate a candidate
	// without having to invent an evaluation set first. Evaluation runs go through
	// the engine's isolated, non-persisted, telemetry-excluded path.
	const promptLab = new PromptLab(db);
	const seededCases = promptLab.seedCases();
	if (seededCases > 0) console.log(`[main] prompt-lab: seeded ${seededCases} evaluation cases`);
	engine.setPromptLab(promptLab);
	try {
		const pruned = telemetry.prune();
		if (pruned > 0) console.log(`[main] telemetry pruned: ${pruned} turn rows past retention`);
	} catch (err) {
		console.warn("[main] telemetry prune failed:", (err as Error).message);
	}
	// The packaged playwright package sits under app.asar/node_modules; its CLI
	// can install the Chromium kernel into the user's ms-playwright cache.
	engine.setPlaywrightCliPath(path.join(__dirname, "../node_modules/playwright/cli.js"));
	engine.setUpdateOperations({
		isSupported: updateCapability,
		getStatus: () => toUpdateToolStatus(getUpdateState()),
		checkNow: async () => toUpdateToolStatus(await checkNow()),
		requestUpdateAndInstall: () => {
			const result = requestUpdateAndInstall();
			return { ...result, status: toUpdateToolStatus(result.state) };
		},
		installNow: () => {
			const result = installNowUpdate(() => engine.abortAllTurns("install_now"));
			return result.ok
				? { started: true as const, mode: "installing" as const, status: toUpdateToolStatus(getUpdateState()) }
				: { started: false as const, reason: result.error ?? "未知原因", status: toUpdateToolStatus(getUpdateState()) };
		},
	});
	knowledge.setLlm((system, user) => engine.complete(system, user));
	// Self-heal: pick up chunks a previous run left pending/failed (crash, upgrade,
	// or a transient embedding failure). Best-effort — never block startup on it.
	void knowledge
		.indexOutstanding()
		.then((report) => {
			if (report.total > 0) console.log(`[main] startup reindex: ${report.indexed}/${report.total} embedded`);
		})
		.catch((err) => console.warn("[main] startup reindex failed:", (err as Error).message));
	// Scheduled-task runner: each fire runs the employee on the task prompt in a
	// dedicated conversation (results show in the sidebar), then refreshes the UI.
	// If the task was created in an IM conversation, the result is proactively
	// pushed back to that group/1:1 through the active IM adapter.
	// Delivery ledger (docs/design/delivery-reliability.md S1): one row per push
	// occurrence, so the same scheduled fire / inbound message cannot be delivered
	// twice — including across a restart. Rows outlive the sessions they describe,
	// hence the retention sweep next to the other housekeeping.
	const deliveryLedger = new DeliveryLedger(db);
	const im = new IMAdapterManager(engine, config, {
		reportService,
		inboundDir,
		ledger: deliveryLedger,
		playbook: {
			// RBAC rank is resolved HERE (main owns config), never inside the
			// playbook module; empty senderId = unauthenticated → service refuses.
			handleAcceptance: (rawArg: string, actor: { senderId?: string } | undefined, ctx: { conversationId: string; messageId?: string }) =>
				playbookService.handleAcceptance(
					rawArg,
					{ senderId: actor?.senderId ?? "", rank: actor?.senderId ? ROLE_RANK[resolveRole(config, actor.senderId)] : -1 },
					ctx,
				),
		},
		// Credential egress gate (field 2026-10-20): only a 1:1 recipient who is an
		// admin RIGHT NOW may receive credential-bearing text. Read live from
		// config so a revoked admin stops being exempt on the next message.
		isAdminRecipient: (staffId) => isAdmin(config, staffId),
	});
	// /restart command hook: relaunch the same binary with the same args.
	im.setOnRestart(() => {
		app.relaunch();
		app.exit(0);
	});
	// Persist IM send-path outcomes (card delivered / markdown fallback + reason)
	// to userData/logs/im.log — packaged builds have no visible console, and the
	// fallback reason is the #1 clue when IM formatting looks wrong.
	setDiagFile(path.join(userData, "logs", "im.log"));

	/** Truncated tail of a long text for progress pushes. */
	const tailForProgress = (text: string, n = 160) => {
		const t = text.replace(/\s+\n/g, "\n").trim();
		return t.length > n ? t.slice(-n) : t;
	};

	/**
	 * Autonomous chain runner (field 2026-09-30): one fire keeps working across
	 * turns in ONE conversation until the model reports done (marker), asks for
	 * a human, or the budget runs out — then a 「继续」 reply resumes with a
	 * fresh budget window. Chain state persists per turn so a crash or restart
	 * leaves a resumable record. See docs/research/autonomous-work.md.
	 */
	// Persistent failure log (field 2026-10-06: "报错的日志能不能拉一下" — nothing
	// was on disk). Console output is invisible in a packaged app; scheduler
	// failures, stall retries and escalations go to the standard logs dir.
	const LOG_FILE = path.join(app.getPath("logs"), "pi-virtual-employee.log");
	const appendAppLog = (message: string) => {
		try {
			mkdirSync(app.getPath("logs"), { recursive: true });
			// 5MB rotation: one .old generation, no unbounded growth.
			try {
				const stats = statSync(LOG_FILE);
				if (stats.size > 5 * 1024 * 1024) renameSync(LOG_FILE, `${LOG_FILE}.old`);
			} catch {
				/* first write — nothing to rotate */
			}
			appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`);
		} catch {
			/* logging must never break the run */
		}
	};
	/**
	 * Occurrence id for autonomous-chain pushes (docs/design/delivery-reliability.md
	 * §6 open question 1): the chain's own identity — the chain conversation it was
	 * planned under plus the moment that chain started. Every turn/report of ONE
	 * fire shares it (that is what makes a re-push of the same turn a duplicate),
	 * while the NEXT fire starts a new chain and therefore a new occurrence. The
	 * per-turn notes are disambiguated with a stage label so distinct stages of the
	 * same fire still deliver.
	 */
	const chainOccurrence = (chain: AutonomousChainState, stage: string) => `chain:${chain.convId}:${chain.startedAt}:${stage}`;

	const runAutonomousTask = async (task: ScheduledTaskRow): Promise<{ status: string }> => {
		const budget = normalizeBudget(task.max_turns, task.max_minutes);
		const prior = parseChainState(task.chain_state);
		// Resume reuses the SAME conversation but resets the budget window; a
		// fresh chain gets a unique conversation (no bleed between chains).
		const chain: AutonomousChainState = prior
			? { ...prior, turns: 0, startedAt: Date.now(), pending: undefined, stallCount: 0 }
			: { convId: `sched:${task.id}:${Date.now()}`, turns: 0, startedAt: Date.now() };
		// A staged reply (resume after a human question) is consumed on turn 0 and
		// then dropped from the persisted state.
		const stagedAnswer = prior?.answer;
		history.ensureConversation(chain.convId, `⏰ ${task.title}`);
		const agent = engine.getOrCreateSession(chain.convId);
		const pushActivity = (cid: string) => {
			const wc = mainWindow?.webContents;
			if (wc && !wc.isDestroyed()) wc.send("im:activity", cid);
		};

		// In-turn heartbeat while a turn is streaming — on the TASK cadence
		// (taskProgressMin, default 30), NOT the chat cadence.
		//
		// Field 2026-11-07 (the box): a SCHEDULED/autonomous task reported every
		// 10 minutes instead of 30. The two knobs mean different things and this
		// call site had them crossed:
		//   longTaskProgressMin — an INLINE chat turn (「@Nova 帮我查今天的交易额」)
		//                         runs for minutes while the user watches, so
		//                         notes are welcome (10).
		//   taskProgressMin     — a scheduled/autonomous/work WINDOW runs for up
		//                         to maxMinutes on its own; its final report is
		//                         the deliverable and chat-frequency notes are
		//                         noise (30). Same rule as the work windows and
		//                         the worker bridge below.
		//
		// "Is a turn in flight?" must NOT come from agent.state.isStreaming: on the
		// durable kernel (default 0.2.167–0.2.213; opt-in since the 2026-11-09
		// single-kernel ruling) engine.send returns through
		// durableRuntime.send and the harness is driven directly, so that flag is
		// never set — the whole heartbeat was dead and silent (subagent review
		// P1-1, same root cause as v0.2.173's two call sites). durableRuntime.busy
		// is the kernel-aware equivalent (engine.isIdle uses it the same way).
		const progressMin = config.all().general.taskProgressMin;
		let progressInFlight = false;
		const turnInFlight = (): boolean => engine.isConversationStreaming(chain.convId);
		const heartbeat = progressMin > 0 && task.conversation_id
			? setInterval(() => {
				if (progressInFlight || !turnInFlight()) return;
				progressInFlight = true;
				void engine.progressBrief(agent, chain.convId)
					.then((note) => {
						const hb = note.startsWith("⏳") ? note : `⏳ ${note}`;
						if (turnInFlight() && shouldPushScheduledResult(task, undefined, hb)) {
							const cid = task.conversation_id!;
							void im.pushToConversation(cid, hb, { occurrenceId: chainOccurrence(chain, "heartbeat"), kind: "scheduled-heartbeat" });
						}
					})
					.catch(() => {})
					.finally(() => {
						progressInFlight = false;
					});
			}, progressMin * 60_000)
			: undefined;

		const reportRun = reportService.startRun({
			source: "scheduled_task",
			sourceRef: task.id,
			title: task.title,
			trigger: prior?.pending ? "resume" : "cron",
			inputRef: task.prompt,
		});

		const persistChain = () => scheduledTaskStore.setChainState(task.id, JSON.stringify(chain));
		const kbLookupOn = config.all().kb.enabled;
		let lastText = "";
		let outcome: "done" | "human" | "budget" | "stalled" | "error" = "error";
		let question: string | undefined;
		try {
			// True right after a silent stall-retry: the full prompt is already in
			// history — resume with a short "继续。" instead of injecting it again.
			let stallResumed = false;
			for (;;) {
				const prefix = buildAutonomousTurnPrefix({
					turn: chain.turns, budget,
					kbEnabled: config.all().kb.enabled,
					kbLearn: config.all().kb.enabled && config.all().kb.learn.enabled,
				});
				const answerBlock = chain.turns === 0 && stagedAnswer ? `用户对你上一轮问题的回复：${stagedAnswer}\n\n` : "";
				// Resuming a pending chain: force a KB lookup BEFORE retrying — the
				// stuck-learn round (below) recorded what was already tried; repeated
				// blockers must not replay the same dead end (field 2026-10-06).
				const resumeKbHint = prior?.pending && chain.turns === 0 && !stallResumed && kbLookupOn
					? "\n\n恢复前先 kb_search 本次卡点相关经验；已有解法直接应用，不要重复无效尝试。"
					: "";
				// The real-time stamp rides EVERY turn, not just turn 0: chains run
				// for days, and a continuation turn after midnight (or a stall
				// resume, which used to skip the stamp entirely) otherwise leaves
				// the model anchoring "today" on history dates (field 2026-10-09).
				const message = scheduledTimePrefix() + (chain.turns === 0 && !stallResumed ? prefix + answerBlock + task.prompt + resumeKbHint : prefix + "继续。");
				const send = await engine.send(agent, message, {
					// Same creator-identity re-attachment as single-turn runs: guarded
					// tools authorize against the LIVE role on every turn.
					...(task.created_by
						? { actor: { senderId: task.created_by, channel: "scheduler" as const, chatType: "single" as const, ...(task.conversation_id ? { memoryConversationId: task.conversation_id } : {}), ...(task.created_channel ? { memoryChannel: task.created_channel } : {}) } }
						: {}),
					onPersist: () => {
						pushActivity(chain.convId);
						if (task.conversation_id) pushActivity(task.conversation_id);
					},
				});
				chain.turns += 1;
				lastText = send.reply ?? "";
				const decision = parseChainReply(lastText);
				if (decision.remember?.length && config.all().kb.enabled && config.all().kb.learn.enabled) {
					// [[REMEMBER: …]] — the model found the path after exploration.
					// Sediment immediately (compaction would wipe it); never stop the chain.
					try {
						for (const note of decision.remember) {
							const saved = knowledge.saveLearned({
								title: `经验：${task.title}`,
								content: note,
								tags: "auto,探索发现",
							});
							// No note text in the log — these entries are exactly the
							// credential-prone kind (#41 masking standard).
							appendAppLog(`[sched] chain ${task.id} remember saved (id=${saved.id}, merged=${saved.merged}, len=${note.length})`);
							const conNote = `📌 已沉淀经验到知识库：${note.slice(0, 120)}`;
							if (shouldPushScheduledResult(task, undefined, conNote)) {
								const cid = task.conversation_id!;
								void im.pushToConversation(cid, conNote, { occurrenceId: chainOccurrence(chain, `remember:${saved.id}`), kind: "scheduled-note" });
							}
						}
					} catch (learnErr) {
						appendAppLog(`[sched] chain ${task.id} remember save failed: ${learnErr instanceof Error ? learnErr.message.slice(0, 120) : String(learnErr)}`);
					}
				}
				if (send.error) {
					outcome = "error";
					lastText = send.error;
					scheduledTaskStore.setChainState(task.id, null); // hard error — chain over
					break;
				}
				if (send.deterministic) {
					// Model service stall (no content after the engine's in-turn
					// retries). Field 2026-10-06 policy: an occasional stall that a
					// retry absorbs must not ping the human — stay SILENT, back off,
					// retry the same turn (the failed attempt doesn't consume a turn).
					// Only persistent stalls escalate to paused-and-notify.
					chain.stallCount = (chain.stallCount ?? 0) + 1;
					const step = nextStallStep(chain.stallCount);
					if (step.action === "retry") {
						stallResumed = true;
						persistChain();
						console.warn(`[sched] task ${task.id} turn ${chain.turns} stalled (attempt ${chain.stallCount}/${STALL_QUIET_RETRIES + 1}); silent retry in ${Math.round(step.backoffMs / 1000)}s`);
						appendAppLog(`[sched] task ${task.id} (${task.title}) turn ${chain.turns} model stall attempt ${chain.stallCount}; silent retry in ${Math.round(step.backoffMs / 1000)}s`);
						await new Promise((resolve) => setTimeout(resolve, step.backoffMs));
						chain.turns -= 1; // the failed attempt must not consume budget turns
						continue;
					}
					// Escalate: the task is genuinely interrupted.
					outcome = "stalled";
					chain.pending = "stalled";
					chain.question = "模型服务连续未返回内容，任务已中断暂停";
					persistChain();
					break;
				}
				if (decision.kind === "human") {
					outcome = "human";
					question = decision.question || decision.text;
					chain.pending = "human";
					chain.question = question;
					persistChain();
					break;
				}
				if (decision.kind === "done") {
					outcome = "done";
					lastText = decision.text;
					scheduledTaskStore.setChainState(task.id, null); // chain complete — no stale state
					break;
				}
				if (budgetExceeded(chain, budget)) {
					outcome = "budget";
					chain.pending = "budget";
					persistChain();
					break;
				}
				// Still working: persist progress, then push a turn-boundary note so
				// the target chat sees the chain is alive without reading the console.
				chain.stallCount = 0; // a successful turn clears the stall streak
				persistChain();
				const tbNote = `⏳ **${task.title}** ${turnProgressLabel(chain.turns, budget)}，继续推进…
${tailForProgress(decision.text)}`;
				if (shouldPushScheduledResult(task, undefined, tbNote)) {
					const cid = task.conversation_id!;
					await im.pushToConversation(cid, tbNote, { occurrenceId: chainOccurrence(chain, `turn:${chain.turns}`), kind: "scheduled-progress" });
				}
			}
		} finally {
			if (heartbeat) clearInterval(heartbeat);
			// Scheduled chains are fire-and-forget: close the chain conversation's
			// browser page so a paused chain doesn't leak its tab.
			await browser.releasePage(chain.convId).catch(() => {});
		}

		reportService.completeRun(reportRun.runId, {
			// stalled is a PAUSE (resumable), not a completion failure — same
			// reporting as human/budget pauses; the returned status carries the
			// "paused:模型无返回" signal for the scheduler's last_status.
			status: outcome === "error" ? "error" : "ok",
			content: lastText || "",
			error: outcome === "error" ? lastText || null : null,
		});

		// No reply content here: model replies may echo credentials the protocol
		// taught it to look up — logs carry lengths, not text (#41 masking standard).
		appendAppLog(`[sched] autonomous task ${task.id} (${task.title}) outcome=${outcome} turns=${chain.turns} stallCount=${chain.stallCount ?? 0} replyLen=${lastText.length}${outcome === "error" ? ` error=${lastText.slice(0, 120).replace(/\s+/g, " ")}` : ""}`);
		// Auto-sediment (field 2026-10-06: "已经处理过一次的事情为什么还会不知道" —
		// the KB was empty because sedimentation was suggestion-level and the model
		// skipped it). After a done outcome, run one dedicated turn that REQUIRES
		// the KB write-back; silent and best-effort — must never break the run.
		const kbLearnOn = config.all().kb.enabled && config.all().kb.learn.enabled;
		if (kbLearnOn && (outcome === "done" || outcome === "stalled" || outcome === "human" || outcome === "budget" || outcome === "error")) {
			try {
				const learnPrefix = buildAutonomousTurnPrefix({
					turn: chain.turns, budget,
					kbEnabled: true, kbLearn: true,
				});
				// ephemeral: the learn Q/A must NOT enter the chain conversation
				// history — otherwise a human-resume's "上一轮问题的回复" pairs
				// against the learn turn instead of the actual question.
				const learnSend = await engine.send(agent, learnPrefix + buildLearnTurnAsk(outcome, task.title), {
					ephemeral: true,
					...(task.created_by ? { actor: { senderId: task.created_by, channel: "scheduler" as const, chatType: "single" as const, ...(task.conversation_id ? { memoryConversationId: task.conversation_id } : {}), ...(task.created_channel ? { memoryChannel: task.created_channel } : {}) } } : {}),
				});
				// engine.send resolves (not throws) on model-service stalls — a failed
				// learn turn must not be reported as success.
				if (learnSend.deterministic || learnSend.error) {
					appendAppLog(`[sched] chain ${task.id} auto-learn turn failed (deterministic=${!!learnSend.deterministic}, error=${learnSend.error?.slice(0, 80) ?? "none"}); skipped`);
				} else {
					appendAppLog(`[sched] chain ${task.id} (${task.title}) outcome=${outcome}; auto-learn turn ok`);
				const alNote = outcome === "error"
					? "📌 已把本次的卡点沉淀到知识库（卡在哪、已尝试什么、下次建议）。"
					: "📌 已把本次的卡点沉淀到知识库（卡在哪、已尝试什么、下次建议），恢复后会先查经验再继续。";
				const alText = outcome === "done"
					? "📌 已把本次任务的经验沉淀到知识库，下次同类任务直接复用。"
					: alNote;
				if (shouldPushScheduledResult(task, undefined, alText)) {
					const cid = task.conversation_id!;
					await im.pushToConversation(cid, alText, { occurrenceId: chainOccurrence(chain, "learn"), kind: "scheduled-note" });
				}
				}
			} catch (err) {
				appendAppLog(`[sched] chain ${task.id} auto-learn failed: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
			}
		}

		// Auto skill distillation (separate from the KB learn turn): the KB turn
		// records WHAT was learned; this one turns it into something a future run
		// can EXECUTE — a skill with the verified script under scripts/. Without
		// it the next run rewrites the script from scratch (field 2026-11-03).
		// Every outcome qualifies: a stalled/errored run's blocker is exactly
		// what the next run must not repeat.
		if (config.all().kb.enabled && config.all().kb.learn.enabled) {
			try {
				const available = (await engine.listSkills()).skills.map((s) => s.name);
				const skillSend = await engine.send(agent, buildSkillReviewPrompt({
					taskTitle: task.title,
					outcome: outcome === "done" ? "ok" : "error",
					availableSkills: available,
				}), {
					ephemeral: true,
					...(task.created_by ? { actor: { senderId: task.created_by, channel: "scheduler" as const, chatType: "single" as const, ...(task.conversation_id ? { memoryConversationId: task.conversation_id } : {}), ...(task.created_channel ? { memoryChannel: task.created_channel } : {}) } } : {}),
				});
				if (skillSend.deterministic || skillSend.error) {
					appendAppLog(`[sched] chain ${task.id} skill review failed (deterministic=${!!skillSend.deterministic}, error=${skillSend.error?.slice(0, 80) ?? "none"}); skipped`);
				} else if (isNoNewSkillReply(skillSend.reply ?? "")) {
					appendAppLog(`[sched] chain ${task.id} (${task.title}) skill review: nothing new`);
				} else {
					appendAppLog(`[sched] chain ${task.id} (${task.title}) skill review: distilled`);
				}
			} catch (err) {
				appendAppLog(`[sched] chain ${task.id} skill review failed: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
			}
		}

		// Deliver the outcome to the target chat (markers stripped by the parser).
		if (task.conversation_id) {
			const resumeHint = `\n\n回复「继续 ${task.title}」重置预算继续；不回复则保持暂停。`;
			const stalledHint = `\n\n通常是模型服务或中转临时不可用，不是任务内容的问题。排查并处理后任务可从断点原地继续：\n① 检查模型服务状态，或在 设置 → 自定义模型 顶部把其他模型「设为默认」并保存；\n② 恢复任务（resume_scheduled_task 或回复「继续 ${task.title}」）；\n③ 恢复成功后会先检索知识库里的卡点记录再继续（本次卡点已自动沉淀）。`;
			const pushText =
				outcome === "done"
					? `✅ **自主任务完成：${task.title}**（共 ${chain.turns} 轮）\n\n${lastText}`
					: outcome === "human"
						? `⏸️ **自主任务暂停（需要人工）:${task.title}**\n\n${question ?? lastText}\n\n回复「继续 ${task.title}」并附上答案，我会带着你的回复继续。`
						: outcome === "budget"
							? `⏸️ **自主任务${budgetPauseLabel(chain.turns, budget)}：${task.title}**\n\n${tailForProgress(lastText, 400)}${resumeHint}`
							: outcome === "stalled"
								? `⏸️ **自主任务已中断暂停：${task.title}**（模型服务连续 ${STALL_QUIET_RETRIES + 1} 次未返回内容，任务在第 ${chain.turns} 轮中断，不会自动继续）${stalledHint}`
								: `⚠️ **自主任务出错停止：${task.title}**\n\n${lastText}`;
		// Silent autonomous runs suppress the SUCCESS (done) notice only — every
		// other outcome (human/budget/stalled/error) needs attention and still
		// pushes. shouldPushScheduledResult's "error" param is the attention
		// signal here: a non-done outcome counts as requiring human notice.
		const attention = outcome !== "done" ? outcome : undefined;
		if (shouldPushScheduledResult(task, attention, pushText)) {
			const cid = task.conversation_id!;
			// One occurrence for the WHOLE fire: a duplicate delivery of this outcome
			// (retry, late losing run, restart between push and bookkeeping) is
			// suppressed; the next fire has a new chain id and pushes normally.
			const pushed = await im.pushToConversation(cid, pushText, { occurrenceId: chainOccurrence(chain, "outcome"), kind: "scheduled-result" });
			if (!pushed.ok) console.warn(`[sched] autonomous push failed for ${cid}: ${pushed.error}`);
		}
		}

		const status =
			outcome === "done" ? "done" :
			outcome === "human" ? "paused:等待人工回复" :
			outcome === "budget" ? (budget.maxTurns > 0 ? `paused:预算耗尽（${chain.turns} 轮）` : `paused:已达时间上限（${chain.turns} 轮）`) :
			outcome === "stalled" ? `paused:模型无返回，等待处理（${chain.turns} 轮）` :
			"error:" + lastText.slice(0, 180);
		return { status };
	};

	/**
	 * Work-item window runner (autonomous work phase 2): one window of focused
	 * work on a work item, in its permanent `work:<id>` conversation. Outcomes:
	 * done (→ knowledge write-back), human (→ wait for a reply), self-scheduled
	 * (the model declares its own next check time). Frequency is the model's
	 * judgement — the tick only wakes items at their declared time.
	 */
	const workService = new WorkService({
		store: workItemStore,
		// 恢复简报 read side (P1, design §9): the interrupted task's recent tool
		// digests ride the first window's prefix after recoverWorking().
		ledger: contextStore,
		// Watchdog soft-stop sliding-window counter — drives the postpone gate
		// (a watchdog-killed window must not re-arm the next one by itself).
		runawayCount: (id) => engine.runawayCount(id),
		clearRunawayStops: (id) => engine.clearRunawayStops(id),
		// Five concurrent windows (user ruling 2026-11-04: "5个吧 没关系的
		// 机器可以再加资源"). Chat tasks now route here, so a single window would
		// serialize the whole profile — the scheduler would be slower than the
		// per-conversation queue it replaced.
		maxConcurrent: 5,
		// One authority for "is this sender an admin/owner": isAdmin() already
		// treats owner as a strict superset of admin. The previous inline copy
		// compared === "admin", so a task CREATED BY AN OWNER passed creation
		// (work.ts accepts owner) but failed this check at the start of EVERY work
		// window → it was instantly parked back into waiting_human: resume
		// succeeded in chat, then the next window re-parked it, and the client kept
		// showing "待人工恢复" (v0.2.182 missed this seventh owner-gate site).
		isAdmin: (senderId) => isDeclaredAdmin(config, senderId),
		open: (item, convId) => {
			history.ensureConversation(convId, `🧭 ${item.title}`);
			return engine.getOrCreateSession(convId);
		},
		send: (agent, message, senderId, memoryConversationId, memoryChannel) => engine.send(agent, message, {
			actor: { senderId, channel: "scheduler", chatType: "single", ...(memoryConversationId ? { memoryConversationId } : {}), ...(memoryChannel ? { memoryChannel } : {}) },
			onPersist: (cid) => {
				const wc = mainWindow?.webContents;
				if (wc && !wc.isDestroyed()) wc.send("im:activity", cid);
			},
		}),
		release: (convId) => browser.releasePage(convId),
		// A FINISHED task must not leave its driver scripts running (field
		// 2026-11-06: four drv_worker.py copies kept polling files after success).
		reclaimBackground: (itemId) => {
			const killed = stopBackgroundProcesses(config, `work:${itemId}`);
			if (killed.length > 0) console.log(`[main] done reclaim: ${killed.length} background process(es) killed for work:${itemId}`);
		},
		// Work windows report on the TASK cadence (taskProgressMin, default 30),
		// not the chat cadence: a window runs for maxMinutes and its final report is
		// the deliverable, so chat-frequency notes are noise (v0.2.171).
		// Wiring lives in src/scheduler/progress-wiring.ts so the gate rules are
		// testable: the field bug here was a GATE, not the notifier (v0.2.173).
		progress: (item, session, convId) => createWorkProgressNotifier({
			item,
			session,
			conversationId: convId,
			intervalMin: config.all().general.taskProgressMin,
			summarize: () => engine.progressBriefDetailed(session, convId),
			// kind is not just audit metadata: the group narration gate keys on it.
			push: (cid, text) => im.pushToConversation(cid, text, { kind: "work-progress" }),
			log: (level, msg) => console.log(`[work:progress] ${level} ${msg}`),
		}),
		// WorkService owns a distinct window delivery identity; the ledger records
		// the resolved target and actual result, independently of model narration.
		push: (cid, text, delivery) => im.pushToConversation(cid, text, delivery),
		lastInboundAt: (cid, sinceTs) => history.lastInboundAt(cid, sinceTs),
		canLearn: () => {
			const kb = config.all().kb;
			return kb.enabled && kb.learn.enabled;
		},
		kbFeatures: () => {
			const kb = config.all().kb;
			return { search: kb.enabled, learn: kb.enabled && kb.learn.enabled };
		},
		learn: (item, result) => {
			const input = buildWorkLearning(item, result);
			if (input) knowledge.saveLearned(input);
		},
		onError: (err) => console.warn(`[work] lifecycle operation failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`),
	});
	const fireWorkItem = (id: string): boolean => workService.fireItem(id);
	let workMiningTimer: ReturnType<typeof setInterval> | undefined;
	const stopWork = (): Promise<void> => {
		if (workMiningTimer) clearInterval(workMiningTimer);
		workMiningTimer = undefined;
		return workService.stop();
	};
	app.on("before-quit", () => { void stopWork(); });

	// ── Durable host (crash recovery, docs/design/crash-recovery.md) ──────────
	// Opens ONLY under the "durable" kernel. Opening owns the profile's SQLite
	// file (durable has no cross-process lock), so a failure here must degrade to
	// the legacy kernel instead of blocking startup: a broken recovery path must
	// never take the app down with it.
	let durableHost: { resume(): void; close(): Promise<void> } | undefined;
	let durableStartupFailed = false;
	if (kernel === "durable") {
		try {
			// Connect MCP BEFORE opening the durable host. The registry's tool list
			// is frozen at open time, so an MCP server that finishes connecting
			// afterwards is invisible to the model for the whole process lifetime
			// (field incident 2026-11-03: log said "mcp tools changed: 12" while
			// every widget conversation reported no such tool). Later changes are
			// applied live by refreshMcp → setMcpTools, but the FIRST snapshot must
			// already contain them. No servers configured = this returns at once.
			await engine.refreshMcpToolsForStartup();
			const host = await engine.openDurableRuntime(userData, async (conversationId, result, occurrenceId) => {
				const wc = mainWindow?.webContents;
				if (wc && !wc.isDestroyed()) wc.send("im:activity", conversationId);
				// Recovered replies go back to the conversation they came from, under the
				// SAME occurrence identity derived from the durable answer entry. Two
				// independent duplicate guards therefore agree:
				//   - the UI projection uses a stable message key,
				//   - the push ledger skips an occurrence that already went out.
				// A crash between "pushed" and "recorded" leaves the ledger in
				// `attempting`, which reports `uncertain` and refuses to re-send — the
				// user never receives the same recovered answer twice.
				// Where the recovered answer belongs (v0.2.174). Window conversations
				// (work:<itemId> / sched:<taskId>:<runId>) are not read-only and are
				// watched by nobody, so recovery used to report into a console
				// conversation the operator never opens — "recovery never happened".
				// User ruling: route it back to the task's source conversation.
				const plan = planRecoveredDelivery(conversationId);
				const deliver = async (target: string, text: string) => {
					const pushed = await im.pushToConversation(target, text, {
						occurrenceId,
						kind: "durable-recovered",
					});
					if (pushed.uncertain) {
						console.warn(`[durable] recovered reply delivery UNKNOWN for ${target} (${occurrenceId}) — not re-sent; needs manual check`);
					} else if (!pushed.ok) {
						console.warn(`[durable] recovered reply not delivered to ${target} (${occurrenceId}): ${pushed.error ?? "unknown"}`);
					}
				};
				if (plan.kind === "direct") {
					// IM / console conversations keep the original behaviour: the answer
					// is theirs, unchanged.
					if (history.isReadOnly(plan.conversationId)) await deliver(plan.conversationId, result.reply);
				} else if (plan.kind === "task-source") {
					const row = plan.task === "work"
						? workItemStore.get(plan.taskId)
						: scheduledTaskStore.get(plan.taskId);
					const resolved = resolveTaskSourceTarget(plan as { task: "work" | "scheduled"; taskId: string }, row as never, resolveWorkProgressTarget);
					if (resolved.kind === "skip") {
						console.warn(`[durable] recovered ${plan.task} ${plan.taskId} not delivered: ${resolved.reason}`);
						return;
					}
					await deliver(resolved.target, formatRecoveredNote({ title: resolved.noteTitle, reply: result.reply }));
					// Close the state machine the crash left behind (v0.2.174). The
					// recovered turn finished the WORK, but the runner that would have
					// called setStatus died with the process. Without this the item sits
					// in `working`: listDue() ignores it, nextWakeAt() returns undefined,
					// and the task silently never runs again. Schedule the next window
					// like a normal close rather than asking a human to re-derive state.
					if (resolved.workItemId) {
						const item = workItemStore.get(resolved.workItemId);
						if (item?.status === "working") {
							// setTimeoutStreak/fallbackStreak stay untouched: this is a
							// crash-recovered close, not a fresh outcome.
							workItemStore.setStatus(resolved.workItemId, "scheduled", null, Date.now() + RECOVERED_WORK_DELAY_MS, "崩溃恢复后自动顺延");
							console.log(`[durable] recovered work item ${resolved.workItemId.slice(0, 8)} closed its window and rescheduled`);
						}
					}
				}
			});
			durableHost = { resume() {}, close: () => host.close() };
			console.log("[durable] execution runtime restored and ready");
		} catch (err) {
			console.error(`[durable] runtime unavailable; unfinished work will remain parked: ${err instanceof Error ? err.message : err}`);
			// "durable" was the default kernel 0.2.167–0.2.213 (opt-in since the
			// 2026-11-09 single-kernel ruling) — an environment that
			// cannot open the durable storage must fall back to a WORKING legacy
			// pipeline, not a bot that throws on every send.
			durableStartupFailed = true;
			engine.degradeToLegacyKernel(`durable initialization failed: ${err instanceof Error ? err.message : err}`);
		}
	}
	// Orderly close: `close()` waits for running task code to return, so a clean
	// quit writes the final checkpoint instead of leaving the run to be counted as
	// a crash. Electron's will-quit cannot await, so the update path (which DOES
	// have an await point) closes it explicitly in prepareToInstall below; this
	// handler is the ordinary-quit fallback and must stay best-effort like the
	// other resource teardowns on this event.
	app.on("will-quit", () => {
		if (durableHost) void durableHost.close().catch(() => {});
	});

	/**
	 * Auto-skill-distillation turn at the end of a scheduled run.
	 *
	 * Field 2026-11-03: a task wrote a working script on one run and a later
	 * manual run rewrote it from scratch — the procedure lived only in that
	 * run's transcript, which no future session reads. This turns the tail of a
	 * run into an EPHEMERAL review turn (never enters the transcript, never
	 * pushed) that sediments the reusable procedure AND the script itself into
	 * the skill library, so the next run reads the skill and just invokes it.
	 *
	 * Ported from NousResearch/hermes-agent background_review: reuse-first
	 * preference order (patch the skill in play → extend an existing umbrella →
	 * add a scripts/ support file → only then create), read-before-write, and an
	 * explicit do-not-capture list. See src/engine/skills/skill-review.ts.
	 *
	 * Never throws, never blocks the completion report: a failed distillation
	 * is logged and skipped.
	 */
	const runSkillDistillReview = async (
		agent: Parameters<typeof engine.send>[0],
		task: { id: string; title: string },
		outcome: "ok" | "error",
	): Promise<void> => {
		if (!config.all().kb.enabled || !config.all().kb.learn.enabled) return;
		try {
			const available = (await engine.listSkills()).skills.map((s) => s.name);
			const res = await engine.send(
				agent,
				buildSkillReviewPrompt({ taskTitle: task.title, outcome, availableSkills: available }),
				{ ephemeral: true },
			);
			if (res.error || res.deterministic) {
				console.warn(`[sched] skill review failed for ${task.id}: ${res.error?.slice(0, 100) ?? "deterministic"}`);
				return;
			}
			const reply = res.reply ?? "";
			if (isNoNewSkillReply(reply)) {
				appendAppLog(`[sched] task ${task.id} (${task.title}) skill review: nothing new`);
				return;
			}
			appendAppLog(`[sched] task ${task.id} (${task.title}) skill review: distilled (${reply.slice(0, 120).replace(/\s+/g, " ")})`);
		} catch (err) {
			console.warn(`[sched] skill review threw for ${task.id}: ${(err as Error).message}`);
		}
	};

	scheduler.setRunner({
		async runTask(task, ctx) {
			if (task.autonomous) return runAutonomousTask(task);
			// Execute in an isolated background conversation, NOT the originating IM
			// chat. Reusing the IM conversation's Agent would collide with a live IM
			// turn on the same chat ("Agent is already processing a prompt") — the
			// IM conversation is only the push-back target, never the exec agent.
			// Each run gets a unique id (task id + fire timestamp): no history bleed
			// between runs, runs never share an agent.
			// Derive from the run's ctx.runId when present so the conversation id,
			// the scheduler's runId and any future push idempotency key all
			// correlate to the same occurrence.
			const execConvId = `sched:${ctx?.runId ?? `${task.id}:${Date.now()}`}`;
			// Delivery occurrence = this FIRE (task id + run instant), the same identity
			// the scheduler's runId carries. Used below for the progress notes and the
			// completion result, so this fire's pushes can each be delivered at most
			// once while the next fire is a different occurrence (never deduped).
			const runOccurrence = scheduledOccurrenceId(task.id, ctx?.runId ?? execConvId.slice("sched:".length));
			const pushOnce = (cid: string, text: string, stage: string, kind: string) =>
				im.pushToConversation(cid, text, { occurrenceId: `${runOccurrence}#${stage}`, kind });
			// Give the sidebar entry the task title instead of a prompt-derived title
			// (engine.send keeps an existing title when re-ensuring the conversation).
			history.ensureConversation(execConvId, `⏰ ${task.title}`);
			const agent = engine.getOrCreateSession(execConvId);
			// Push a per-message live-refresh for BOTH the exec conversation (sidebar
			// entry) and the originating IM conversation (its open pane), then a final
			// turn-complete signal once the reply is persisted.
			const pushActivity = (conversationId: string) => {
				const wc = mainWindow?.webContents;
				if (wc && !wc.isDestroyed()) wc.send("im:activity", conversationId);
			};
			// Report center: open a run before the LLM turn so it records the real
			// duration, then close it + publish the body to Gitee for a shareable link.
			const reportRun = reportService.startRun({
				source: "scheduled_task",
				sourceRef: task.id,
				title: task.title,
				trigger: "cron",
				inputRef: task.prompt,
			});
			// Long single-shot runs stream for up to the hard timeout with ZERO
			// feedback until the final report lands. Broadcast side-LLM progress
			// notes every taskProgressMin (the TASK cadence, default 30 — separate
			// from the chat-turn cadence longTaskProgressMin since v0.2.171). Silent
			// tasks stay silent; timed-out losing runs stop broadcasting — the
			// scheduler already recorded the failure, and a later "still working"
			// note would contradict it.
			const progressIntervalMin = normalizeProgressIntervalMin(config.all().general.taskProgressMin);
			// The run's own lifetime flag, NOT agent.state.isStreaming: the durable
			// kernel never sets that flag, so the old gate dropped every beat
			// silently (v0.2.173 field report).
			let runAlive = true;
			const notifier = createRunProgressNotifier({
				task,
				intervalMin: progressIntervalMin,
				summarize: () => engine.progressBriefDetailed(agent, execConvId),
				// Progress notes share ONE occurrence: repeated intervals must not pile
				// up duplicates for the same fire (the note itself is a snapshot).
				push: (cid, text) => pushOnce(cid, text, "progress", "scheduled-progress"),
				isRunAlive: () => runAlive,
				isTimedOut: () => ctx?.isTimedOut() === true,
				log: (level, msg) => console.warn(`[sched:progress] ${level} ${msg}`),
			});
			notifier.start();
			// Registered so the IM pump yields this run (see the wiring at
			// setDedicatedNotifierProbe); removed in the finally alongside stop().
			dedicatedNotifierRuns.add(execConvId);
			let sendResult: Awaited<ReturnType<typeof engine.send>>;
			try {
				sendResult = await engine.send(agent, scheduledTimePrefix() + task.prompt, {
					// Re-attach the task creator's identity for guarded tools
					// (run_command). Captured at creation in a verified 1:1 admin
					// chat; requireAdminForCommand re-checks the live whitelist on
					// every fire, so a removed admin's tasks lose command access
					// immediately. Only run_command honors scheduler actors — the
					// other admin tools keep refusing non-IM conversations.
					...(task.created_by
						? { actor: { senderId: task.created_by, channel: "scheduler", chatType: "single" as const, ...(task.conversation_id ? { memoryConversationId: task.conversation_id } : {}), ...(task.created_channel ? { memoryChannel: task.created_channel } : {}) } }
						: {}),
					onPersist: () => {
						pushActivity(execConvId);
						if (task.conversation_id) pushActivity(task.conversation_id);
					},
				});
			} finally {
				// Stop the progress broadcaster on EVERY exit path (reply, error,
				// throw): a live timer would keep side LLM calls running against a
				// settled run. Then wait (bounded) for an on-the-wire progress push
				// to settle BEFORE the completion report below — the proactive push
				// path is not per-conversation serialized, so a slow progress note
				// would otherwise land AFTER 「定时任务完成」 in the same chat
				// (review P2-1, probe ["FINAL","PROGRESS"]).
				// Clear the lifetime flag BEFORE stopping: a tick already queued in
				// the event loop must see "settled" and drop its note, otherwise the
				// final report and a "still working" note race (v0.2.162 P2-1).
				runAlive = false;
				notifier.stop();
				await notifier.drain(5_000);
				dedicatedNotifierRuns.delete(execConvId);
				// Scheduled runs are fire-and-forget: each run uses a unique
				// conversation id, so its browser page can never be reused. Close it
				// to avoid leaking a Page (and its tab) per fire.
				await browser.releasePage(execConvId);
			}
			const { reply, error } = sendResult;
			pushActivity(execConvId);
			if (task.conversation_id) pushActivity(task.conversation_id);
			reportService.completeRun(reportRun.runId, {
				status: error ? "error" : "ok",
				content: reply || "",
				error: error ?? null,
			});
			let reportUrl: string | null = null;
			// Skip the scheduler's own publish when the reply already cites a
			// report link (save_report ran mid-task and 小派 embedded its URL).
			// Re-publishing would mint a SECOND artifact+URL → two links in one
			// push (field 2026-09-21). The reply's own link is the one to deliver.
			if (reply && !replyHasReportLink(reply)) {
				const pub = await reportService.publish(reportRun.runId, task.title, reply);
				reportUrl = pub?.url ?? null;
			}
			// Push the FULL result back to the originating IM chat — the manager
			// chunks anything past the platform's per-message cap into ordered
			// parts, so the report arrives whole. The link stays appended for the
			// rendered/original copy. Non-IM tasks skip push.
			// Silent runs (2026-10-09): the task executed and is recorded, but its
			// completion push is suppressed — maintenance tasks (e.g. a token
			// keep-alive firing every few hours) exist to run, not to notify, and
			// the ⏰ completion + report-link notice is product-level and cannot be
			// muted from the prompt. An ERROR still pushes (silence never hides a
			// failure); the decision lives in shouldPushScheduledResult.
			let pushError: string | undefined;
			const pushTarget = task.conversation_id;
			if (pushTarget && shouldPushScheduledResult(task, error, reply)) {
				const body = reportUrl ? `${reply}\n\n📎 查看报告：${reportUrl}` : reply;
				// A timed-out losing run that eventually finished must not present
				// its stale result as fresh — annotateLatePush adds the notice
				// (pure helper, pinned by test-scheduler-service).
				const pushText = annotateLatePush(`⏰ **定时任务完成：${task.title}**\n\n${body}`, ctx?.isTimedOut() === true);
				const pushed = await pushOnce(pushTarget, pushText, "result", "scheduled-result");
				if (!pushed.ok) {
					pushError = pushed.error || "未知推送错误";
					console.warn(`[sched] push result failed for ${pushTarget}: ${pushError}`);
				}
			}
			appendAppLog(`[sched] task ${task.id} (${task.title}) ${error ? `error=${error.slice(0, 120).replace(/\s+/g, " ")}` : pushError ? `ok;push_error=${pushError}` : "ok"}`);
			// Auto skill distillation BEFORE returning: the run's transcript is the
			// only place this procedure exists, and no future session reads it.
			// Runs after the report push so a slow review never delays it.
			await runSkillDistillReview(agent, task, error ? "error" : "ok");
			if (error) return { status: "error:" + error.slice(0, 200) };
			return { status: pushError ? "ok;push_error:" + pushError.slice(0, 180) : "ok" };
		},
	});

	/** Age out one-off machine conversations per general.oneOffRetentionDays (0=off). */
	const pruneOneOffConversations = (): void => {
		const days = config.all().general.oneOffRetentionDays;
		if (!days || days <= 0) return;
		const cutoff = Date.now() - days * 86_400_000;
		const removed = history.pruneOneOffConversations(cutoff);
		if (removed > 0) console.log("[main] pruned " + removed + " one-off conversation(s) older than " + days + "d");
	};
	/** Age out message bodies + turn/tool telemetry per general.messageRetentionDays (0=off). */
	const pruneOldMessages = (): void => {
		const days = config.all().general.messageRetentionDays;
		if (!days || days <= 0) return;
		const removed = history.pruneOldMessages(Date.now() - days * 86_400_000);
		if (removed > 0) console.log("[main] pruned " + removed + " old message row(s) older than " + days + "d");
	};

	// Local HTTP+SSE transport — the renderer streams chat through localhost.
	const httpPort = Number(process.env.PORT) || 0;
	const { port, server: httpServer } = await startHttpTransport(engine, { port: httpPort });
	console.log(`[main] employee http transport on 127.0.0.1:${port}`);

	// Embeddable assistant widget (v0.2.176): a separate listener business
	// systems embed against. Enabled/port/expose apply on restart; token/title/
	// suggestions/origins are read LIVE per request, so edits land without one.
	// "lan" refuses to start without a token — a 0.0.0.0 agent with no auth is
	// not a misconfiguration, it is an open relay.
	let widgetServer: Server | undefined;
	/**
	 * Runtime state of the widget listener, surfaced to the settings page.
	 *
	 * Multi-profile machines (--profile Nova / Orion / …) each keep their own
	 * config, and every profile used to default to 17880 — so the second one to
	 * start silently died on EADDRINUSE while the UI still said "enabled". The
	 * state below is the single source of truth for "is it actually listening,
	 * and if not, why" (review 2026-10-31).
	 */
	type WidgetState = {
		enabled: boolean;
		running: boolean;
		/**
		 * Startup is async (`void startWidget()`), so without this the settings page
		 * reads running=false right after mount and renders "尚未生效，请重启" for a
		 * widget that is about to come up (code review P2-2).
		 */
		starting: boolean;
		port: number;
		expose: "loopback" | "lan";
		/** Human-readable failure reason when running=false but enabled=true. */
		error?: string;
		/** True when the configured port was busy and another one was persisted. */
		reassignedFrom?: number;
	};
	let widgetState: WidgetState = { enabled: false, running: false, starting: false, port: config.all().widget.port, expose: config.all().widget.expose };
	/** Push the widget state to an open settings page (startup completes off-screen). */
	const publishWidgetState = () => {
		const wc = mainWindow?.webContents;
		if (wc && !wc.isDestroyed()) wc.send("widget:statusChanged", withLanAddresses(widgetState));
	};
	/** Status plus LAN addresses, shared by pull and push so neither view goes stale. */
	const withLanAddresses = (state: typeof widgetState) => {
		let lanAddresses: string[] = [];
		try {
			lanAddresses = Object.values(os.networkInterfaces())
				.flatMap((ifs) => ifs ?? [])
				.filter((i) => i.family === "IPv4" && !i.internal)
				.map((i) => i.address);
		} catch { /* best-effort */ }
		return { ...state, lanAddresses };
	};
	const startWidget = async () => {
		const w = config.all().widget;
		widgetState = { enabled: w.enabled, running: false, starting: w.enabled, port: w.port, expose: w.expose };
		if (!w.enabled) {
			publishWidgetState();
			return;
		}
		publishWidgetState();
		if (w.expose === "lan" && !w.token.trim()) {
			widgetState = { ...widgetState, starting: false, error: "局域网模式必须设置访问令牌（否则等于开放中继），服务未启动" };
			console.warn("[widget] enabled with expose=lan but no token — NOT starting (open relay guard)");
			publishWidgetState();
			return;
		}
		try {
			const { startWidgetServer } = await import("../src/widget/widget-service.js");
			const { WIDGET_PORT_BASE, WIDGET_PORT_ATTEMPTS } = await import("../src/widget/port-alloc.js");
			// The BIND decides the port, not a prior probe: probing then binding leaves
			// a window another profile can win (code review P2-1). startWidgetServer
			// retries forward on EADDRINUSE, and only the port that actually bound is
			// persisted — business systems embed a literal URL, so it must be stable.
			const started = await startWidgetServer({
				// Remote session lookup (field 2026-11-08): the same report the
				// in-chat session_detail tool renders, over HTTP — so an operator
				// on the desktop can point a browser/curl at the box and see what
				// a conversation was actually doing. Bearer-auth at the endpoint.
				sessionQuery: (sessionId, limit) => engine.sessionDetailReport(sessionId, limit),
				portBase: w.port >= WIDGET_PORT_BASE ? w.port : WIDGET_PORT_BASE,
				portAttempts: WIDGET_PORT_ATTEMPTS,
				config: () => {
					const w = config.all().widget;
					return {
						title: w.title, suggestions: w.suggestions, disclaimer: w.disclaimer,
						token: w.token, allowedOrigins: w.allowedOrigins, secret: w.secret, maxRole: w.maxRole, ticketTtlSec: w.ticketTtlSec,
						launcher: { icon: w.launcherIcon, iconUrl: w.launcherIconUrl, size: w.launcherSize },
					};
				},
				runtime: engine,
				expose: w.expose,
				port: w.port,
				trustedProxies: w.trustedProxies,
			});
			widgetServer = started.server;
			if (started.port !== w.port) {
				config.update({ widget: { port: started.port } });
				console.warn(`[widget] port ${w.port} busy → bound ${started.port} and persisted it for this profile`);
			}
			widgetState = { ...widgetState, running: true, starting: false, port: started.port, reassignedFrom: started.port !== w.port ? w.port : undefined };
			publishWidgetState();
		} catch (err) {
			widgetState = { ...widgetState, running: false, starting: false, error: err instanceof Error ? err.message : String(err) };
			console.warn("[widget] failed to start:", widgetState.error);
			publishWidgetState();
		}
	};
	void startWidget();

	// ACP transport (2026-11): external ACP clients (Synapse) drive this
	// employee over a fixed loopback port + Bearer token. Separate listener
	// from the console's random-port transport; config-gated, restart to apply.
	let acpServer: Server | undefined;
	const startAcp = async (): Promise<void> => {
		const a = config.all().acp;
		if (!a.enabled) return;
		if (!a.token.trim()) {
			console.warn("[acp] enabled but token is empty — NOT starting (open relay guard)");
			return;
		}
		try {
			const { startAcpTransport } = await import("../src/acp/server.js");
			const started = await startAcpTransport(engine, {
				port: a.port,
				token: a.token,
				actorStaffId: a.actorStaffId,
				actorName: a.actorName,
				profileId: activeProfile,
				appVersion: app.getVersion(),
			});
			acpServer = started.server;
			if (started.port !== a.port) {
				config.update({ acp: { port: started.port } });
				console.warn(`[acp] port ${a.port} busy → bound ${started.port} and persisted it`);
			}
			console.log(`[acp] transport on 127.0.0.1:${started.port} (actor=${a.actorStaffId})`);
		} catch (err) {
			console.warn("[acp] failed to start:", err instanceof Error ? err.message : String(err));
		}
	};
	void startAcp();

	app.on("will-quit", () => {
		unsubscribeImprovementTelemetry();
		clearInterval(improvementTick);
		improvementRuntime.dispose();
		processObservation.dispose();
		try {
			widgetServer?.closeAllConnections?.();
			widgetServer?.close();
		} catch { /* best effort */ }
		try {
			acpServer?.closeAllConnections?.();
			acpServer?.close();
		} catch { /* best effort */ }
	});

	// Preload skills so the first session already has them.
	await engine.refreshSkills().catch((err) => console.error("[engine] skill load failed", err));

	// One-off machine conversations (sched:/work:/eval:) accumulate forever in
	// the task list; age out the untouched ones before the UI lists them.
	pruneOneOffConversations();
	pruneOldMessages();
	// One-time, idempotent: durable imports a conversation's persisted history, and
	// a persisted DELIVERY-TIME notice ("执行已暂停…") taught the model to imitate it
	// (box, 2026-10-29: a session answered with that text verbatim). Sweep them so no
	// new session replays them into a transcript.
	const sweptNotices = history.sweepSyntheticFallbackReplies();
	if (sweptNotices > 0) console.log(`[main] swept ${sweptNotices} persisted fallback notice(s) from conversation history`);
	// Delivery ledger: keep terminal rows long past any retry horizon (dropping a
	// `delivered` row re-opens that occurrence for a duplicate), then age them out.
	try {
		const dropped = deliveryLedger.prune(Date.now() - 90 * 86_400_000);
		if (dropped > 0) console.log(`[main] delivery ledger pruned: ${dropped} row(s) past retention`);
	} catch (err) {
		console.warn("[main] delivery ledger prune failed:", (err as Error).message);
	}

	// Reconcile IM adapter + autostart with saved config.
	applyAutostart(config.all().general.autostart);
	await im.sync().catch((err) => console.error("[im] sync failed", err));
	// GLOBAL PROGRESS PUMP (v0.2.192). Heartbeats used to be timers created inside
	// the inbound-message handler, so they died with the process and were never
	// recreated after a restart — a resumed task then ran for hours with ONE
	// progress note (field 2026-11-04). The pump reads live busy-conversations from
	// the engine instead, so reporting follows the WORK, not the request.
	im.setProgressPusher((conversationId, text, occurrenceId) =>
		im.pushToConversation(conversationId, text, { occurrenceId, kind: "chat-progress" }));
	// DEDICATED-NOTIFIER YIELD (field 2026-11-16, box Nova): runs that carry
	// their own progress notifier must not ALSO be pumped — the two lines
	// interleaved into "two notes 2 minutes apart" on the same group chat. The
	// probe is lazy, so wiring it before the services are constructed is fine.
	const dedicatedNotifierRuns = new Set<string>();
	im.setDedicatedNotifierProbe((conversationId) =>
		workerService.hasActiveNotifier(conversationId)
		|| workService.hasActiveNotifier(conversationId)
		|| dedicatedNotifierRuns.has(conversationId));
	im.startProgressPump();
	// Start ticking only after IM adapters have connected, so an overdue task fired
	// during startup can immediately push its result instead of missing the channel.
	scheduler.start();

	// Work-item bridge: the tools/engine fire windows and push proposals through
	// the IM adapters. Wiring lives here because `im` is created above.
	engine.workBridge = {
		fireItem: fireWorkItem,
		push: (cid, text) => im.pushToConversation(cid, text, { kind: "work-notice" }),
	};

	// Router/Worker INFRASTRUCTURE (user ruling 2026-11-07): the dispatch path
	// for task-shaped chat messages. Shares only the durable-execution kernel
	// primitives with the task system — its own table, its own linear
	// lifecycle, its own session prefix. No work_items rows are created.
	WorkerTaskStore.migrate(db);
	const workerTaskStore = new WorkerTaskStore(db);
	workerTaskStoreHolder.store = workerTaskStore;
	const workerService = new WorkerService(workerTaskStore, {
		// Keep-alive window (user ruling 2026-11-11, spay code-handoff incident):
		// a live config getter so config changes apply without a restart
		// (config-file/API — no settings-UI control for this flag yet).
		keepAliveMinutes: () => {
			try { return config.all().general.workerKeepAliveMin; } catch { return undefined; }
		},
		// Confirmed-playbook pilot (design §4.1/§4.3): result ids ride the REAL
		// delivery, and the verified stable flow runs deterministically before
		// any model turn. Both gated on general.playbook.enabled (default off).
		registerDelivery: (task, text, meta) => {
			try {
				return playbookService.registerDelivery({
					runId: task.id,
					sourceConversation: task.source_conversation,
					createdBy: task.created_by,
					instruction: task.instruction,
					result: text,
					versionId: meta.versionId ?? null,
				})?.id ?? null;
			} catch (err) {
				console.warn("[playbook] delivery registration failed (delivery unaffected):", err instanceof Error ? err.message : String(err));
				return null;
			}
		},
		markDelivery: (deliveryId, ok) => {
			try {
				playbookService.markDelivery(deliveryId, ok);
			} catch (err) {
				console.warn("[playbook] delivery mark failed:", err instanceof Error ? err.message : String(err));
			}
		},
		playbookRun: async (task) => {
			if (!task.conversation_id) return null;
			const res = await playbookService.runPlaybook({
				conversationId: task.conversation_id,
				instruction: task.instruction,
				runId: task.id,
			});
			if (!res) return null;
			return { text: `${res.text}\n（本次复用已验收的对账摘要流程，输入为本次任务的真实数据工件）`, family: res.family, versionId: res.versionId };
		},
		// Context-management P2: land each finished worker as a searchable
		// knowledge entry (manual source → search_knowledge_base hit), so a
		// later "上次那个对账" resolves through retrieval, not guesswork. The
		// entry is NOT memory-tagged — it must not crowd the turn memory index;
		// the live summary lives in the conversation-context prefix instead.
		onSettled: (task, outcome) => {
			try {
				const instruction = task.instruction.replace(/\s+/g, " ").slice(0, 60);
				knowledge.upsertEntry({
					id: `worker-${task.id}`,
					title: `任务结果：${instruction}`,
					tags: JSON.stringify(["worker", "任务结果", "执行记录"]),
					content: `【对话任务执行记录】\n任务编号：worker:${task.id}\n来源会话：${task.sourceConversation}\n发起人：${task.createdBy}\n指令：${task.instruction}\n结果：${outcome}\n（详情可用 worker_task_detail 工具按编号查询）`,
				});
			} catch (err) {
				console.warn("[worker] result archival failed (delivery unaffected):", err instanceof Error ? err.message : err);
			}
		},
		open: (cid) => {
			history.ensureConversation(cid, "🛠 执行任务");
			return engine.getOrCreateSession(cid);
		},
		send: (agent, message, senderId, sourceConversation) => engine.send(agent, message, {
			actor: { senderId, channel: "scheduler", chatType: "single", memoryConversationId: sourceConversation },
			onPersist: (cid) => {
				const wc = mainWindow?.webContents;
				if (wc && !wc.isDestroyed()) wc.send("im:activity", cid);
			},
		}),
		// Same actor shape as send(): steer must pass the engine's live owner
		// and RBAC checks rather than mutating the Agent queue directly.
		steer: (cid, message, senderId, sourceConversation) => engine.steerConversation(cid, message, {
			senderId, channel: "scheduler", chatType: "single", memoryConversationId: sourceConversation,
		}),
		// Bounded side pass on the WORKER session (same model/thinking discipline
		// as the progress brief); fails safe to "continuation".
		classifyFollowUp: (session, runningInstruction, message, cid) =>
			engine.classifyWorkerFollowUp(session, runningInstruction, message, cid),
		push: (cid, text) => im.pushToConversation(cid, text, { kind: "worker-result" }),
		// Agent.abort() takes no options (preserveBackground is engine.abortSession
		// territory). A worker's background scripts belong to the turn being
		// cancelled, so the plain abort is the correct semantics here.
		abort: (session) => { try { session.abort(); } catch { /* abort is best-effort */ } },
		progress: (task, session) => createProgressNotifier({
			title: task.title,
			target: task.target,
			// CHAT cadence, not taskProgressMin: a worker task is ALWAYS born from a
			// chat dispatch (triage / follow-up), so the user is present and watching
			// (v0.2.171's own semantics). Field 2026-11-13: raising taskProgressMin to
			// 30 stretched chat-dispatched worker reporting to 30 too — exactly the
			// confusion the knob split exists to prevent. taskProgressMin stays for
			// the truly unattended runners: scheduled runs and work windows.
			intervalMin: config.all().general.longTaskProgressMin,
			// The side pass must be tracked against the WORKER conversation (task
			// is executed in its own conversation) — field 2026-11-10: passing the
			// TARGET (source chat) here attributed watchdog side-call liveness to
			// the source chat and resolved the thinking level from the source
			// chat's model override instead of the worker session's (PR #141's
			// 409-on-thinking-token root cause class).
			summarize: () => engine.progressBriefDetailed(session, task.conversationId),
			push: async (cid, text) => { await im.pushToConversation(cid, text, { kind: "worker-progress" }); },
			isRunning: () => true,
			log: (level, msg) => console.log(`[worker:progress] ${level} ${msg}`),
		}),
		maxConcurrent: 5,
		// Re-run context (field 2026-11-08): a respawned worker's instruction is
		// often a bare title + 「继续」. Find the matching work item — prefer a
		// title substring match, fall back to the newest non-terminal item of the
		// same source conversation — and hand the fresh worker its goal,
		// conditions and progress verbatim. The original run had accumulated that
		// context over half an hour; the re-run should not start from zero.
		taskContext: (sourceConversation, instruction) => {
			try {
				const store = workItemStore;
				if (!store) return null;
				const probe = instruction.replace(/继续$/, "").trim().slice(0, 40);
				const all = store.list().filter(it => it.origin_conversation === sourceConversation);
				const byTitle = all.find((it) => !["done", "cancelled"].includes(it.status) && it.title.includes(probe) && probe.length >= 6);
				const bySource = all
					.filter((it) => it.origin_conversation === sourceConversation && !["done", "cancelled"].includes(it.status))
					.sort((a, b) => b.updated_at - a.updated_at)[0];
				const item = byTitle ?? bySource;
				if (!item) return null;
				const parts = [
					`【任务目标（来自自主任务 ${item.id.slice(0, 8)}，重跑请接着做）】`,
					item.goal,
					item.conditions ? `\n【执行条件】\n${item.conditions}` : "",
					item.progress ? `\n【中断前的进展（供参考，请核实后继续）】\n${item.progress}` : "",
				].filter(Boolean);
				return parts.join("\n");
			} catch (err) {
				console.warn("[worker] task context lookup failed (retry continues without it):", err instanceof Error ? err.message : err);
				return null;
			}
		},
		// Source-conversation context (user ruling 2026-11-10): a freshly
		// dispatched worker must not be born blind — 「875055」/「这笔流水」 are
		// resolvable only against the chat that produced them. Bounded excerpt
		// from the SAME conversation (soft isolation: a group worker sees the
		// group stream every member already sees), read at execute time.
		sourceContext: (sourceConversation) => {
			try {
				// BOUNDED read (review 0bcb32c4 P2-2): the excerpt only ever looks
				// at the last ~24 rendered messages, so pulling a long-lived group
				// chat's whole history on every dispatch (and every retry) was a
				// needless full materialisation. 200 rows comfortably saturates the
				// window even after synthetic/forged rows are filtered out.
				const rows = history.listMessagesTail(sourceConversation, 200);
				return buildSourceContextExcerpt(rows);
			} catch (err) {
				console.warn("[worker] source context lookup failed (worker starts with instruction only):", err instanceof Error ? err.message : err);
				return null;
			}
		},
		// The worker's OWN last assistant turn — where a later-round A/B/C choice
		// lives (the result column keeps only the first-round outcome). Lets a
		// bare letter answer re-enter the cold worker that posed the choice.
		workerLastAssistant: (workerConversationId) => {
			try {
				// Bounded tail: the pending choice is the worker's most recent assistant
				// turn. 20 rows comfortably cover it even with intervening steer lines;
				// an extreme run of user-only rows simply yields null → safe foreground.
				const rows = history.listMessagesTail(workerConversationId, WORKER_LAST_ASSISTANT_TAIL);
				for (let i = rows.length - 1; i >= 0; i -= 1) {
					if (rows[i].role !== "assistant") continue;
					const c = rows[i].content;
					return typeof c === "string" ? c : "";
				}
				return null;
			} catch (err) {
				console.warn("[worker] last-assistant lookup failed (choice handoff disabled):", err instanceof Error ? err.message : err);
				return null;
			}
		},
	});
	workerService.start();
	engine.workerBridge = {
		spawn: (spec) => workerService.spawn(spec),
		inject: (cid, message, senderId) => workerService.inject(cid, message, senderId),
		cancelForEscape: (cid, senderId, note) => workerService.cancelForEscape(cid, senderId, note),
		keepAliveRemainingMs: (cid) => workerService.keepAliveRemainingMs(cid),
		sourceForConversation: (cid) => workerTaskStore.sourceForConversation(cid),
	};
	// Recovery + dispatch only after IM initialization and bridge installation.
	workService.start();

	// Background mining (autonomous work phase 2): off by default — admins opt
	// in via capabilities.autonomousMining. Checked hourly; fires per its
	// interval. On-demand mining (manage_work_items action=mine) is unaffected.
	let lastMiningRun = 0;
	// Single source for the app_meta key prefix (review P3-4): a second writer
	// must not silently fork the namespace.
	const MINING_META_PREFIX = "mining.";
	const setMiningMeta = (key: string, value: string | number): void => {
		try {
			db.prepare("INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(`${MINING_META_PREFIX}${key}`, String(value));
		} catch { /* health recording must never break mining */ }
	};
	workMiningTimer = setInterval(() => {
		const mining = config.all().capabilities.autonomousMining;
		// A disabled switch is itself health state: the settings page shows WHY
		// there are no proposals instead of the feature silently not existing.
		// (The tick itself runs hourly regardless; only MINING is gated.)
		setMiningMeta("lastTickAt", Date.now());
		if (!mining?.enabled) return;
		if (Date.now() - lastMiningRun < mining.intervalHours * 3_600_000) return;
		lastMiningRun = Date.now();
		void engine
			.mineRecentWork({ maxProposals: 2 })
			.then((r) => {
				// lastRunAt is written ONLY on settle, together with its counts —
				// writing it up front let a mid-mining exit leave a fresh timestamp
				// over LAST pass's numbers, i.e. health data that looked
				// self-consistent but was mismatched (review P2-2).
				setMiningMeta("lastRunAt", Date.now());
				setMiningMeta("lastMiningScanned", r.scanned);
				setMiningMeta("lastMiningProposals", r.proposals.length);
				setMiningMeta("lastMiningError", r.error || "");
				if (r.error) console.warn("[work] background mining failed:", r.error);
			})
			.catch((err) => {
				setMiningMeta("lastRunAt", Date.now());
				setMiningMeta("lastMiningError", (err as Error).message || String(err));
				console.warn("[work] background mining failed:", (err as Error).message);
			});
	}, 60 * 60_000);

	ipcMain.handle("work:miningStatus", () => {
		const read = (key: string): string | null => {
			const row = db.prepare("SELECT value FROM app_meta WHERE key = ?").get(`mining.${key}`) as { value: string } | undefined;
			return row?.value ?? null;
		};
		return {
			enabled: config.all().capabilities.autonomousMining?.enabled === true,
			intervalHours: config.all().capabilities.autonomousMining?.intervalHours ?? 4,
			lastTickAt: read("lastTickAt"),
			lastRunAt: read("lastRunAt"),
			lastMiningScanned: read("lastMiningScanned"),
			lastMiningProposals: read("lastMiningProposals"),
			lastMiningError: read("lastMiningError"),
			pendingProposals: engine.workItems?.list().filter((i) => i.status === "proposed").length ?? null,
		};
	});

	ipcMain.handle("server:port", () => port);
	const computerAction = async (event: Electron.IpcMainInvokeEvent, action: string) => {
		if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error("桌面控制只能由本应用设置页管理。");
		if (action === "install") return computer.startInstall();
		if (action === "connect") await computer.connect();
		else if (action === "disconnect") await computer.disconnect();
		else if (action !== "status") throw new Error("未知桌面管理动作。");
		return computer.status();
	};
	ipcMain.handle("computer:manage", computerAction);
	ipcMain.handle("computer:pickDriver", async event => {
		if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error("非法设置请求。");
		const result = await dialog.showOpenDialog(mainWindow, { title: "选择 Cua Driver 可执行文件", properties: ["openFile"] });
		return result.canceled ? null : result.filePaths[0] ?? null;
	});
	ipcMain.handle("config:get", () => config.all());
	/**
	 * Widget listener status for the settings page. `running` is the truth from
	 * THIS process (the listener either bound or it did not); `error` carries the
	 * reason when it did not, so a port collision with another profile is visible
	 * instead of sitting in main.log.
	 */
	ipcMain.handle("widget:status", () => withLanAddresses(widgetState));

	/**
	 * Connect to ONE MCP server and report its tools — the settings page's
	 * "test connection" button. Runs outside the engine's manager so a probe
	 * never pollutes the live tool cache; the probe's own transport is closed.
	 */
	ipcMain.handle("mcp:test", async (_e, server: unknown) => {
		const { createMcpManager } = await import("../src/engine/tools/mcp.js");
		const { normalizeMcpServer, stripMcpToolPrefix } = await import("../src/shared/mcp.js");
		// Validate the row as the user typed it (references preserved), then probe
		// with real resolution — a probe must behave like the live connection.
		const normalized = normalizeMcpServer(server, null);
		if (!normalized.ok) return { ok: false as const, error: normalized.reason, tools: [] };
		const manager = createMcpManager();
		try {
			const { report } = await manager.refresh({
				// A per-server switch that is off must not make the probe fail with no
				// reason: refresh() filters disabled entries, so the report would have
				// no matching row (review). The probe connects regardless — testing a
				// disabled row is exactly how you decide whether to enable it.
				all: () => ({
					capabilities: {
						mcp: { enabled: true, servers: [{ ...(server as Record<string, unknown>), enabled: true }] },
					},
				}),
			} as never);
			const entry = report.find((r) => r.name === normalized.value.name);
			const tools = entry?.ok
				? manager.tools().map((tool) => stripMcpToolPrefix(normalized.value.name, tool.name))
				: [];
			return { ok: entry?.ok ?? false, error: entry?.error, tools };
		} finally {
			await manager.dispose();
		}
	});
	/**
	 * Find a free port for this profile and persist it. Exposed as a button so a
	 * user can re-pick deterministically instead of waiting for a restart probe;
	 * the same allocation also runs automatically at startup.
	 */
	ipcMain.handle("widget:allocatePort", async () => {
		const { allocateWidgetPort } = await import("../src/widget/port-alloc.js");
		const w = config.all().widget;
		const alloc = await allocateWidgetPort(w.expose, w.port);
		if (alloc.changed) config.update({ widget: { port: alloc.port } });
		// The running listener keeps its OLD port until restart, so widgetState must
		// reflect that: reporting the new port as "running" would make the embed URL
		// in the UI point at a port nothing is listening on yet.
		widgetState = {
			...widgetState,
			// A live listener still owns the old port — say so instead of claiming the
			// new one is serving.
			running: widgetState.running,
			error: widgetState.running
				? `端口已改为 ${alloc.port}，重启应用后生效（当前仍监听 ${widgetState.port}）`
				: widgetState.error,
			reassignedFrom: alloc.changed ? w.port : widgetState.reassignedFrom,
		};
		const wc = mainWindow?.webContents;
		if (wc && !wc.isDestroyed()) wc.send("config:changed");
		return { port: alloc.port, changed: alloc.changed, reason: alloc.reason };
	});
	ipcMain.handle("browser:runtimeStatus", () => browserRuntime.getStatus());
	ipcMain.handle("browser:runtimeEnsure", async () => {
		// A disabled browser must never download. The settings card offers the
		// retry action inside the browser section; downloading only makes sense
		// while the capability is enabled (the runtime is also prefetched /
		// ensured automatically on enable and on first use).
		if (!config.all().browser.enabled) return browserRuntime.getStatus();
		const status = await browserRuntime.ensure({ force: true });
		publishBrowserRuntime(status);
		return status;
	});
	ipcMain.handle("config:set", async (_e, patch) => {
		const updated = config.update(patch);
		// Push to the renderer: a config written from IM (manage_access /
		// manage_settings) or an import must refresh an OPEN settings page, or
		// its stale draft silently overwrites the change on the next save
		// (field 2026-10-13: 「管理员完全访问」已在对话里打开，设置页仍显示未勾选).
		{
			const wc = mainWindow?.webContents;
			if (wc && !wc.isDestroyed()) wc.send("config:changed");
		}
		await computer.syncConfig();
		if (updated.browser.enabled) {
			void browserRuntime.ensure().catch(() => { /* status carries the error */ });
		}
		// Retention tweaked from the settings page / IM: re-apply immediately so a
		// shortened window takes effect without waiting for the next launch.
		pruneOneOffConversations();
		pruneOldMessages();
		applyAutostart(updated.general.autostart);
		await im.sync().catch((err) => console.error("[im] sync failed", err));
		engine.setRequestTimeoutMs((updated.general.requestTimeoutMin || 0) * 60_000);
		// Private-repo update feed auth: re-apply live so a token change reaches
		// the next check/download without a restart.
		setFeedAuthToken(updated.general.updateFeedToken);
		await engine.invalidate(); // prompt/skill/tool composition may have changed
		// The MCP server list lives in the same patch: connect/disconnect NOW
		// instead of waiting for a restart, or the settings page's "保存后自动
		// 重连" promise is false and a successful 测试连接 misleads (review P1).
		// change-gated internally, so a non-MCP save stays a cheap no-op.
		await engine.refreshMcpTools();
		return updated;
	});

	ipcMain.handle("tasks:list", () => history.listConversations());
	ipcMain.handle("tasks:messages", (_e, id: string) => history.listMessages(id));
	/**
	 * Incremental reload used after a reconnect / activity ping: only what the
	 * renderer has not seen yet.
	 *
	 * Why this exists: the renderer used to re-fetch the WHOLE conversation on
	 * every activity signal, which turns a reconnect on a long chat into a full
	 * re-transfer and re-render. `sinceTs` is the renderer's cursor (the newest
	 * `created_at` it holds); the reply carries the new cursor so a dropped
	 * connection can resume exactly where it stopped.
	 *
	 * `sinceTs` is exclusive. A tie at the same millisecond is possible, so the
	 * renderer merges by id — the caller must be idempotent (it is: ids are keys).
	 */
	ipcMain.handle("tasks:messagesSince", (_e, id: string, cursor: { createdAt: number; rowid: number } | undefined) => {
		// Composite (created_at, rowid) cursor: a ts-only cursor silently drops the
		// second of two messages that share a millisecond (user turn + instant reply).
		return history.listMessagesSinceCursor(id, cursor && cursor.createdAt >= 0 ? cursor : undefined, 500);
	});
	ipcMain.handle("tasks:delete", (_e, id: string) => {
		engine.dropSession(id);
		history.deleteConversation(id);
		return true;
	});

	ipcMain.handle("autostart:get", () => app.getLoginItemSettings().openAtLogin);
	ipcMain.handle("autostart:set", (_e, enabled: boolean) => {
		applyAutostart(enabled);
		config.update({ general: { autostart: enabled } });
		return app.getLoginItemSettings().openAtLogin;
	});

	// Auto-update: renderer pulls state on mount + receives live "update:event"
	// pushes; check/download/install are user-initiated (see updater.ts gate).
	ipcMain.handle("update:getState", () => getUpdateState());
	ipcMain.handle("update:check", async () => checkNow());
	ipcMain.handle("update:download", async () => downloadNow());
	ipcMain.handle("update:install", () => {
		quitAndInstall();
		return true;
	});

	// `im:simulate` drives the echo test channel from the local console (a
	// trusted-admin surface). The optional `actor` is forwarded as a
	// platform-verified sender so the console can exercise the full RBAC/admin
	// pipeline — test-channel only, never a production IM path.
	ipcMain.handle("im:simulate", async (_e, conversationId: string, text: string, actor?: InboundActor) =>
		im.simulate(conversationId, text, actor),
	);
	ipcMain.handle("im:channels", () => availableChannels());
	ipcMain.handle("im:channelStatuses", () => im.channelStatuses());

	ipcMain.handle("model:list", () => engine.availableModels());
	ipcMain.handle("model:test", async (_e, supplier: Supplier, modelId: string) => {
		const reply = await engine.testModelConnection(supplier, modelId);
		return { ok: true, reply };
	});
	// Effective image-input capability per model (override else base) — for the settings UI.
	ipcMain.handle("model:capabilities", (_e, supplier: Supplier) => {
		const out: Record<string, boolean> = {};
		for (const id of supplier.models) out[id] = engine.effectiveImageCapability(supplier.id, id);
		return out;
	});

	// ── Employee portability: export/import a whole employee (.pve package) ──
	ipcMain.handle("employee:export", async (_e, opts: ExportOptions = {}) => {
		const dialogOpts: Electron.SaveDialogOptions = {
			title: "导出虚拟员工",
			defaultPath: `employee-${activeProfile}.pve`,
			filters: [{ name: "虚拟员工包", extensions: ["pve"] }],
		};
		const result = mainWindow
			? await dialog.showSaveDialog(mainWindow, dialogOpts)
			: await dialog.showSaveDialog(dialogOpts);
		if (result.canceled || !result.filePath) return null;
		const buffer = await buildEmployeePackage(
			{ db, config, knowledge, skillsDir: userSkillsDir },
			{ ...opts, profileName: activeProfile, appVersion: app.getVersion() },
		);
		await writeFile(result.filePath, buffer);
		return { path: result.filePath, size: buffer.length, bytes: buffer.length };
	});
	ipcMain.handle("employee:import", async (_e, args: { mode: "new" | "overwrite"; profileName?: string }) => {
		const dialogOpts: Electron.OpenDialogOptions = {
			title: "导入虚拟员工",
			properties: ["openFile"],
			filters: [{ name: "虚拟员工包", extensions: ["pve"] }],
		};
		const pick = mainWindow
			? await dialog.showOpenDialog(mainWindow, dialogOpts)
			: await dialog.showOpenDialog(dialogOpts);
		if (pick.canceled || !pick.filePaths[0]) return { done: false, canceled: true };

		const buffer = await readFile(pick.filePaths[0]);

		if (args.mode === "new") {
			const name = (args.profileName ?? "").trim();
			if (!name || name === "default" || !/^[A-Za-z0-9_-]+$/.test(name)) {
				throw new Error("员工名无效（仅字母、数字、下划线、短横，且不能为 default）");
			}
			const dir = profileDir(name);
			await mkdir(dir, { recursive: true });
			await writeFile(pendingImportPath(dir), buffer);
			relaunchInto(name); // exits
			return { done: true, mode: "new", profileName: name };
		}

		// overwrite current employee
		const summary = await importEmployeePackage(
			buffer,
			{ db, config, knowledge, skillsDir: userSkillsDir },
			{ clearSkills: true },
		);
		await knowledge.reindex().catch((err) => console.warn("[main] post-import reindex failed:", err));
		// Restart so IM/scheduler/engine pick up the new config cleanly.
		setTimeout(() => {
			app.relaunch();
			app.exit(0);
		}, 400);
		return { done: true, mode: "overwrite", summary };
	});
	ipcMain.handle("model:import", async () => {
		const options: Electron.OpenDialogOptions = {
			title: "导入模型服务配置",
			properties: ["openFile"],
			filters: [{ name: "JSON", extensions: ["json"] }],
		};
		const result = mainWindow
			? await dialog.showOpenDialog(mainWindow, options)
			: await dialog.showOpenDialog(options);
		if (result.canceled || !result.filePaths[0]) return null;
		const parsed = JSON.parse(await readFile(result.filePaths[0], "utf8"));
		return normalizeModelConfig(parsed.model ?? parsed);
	});
	ipcMain.handle("model:export", async (_e, model: unknown) => {
		const normalized = normalizeModelConfig(model);
		const safe = {
			...normalized,
			suppliers: normalized.suppliers.map((supplier) => ({ ...supplier, apiKey: "" })),
		};
		const options: Electron.SaveDialogOptions = {
			title: "导出模型服务配置",
			defaultPath: "pi-model-providers.json",
			filters: [{ name: "JSON", extensions: ["json"] }],
		};
		const result = mainWindow
			? await dialog.showSaveDialog(mainWindow, options)
			: await dialog.showSaveDialog(options);
		if (result.canceled || !result.filePath) return false;
		await writeFile(result.filePath, JSON.stringify({ model: safe }, null, 2), "utf8");
		return true;
	});
	// Lightweight global-default switch: no invalidate (in-flight streams keep running).
	ipcMain.handle("model:setDefault", (_e, supplierId: string, modelId: string) => engine.setDefaultModel(supplierId, modelId));
	ipcMain.handle("model:setForConversation", (_e, conversationId: string, supplierId: string, modelId: string) => {
		// Empty both = "follow global default": clear the per-conversation pin.
		if (!supplierId && !modelId) {
			engine.clearConversationModel(conversationId);
		} else {
			engine.setConversationModel(conversationId, supplierId, modelId);
		}
		return true;
	});

	// ── Provider account login (auth.json-backed; tokens never leave the main process) ──
	// Login flow state is PUSHED to the renderer (AUTH_IPC.loginEvent carries the
	// full AuthLoginState snapshot, prompts included); the renderer answers via
	// AUTH_IPC.loginAnswer and aborts via AUTH_IPC.loginCancel. The bridge holds
	// no credentials — only display state.
	const authBridge: AuthLoginEventBridge = {
		onEvent: (state: AuthLoginState) => {
			const wc = mainWindow?.webContents;
			if (wc && !wc.isDestroyed()) wc.send(AUTH_IPC.loginEvent, state);
		},
	};
	onMainWindowClosed = () => engine.authLoginCancel();
	// Settings-page-only surface: reject events not originating from the main
	// window's top frame (same guard as computer:manage).
	const fromMainWindow = (event: Electron.IpcMainInvokeEvent): boolean =>
		!!mainWindow && event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame;
	const authFromSettings = (event: Electron.IpcMainInvokeEvent): void => {
		if (!fromMainWindow(event)) {
			throw new Error("账号登录只能由本应用设置页管理。");
		}
	};
	ipcMain.handle(AUTH_IPC.catalog, (e) => {
		authFromSettings(e);
		return engine.authCatalog();
	});
	ipcMain.handle(AUTH_IPC.login, (e, provider: string) => {
		authFromSettings(e);
		return engine.authLogin(provider, authBridge);
	});
	ipcMain.handle(AUTH_IPC.loginStatus, (e) => {
		authFromSettings(e);
		return engine.authLoginStatus();
	});
	ipcMain.handle(AUTH_IPC.loginAnswer, (e, promptId: string, value: string) => {
		authFromSettings(e);
		engine.authLoginAnswer(promptId, value);
		return true;
	});
	ipcMain.handle(AUTH_IPC.loginCancel, (e) => {
		authFromSettings(e);
		return engine.authLoginCancel();
	});
	ipcMain.handle(AUTH_IPC.logout, (e, provider: string) => {
		authFromSettings(e);
		return engine.authLogout(provider);
	});
	ipcMain.handle(AUTH_IPC.quota, (e, provider: string) => {
		authFromSettings(e);
		return engine.authQuota(provider);
	});
	//「打开授权页面」: https-only hand-off to the system browser (review H5) —
	// no in-app child window (setWindowOpenHandler denies), no other schemes.
	ipcMain.handle(AUTH_IPC.openExternal, (e, url: string) => {
		authFromSettings(e);
		let parsed: URL;
		try {
			parsed = new URL(String(url));
		} catch {
			throw new Error("无效的链接");
		}
		if (parsed.protocol !== "https:") throw new Error("仅允许打开 https 链接");
		return shell.openExternal(parsed.href);
	});

	// --- Prompt management (editable built-in rules + live preview) ---
	ipcMain.handle("prompt:preview", () => {
		const c = config.all();
		return buildSystemPrompt({
			name: c.identity.name,
			role: c.identity.role,
			duty: c.identity.duty,
			serviceHours: c.identity.serviceHours,
			kbEnabled: c.kb.enabled,
			learnEnabled: c.kb.learn.enabled,
			manageEnabled: c.kb.manage.enabled,
			researchEnabled: c.kb.research.enabled,
			browserEnabled: c.browser.enabled,
			schedulerEnabled: c.scheduler.enabled,
			documentsEnabled: c.documents.enabled,
			filesystemEnabled: c.filesystem.enabled,
			reportsEnabled: c.reports.enabled,
			downloadsEnabled: c.downloads.enabled,
			rules: c.prompt.rules,
			extra: c.prompt.extra,
		});
	});
	ipcMain.handle("prompt:defaults", () => {
		const c = config.all();
		return defaultCoreRules({
			kbEnabled: c.kb.enabled,
			learnEnabled: c.kb.learn.enabled,
			manageEnabled: c.kb.manage.enabled,
			researchEnabled: c.kb.research.enabled,
			browserEnabled: c.browser.enabled,
			schedulerEnabled: c.scheduler.enabled,
			documentsEnabled: c.documents.enabled,
			filesystemEnabled: c.filesystem.enabled,
			reportsEnabled: c.reports.enabled,
			downloadsEnabled: c.downloads.enabled,
		});
	});

	// --- Scheduled-task management (settings UI) ---
	ipcMain.handle("tasks:schedList", () => scheduler.list());
	// Autonomous tasks (settings UI): the store orders by updated_at DESC.
	// Projected to the view fields the renderer shows (review L1) — answer /
	// conditions / lessons stay on the main-process side.
	ipcMain.handle("tasks:workList", () => (engine.workItems?.list() ?? []).map(({ id, title, goal, conditions, status, progress, question, next_check_at, remind_count, created_by, created_at, updated_at }) =>
		({ id, title, goal, conditions, status, progress, question, next_check_at, remind_count, created_by, created_at, updated_at })));
	ipcMain.handle("tasks:schedDelete", (_e, id: string) => {
		scheduler.delete(id);
		return true;
	});
	// Delete a TERMINAL autonomous task (done/cancelled) from the settings list.
	// The store enforces the terminal guard: a live item returns undefined and
	// the renderer surfaces the refusal. No recycle bin — the row is history.
	// Store-missing / not-found / live-refusal are DISTINCT conditions (review
	// P2-2: one shared message made "系统坏了" indistinguishable from "这是活任务").
	ipcMain.handle("tasks:workDelete", (_e, id: string) => {
		const store = engine.workItems;
		if (!store) return { ok: false, error: "自主任务存储不可用" };
		try {
			const row = store.get(id);
			if (!row) return { ok: false, error: "任务不存在（可能已被删除）" };
			if (row.status !== "done" && row.status !== "cancelled") return { ok: false, error: "只能删除已完成/已取消的任务（进行中的任务请先取消）" };
			store.delete(id);
			return { ok: true };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	});
	ipcMain.handle("tasks:schedSilent", (_e, id: string, silent: boolean) => {
		scheduler.update(id, { silent });
		return true;
	});
	ipcMain.handle("tasks:schedToggle", (_e, id: string, enabled: boolean) => {
		scheduler.setEnabled(id, enabled);
		return true;
	});
	// Edit a scheduled task's content (title/prompt/cron/autonomous) — the
	// settings UI could only toggle/delete before, so a wrong prompt meant
	// delete-and-recreate (field 2026-10-17). cron is validated + next_run
	// recomputed by the store; autonomous-only fields are ignored otherwise.
	ipcMain.handle("tasks:schedEdit", async (_e, id: string, patch: { title?: string; prompt?: string; cron?: string; autonomous?: boolean; silent?: boolean }) => {
		try {
			if (patch.cron !== undefined) scheduler.validateCron(patch.cron);
			const row = scheduler.update(id, patch);
			return row ? { ok: true, nextRunAt: row.next_run_at } : { ok: false, error: "任务不存在" };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	});
	// Autonomous-work actions from the settings UI (pause/resume/cancel + edit
	// goal/conditions). Admin identity is enforced by the caller (renderer only
	// exposes these to admins); the store guards terminal states.
	ipcMain.handle("tasks:workAct", (_e, id: string, action: "pause" | "resume" | "cancel") => {
		const store = engine.workItems;
		if (!store) return { ok: false, error: "自主任务存储不可用" };
		try {
			if (action === "pause") return { ok: Boolean(store.pause(id, "管理员在设置页暂停")), status: store.get(id)?.status };
			if (action === "resume") return { ok: Boolean(store.resume(id)), status: store.get(id)?.status };
			const ok = Boolean(store.cancel(id));
			// Review P2-2 (2026-11-06): the turn may already be over while its
			// background script keeps running (work.ts explicitly allows "write
			// results to files, harvest next window"). abortSession never fires in
			// that shape, so the per-window cascade cannot reach it — reclaim here.
			if (ok) {
				const reclaimed = stopBackgroundProcesses(config, `work:${id}`);
				if (reclaimed.length > 0) {
					console.log(`[main] cancel reclaim: ${reclaimed.length} background process(es) killed for work:${id}: ${reclaimed.map((c) => `${c.sessionId}(pid=${c.pid ?? "?"})`).join(", ")}`);
				}
			}
			return { ok, status: store.get(id)?.status };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	});
	// Edit an autonomous work item's goal/conditions (non-running states only —
	// pause first via tasks:workAct, matching the IM tool's own guard).
	ipcMain.handle("tasks:workEdit", (_e, id: string, patch: { goal?: string; conditions?: string }) => {
		const store = engine.workItems;
		if (!store) return { ok: false, error: "自主任务存储不可用" };
		try {
			const row = store.get(id);
			if (row && (row.status === "done" || row.status === "cancelled")) return { ok: false, error: "已结束的任务不能编辑" };
			let ok = false;
			if (patch.goal !== undefined) ok = Boolean(store.setField(id, "goal", patch.goal)) || ok;
			if (patch.conditions !== undefined) ok = Boolean(store.setField(id, "conditions", patch.conditions)) || ok;
			return { ok, status: store.get(id)?.status };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	});

	// --- Report / artifact center ---
	ipcMain.handle("reports:test", async () => reportService.testTarget());
	ipcMain.handle("reports:testGitee", async () => reportService.testGitee());
	ipcMain.handle("reports:testOss", async () => reportService.testOss());
	ipcMain.handle("reports:list", () => reportService.listArtifacts());
	ipcMain.handle("reports:get", (_e, id: string) => reportService.getArtifact(id) ?? null);
	ipcMain.handle("reports:runs", (_e, artifactId: string) => reportService.listRuns(artifactId));
	ipcMain.handle("reports:body", (_e, runId: string) => reportService.runBody(runId) ?? null);
	ipcMain.handle("reports:url", (_e, runId: string) => reportService.runUrl(runId));
	ipcMain.handle("reports:republish", async (_e, runId: string) => reportService.republish(runId));
	ipcMain.handle("reports:delete", (_e, id: string) => {
		reportService.deleteArtifact(id);
		return true;
	});

	// --- Knowledge base ---
	ipcMain.handle("kb:status", () => ({ fts: knowledge.isFtsEnabled(), chunks: knowledge.count() }));
	ipcMain.handle("kb:listEntries", (_e, includeArchived?: boolean) =>
		knowledge.listEntries(includeArchived ? { includeArchived: true } : {}));
	ipcMain.handle("kb:upsertEntry", (_e, entry: { id?: string; title: string; tags: string; content: string }) =>
		knowledge.upsertEntry(entry));
	ipcMain.handle("kb:deleteEntry", (_e, id: string) => {
		knowledge.deleteEntry(id);
		return true;
	});
	ipcMain.handle("kb:archiveEntry", (_e, id: string) => {
		knowledge.archiveEntry(id);
		return true;
	});
	ipcMain.handle("kb:restoreEntry", (_e, id: string) => {
		knowledge.restoreEntry(id);
		return true;
	});
	ipcMain.handle("kb:listDocs", () => knowledge.listDocs());
	ipcMain.handle("kb:deleteDoc", (_e, id: string) => {
		knowledge.deleteDoc(id);
		return true;
	});
	ipcMain.handle("kb:search", async (_e, query: string) => knowledge.search(query));
	ipcMain.handle("kb:vectorStatus", () => knowledge.vectorStatus());
	ipcMain.handle("kb:reindex", async () => knowledge.reindex());
	ipcMain.handle("kb:testEmbedding", async (_e, input: { baseUrl: string; apiKey: string; model: string }) =>
		knowledge.testEmbedding(input),
	);
	ipcMain.handle("kb:testExternal", async (_e, cfg: ExternalProviderConfig) =>
		knowledge.testExternal(cfg),
	);
	ipcMain.handle("kb:externalDatasets", (_e, cfg: ExternalProviderConfig) =>
		knowledge.listExternalDatasets(cfg),
	);
	ipcMain.handle("kb:consolidate", async () => knowledge.consolidate());
	ipcMain.handle("kb:researchGaps", async () => knowledge.researchGaps());
	ipcMain.handle("kb:learnStatus", () => knowledge.learnStatus());
	ipcMain.handle("kb:listGaps", (_e, limit?: number) => knowledge.listGaps(limit));
	ipcMain.handle("kb:resolveGap", (_e, query: string) => {
		knowledge.resolveGap(query);
		return true;
	});
	ipcMain.handle("kb:approveEntry", (_e, id: string) => {
		knowledge.approveEntry(id);
		return true;
	});
	ipcMain.handle("kb:import", async () => {
		const open = mainWindow
			? await dialog.showOpenDialog(mainWindow, {
					title: "导入知识库文档",
					properties: ["openFile", "multiSelections"],
					filters: [{ name: "文档", extensions: ["txt", "md", "markdown", "pdf", "docx", "xlsx", "xls", "html", "htm"] }],
				})
			: await dialog.showOpenDialog({
					title: "导入知识库文档",
					properties: ["openFile", "multiSelections"],
					filters: [{ name: "文档", extensions: ["txt", "md", "markdown", "pdf", "docx", "xlsx", "xls", "html", "htm"] }],
				});
		if (open.canceled || !open.filePaths.length) return { imported: 0, errors: [] as string[] };
		const errors: string[] = [];
		let imported = 0;
		for (const file of open.filePaths) {
			try {
				const name = path.basename(file);
				const chunks = await knowledge.importDocument(file, name);
				imported += chunks;
			} catch (err) {
				errors.push(`${path.basename(file)}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		await engine.invalidate();
		return { imported, errors };
	});

	// --- Document resources (catalog of deliverable docs for integration partners) ---
	ipcMain.handle("documents:list", () => documents.list());
	ipcMain.handle("documents:add", async (_e, input) => {
		const r = documents.add(input);
		await engine.invalidate();
		return r;
	});
	ipcMain.handle("documents:update", async (_e, id: string, patch) => {
		const r = documents.update(id, patch);
		await engine.invalidate();
		return r ?? null;
	});
	ipcMain.handle("documents:delete", async (_e, id: string) => {
		documents.delete(id);
		await engine.invalidate();
		return true;
	});
	ipcMain.handle("documents:dir", () => documents.dir());

	// Native folder picker for the filesystem allowed-dirs whitelist (renderer).
	ipcMain.handle("filesystem:pickDir", async () => {
		const opts: import("electron").OpenDialogOptions = {
			title: "选择允许访问的目录",
			properties: ["openDirectory"],
		};
		const open = mainWindow ? await dialog.showOpenDialog(mainWindow, opts) : await dialog.showOpenDialog(opts);
		return open.canceled || !open.filePaths.length ? null : open.filePaths[0];
	});
	// Upload file(s) → copy into the documents dir → create kind=file resources.
	// `meta` carries the shared metadata (name applies only when a single file is picked).
	ipcMain.handle("documents:upload", async (_e, meta?: { name?: string; partners?: string[]; scenario?: string; description?: string; tags?: string[] }) => {
		const opts: import("electron").OpenDialogOptions = {
			title: "上传文档资源",
			properties: ["openFile", "multiSelections"],
			filters: [{ name: "文档", extensions: ["pdf", "doc", "docx", "xls", "xlsx", "md", "txt", "png", "jpg", "jpeg", "zip"] }],
		};
		const open = mainWindow ? await dialog.showOpenDialog(mainWindow, opts) : await dialog.showOpenDialog(opts);
		if (open.canceled || !open.filePaths.length) return { created: 0, ids: [] as string[] };
		await mkdir(documents.dir(), { recursive: true }).catch(() => {});
		const ids: string[] = [];
		for (const file of open.filePaths) {
			const base = path.basename(file);
			let dest = path.join(documents.dir(), base);
			if (existsSync(dest)) {
				const ext = path.extname(base);
				const stem = base.slice(0, base.length - ext.length);
				dest = path.join(documents.dir(), `${stem}-${Date.now()}${ext}`);
			}
			await copyFile(file, dest);
			const r = documents.add({
				name: open.filePaths.length === 1 && meta?.name?.trim() ? meta.name.trim() : base,
				kind: "file",
				filePath: dest,
				partners: meta?.partners,
				scenario: meta?.scenario,
				description: meta?.description,
				tags: meta?.tags,
			});
			ids.push(r.id);
		}
		await engine.invalidate();
		return { created: ids.length, ids };
	});

	ipcMain.handle("kb:externalList", (_e, providerId: string) =>
		knowledge.listExternalDocuments(providerId),
	);
	ipcMain.handle("kb:externalParse", (_e, providerId: string, documentId?: string) =>
		knowledge.parseExternal(providerId, documentId),
	);
	ipcMain.handle("kb:externalUpload", async (_e, providerId: string) => {
		const open = mainWindow
			? await dialog.showOpenDialog(mainWindow, {
					title: "上传文档到外接知识库",
					properties: ["openFile"],
				})
			: await dialog.showOpenDialog({
					title: "上传文档到外接知识库",
					properties: ["openFile"],
				});
		if (open.canceled || !open.filePaths.length) {
			return { ok: false, documentIds: [] as string[], parsed: false, canceled: true };
		}
		const file = open.filePaths[0];
		return knowledge.uploadToExternal(providerId, file, path.basename(file));
	});

	// --- Skills ---
	ipcMain.handle("skills:list", async () => {
		const { info } = await engine.listSkills();
		return info; // already carries enabled (false ⇒ in config.skills.disabled)
	});
	ipcMain.handle("skills:refresh", async () => {
		await engine.invalidate();
		return true;
	});
	ipcMain.handle("skills:setEnabled", async (_e, name: string, enabled: boolean) => {
		const cur = new Set(config.all().skills?.disabled ?? []);
		if (enabled) cur.delete(name);
		else cur.add(name);
		config.update({ skills: { disabled: [...cur] } });
		await engine.invalidate();
		return true;
	});
	ipcMain.handle("skills:import", async () => {
		const open = mainWindow
			? await dialog.showOpenDialog(mainWindow, {
					title: "导入 Skill（SKILL.md / 目录 / zip）",
					properties: ["openFile", "openDirectory", "multiSelections"],
					filters: [
						{ name: "Skill", extensions: ["md", "zip"] },
						{ name: "Markdown", extensions: ["md"] },
						{ name: "Zip", extensions: ["zip"] },
					],
				})
			: await dialog.showOpenDialog({
					title: "导入 Skill（SKILL.md / 目录 / zip）",
					properties: ["openFile", "openDirectory", "multiSelections"],
					filters: [
						{ name: "Skill", extensions: ["md", "zip"] },
						{ name: "Markdown", extensions: ["md"] },
						{ name: "Zip", extensions: ["zip"] },
					],
				});
		if (open.canceled || !open.filePaths.length) return { imported: 0, skipped: 0, errors: [] as string[] };
		const errors: string[] = [];
		let imported = 0;
		let skipped = 0;
		let canceledAll = false;
		// Ask once per conflicting skill: overwrite / skip this one / cancel the
		// remaining imports. "取消" aborts the whole loop so no further prompts appear.
		const confirmOverwrite = async (name: string): Promise<"overwrite" | "skip" | "cancel"> => {
			const opts: Electron.MessageBoxOptions = {
				type: "question",
				title: "技能已存在",
				message: `已存在同名技能「${name}」，是否覆盖？`,
				detail: "覆盖将删除原有技能的全部文件。",
				buttons: ["覆盖", "跳过", "取消剩余导入"],
				defaultId: 0,
				cancelId: 2,
				noLink: true,
			};
			const { response } = mainWindow
				? await dialog.showMessageBox(mainWindow, opts)
				: await dialog.showMessageBox(opts);
			if (response === 0) return "overwrite";
			if (response === 1) return "skip";
			return "cancel";
		};
		await mkdir(userSkillsDir, { recursive: true }).catch(() => {});
		for (const selected of open.filePaths) {
			if (canceledAll) break;
			try {
				const stat = await import("node:fs/promises").then((fs) => fs.stat(selected));
				if (stat.isDirectory()) {
					// Copy the whole skill directory, then validate it contains SKILL.md
					// before counting as imported — otherwise it silently disappears from
					// the skill list (the loader only finds SKILL.md / root .md).
					const name = path.basename(selected);
					const dest = path.join(userSkillsDir, name);
					if (!existsSync(path.join(selected, "SKILL.md"))) {
						errors.push(`${name}: 目录内缺少 SKILL.md，已跳过`);
						continue;
					}
					if (existsSync(dest)) {
						const choice = await confirmOverwrite(name);
						if (choice === "cancel") {
							canceledAll = true;
							continue;
						}
						if (choice === "skip") {
							skipped++;
							continue;
						}
					}
					await rm(dest, { recursive: true, force: true });
					await mkdir(dest, { recursive: true });
					await copyTree(selected, dest);
					imported++;
				} else if (selected.toLowerCase().endsWith(".zip")) {
					const result = await importSkillZip(selected, userSkillsDir, confirmOverwrite);
					if (result.ok) {
						if (result.canceled) canceledAll = true;
						else if (result.skipped) skipped++;
						else imported++;
					} else errors.push(`${path.basename(selected)}: ${result.error}`);
				} else if (selected.toLowerCase().endsWith(".md")) {
					const name = path.basename(selected);
					const dest = path.join(userSkillsDir, name);
					if (existsSync(dest)) {
						const choice = await confirmOverwrite(name);
						if (choice === "cancel") {
							canceledAll = true;
							continue;
						}
						if (choice === "skip") {
							skipped++;
							continue;
						}
					}
					await copyFile(selected, dest);
					imported++;
				} else {
					errors.push(`${path.basename(selected)}: 仅支持 .md 文件、含 SKILL.md 的目录或 zip`);
				}
			} catch (err) {
				errors.push(`${path.basename(selected)}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		await engine.invalidate();
		return { imported, skipped, errors };
	});
	ipcMain.handle("skills:delete", async (_e, filePath: string) => {
		// Containment check via canonical paths — a string prefix check could be
		// fooled by a sibling dir sharing the userSkillsDir prefix.
		const resolved = path.resolve(filePath);
		const userDir = path.resolve(userSkillsDir);
		if (resolved !== userDir && !resolved.startsWith(userDir + path.sep)) return false;
		await rm(filePath, { force: true }).catch(() => {});
		const dir = path.dirname(filePath);
		const dirResolved = path.resolve(dir);
		if (dirResolved.startsWith(userDir + path.sep) && dirResolved !== userDir) {
			await rm(dir, { recursive: true, force: true }).catch(() => {});
		}
		await engine.invalidate();
		return true;
	});

	// Periodic knowledge consolidation (auto-learn memory). Re-reads config each tick
	// so enabling/disabling or changing the interval takes effect without a restart.
	let consolidateTimer: ReturnType<typeof setInterval> | null = null;
	let lastRecallDecayAt = 0;
	const tickConsolidation = () => {
		try {
			const status = knowledge.learnStatus();
			const intervalMs = Math.max(1, status.intervalMinutes) * 60_000;

			// Recall-decay housekeeping (user ruling 2026-11-24): archive zero-recall
			// cold entries, then hard-delete long-archived cold ones. Independent of
			// the LLM consolidation gate — it is pure SQL and must still run when
			// auto-learn/consolidation is off. Throttled to the same tick cadence.
			const autoSediment = config.all().kb.autoSediment;
			if (autoSediment?.enabled && Date.now() - lastRecallDecayAt >= intervalMs) {
				lastRecallDecayAt = Date.now();
				try {
					const { archived, deleted } = knowledge.applyRecallDecay();
					if (archived.length || deleted.length) {
						console.warn(`[knowledge] recall-decay archived=${archived.length} deleted=${deleted.length}`);
					}
				} catch (err) {
					console.warn("[knowledge] recall-decay sweep failed:", (err as Error).message);
				}
			}

			// Periodic memory consolidation (merge / archive / generalize).
			if (status.learnEnabled && status.consolidateEnabled && Date.now() - status.consolidatedAt >= intervalMs) {
				knowledge
					.consolidate()
					.catch((err) =>
						console.warn("[knowledge] scheduled consolidate failed:", (err as Error).message),
					);
			}

			// Gap-driven auto-research: distill recurring KB misses into pending
			// entries. Throttled on the same cadence; runs independently of
			// consolidation so it works even when consolidation is off.
			if (status.researchEnabled && status.gapCount > 0 && Date.now() - status.researchedAt >= intervalMs) {
				knowledge
					.researchGaps()
					.catch((err) =>
						console.warn("[knowledge] scheduled research failed:", (err as Error).message),
					);
			}
		} catch (err) {
			console.warn("[knowledge] consolidate tick failed:", (err as Error).message);
		}
	};
	consolidateTimer = setInterval(tickConsolidation, 60_000);
	app.on("will-quit", () => {
		if (consolidateTimer) clearInterval(consolidateTimer);
		disposeShellCommands(config);
		scheduler.stop();
		stopUpdater();
		// Ordinary quits are best-effort. The update path awaits browser/IM/HTTP
		// cleanup explicitly in prepareToInstall BEFORE electron-updater spawns NSIS.
		void browser.close();
		void computer.close();
	});

	createWindow();
	if (durableStartupFailed && mainWindow) {
		void dialog.showMessageBox(mainWindow, {
			type: "warning", title: "任务恢复内核未启动",
			message: "本次启动已回退旧执行内核，当前不具备崩溃或升级后的任务恢复能力。",
			detail: "普通消息仍可处理。请查看 logs/main.log 中的 [durable] 初始化错误，排除故障后重启应用以重新启用任务恢复。",
			buttons: ["知道了"],
		}).catch((err) => console.warn("[durable] startup warning failed", err));
	}
	// Auto-updater hooks the main window so state changes can be pushed to the
	// renderer. No-op in dev / macOS (packaged Windows-only); setState still
	// pushes an "idle" so the UI shows the current version without update buttons.
	if (mainWindow) {
		setupAutoUpdater(mainWindow);
		// Private-repo update feed auth: initial token from persisted config.
		setFeedAuthToken(config.all().general.updateFeedToken);
	}
	// Unattended auto-update wiring: re-read config + engine idle on each use
	// so toggling the setting takes effect without a restart. Legacy tri-state:
	// boolean true / "full" → full unattended; "download_only" → check+download
	// but park at ready (install only on explicit admin request); false / "off".
	const updateMode = () => {
		const v = config.all().general.autoUpdate;
		return v === "download_only" ? "download_only" : v === true || v === "full" ? "full" : "off";
	};
	const firstAdminId = () => config.all().security.adminStaffIds[0];
	// The egress gate's presigned-URL allowlist must include the host THIS
	// deployment publishes report links on: reports.oss.endpoint is configurable
	// (custom CNAME / CDN / self-hosted), and a hard-coded cloud-domain list
	// redacted every report link on such a box (v0.2.175).
	const syncReportHosts = () => {
		const oss = config.all().reports.oss;
		setConfiguredReportHosts([oss.endpoint, oss.region ? `${oss.bucket}.${oss.region}.aliyuncs.com` : ""].filter(Boolean));
	};
	syncReportHosts();

	/** Any task still owing its user a result: queued/running workers or a
	 * non-terminal work item. Used ONLY by the update gate — the watchdog and
	 * other liveness checks keep asking the narrower "is the model busy now". */
	const hasUnfinishedTasks = (): boolean => {
		try {
			if (workerTaskStoreHolder.store?.hasActive()) return true;
			if (workItemStore?.hasOpen()) return true;
		} catch (err) {
			// A storage hiccup must not wedge updates forever.
			console.warn("[updater] task-busy probe failed, treating as idle:", (err as Error).message);
			return false;
		}
		return false;
	};
	setupUnattended({
		enabled: () => updateMode() !== "off",
		installBlocked: () => updateMode() === "download_only",
		notifyReady: (version, manualUrl) => {
			// IM admins, not the console: this fires on headless servers where the
			// UI is never opened. Push once per download to the first admin's 1:1.
			const admin = firstAdminId();
			if (!admin) return;
			void im.pushToConversation(
				`dt:${admin}`,
				`🔔 新版本 v${version} 已下载完成。本机为「仅下载」更新模式，不会自动安装——请回复「确认更新到最新版」安装，或手动下载：${manualUrl}`,
			).catch(() => {});
		},
		// An unattended restart must wait for TASKS to finish, not merely for the
		// model to look quiet. `engine.isIdle()` answers "is a turn in flight right
		// now", which is TRUE between two submissions of the same worker and TRUE
		// for a task that is queued but not yet started — exactly the gap where a
		// restart killed a worker in its final stage on the box (2026-11-07: the
		// group had been told 「报告已生成完毕，待读取并呈现」 and then got nothing).
		//
		// Field mistake worth remembering: that particular restart was a MANUAL
		// silent install (`/S`), which this gate cannot stop. The gate protects
		// the automatic path; the operator path still needs a human to wait.
		isIdle: () => engine.isIdle() && !hasUnfinishedTasks(),
		beginDrain: () => im.setDraining(true),
		endDrain: () => im.setDraining(false),
		prepareToInstall: async () => {
			// electron-updater spawns NSIS before app.quit(). Release every process /
			// listener that can keep the old app tree alive before calling it.
			//
			// The sequence lives in electron/install-cleanup.ts so it is driven by
			// tests; every async step there is individually bounded and can never
			// fail the install (v0.2.172). Before that, the steps ran unbounded in
			// sequence under ONE 10s ceiling while the durable close alone was
			// allowed 8s — a box with live IM sockets, a Playwright page and running
			// task windows blew the ceiling, the install aborted with
			// 「安装前清理超过 10 秒」, and that abort was counted as a failure.
			await runInstallTeardown({
				stopWork: () => stopWork(),
				// Durable host BEFORE the DB closes: close() waits for running task
				// code to return and writes the final checkpoint, so an upgrade is a
				// graceful stop (resumable, not counted as a crash). Partial progress
				// is already committed, so abandoning a wedged close loses nothing.
				closeDurable: durableHost ? () => durableHost?.close() : undefined,
				stopScheduler: () => scheduler.stop(),
				disposeShell: () => disposeShellCommands(config),
				stopIm: () => im.stopAll(),
				closeBrowser: () => browser.close(),
				closeComputer: () => computer.close(),
				closeHttp: () => new Promise<void>((resolve) => {
					if (!httpServer.listening) return resolve();
					httpServer.close(() => resolve());
					// Node ≥18: close keep-alive connections so close() cannot hang.
					httpServer.closeAllConnections?.();
				}),
			});
			// Close the SQLite handle LAST so the better-sqlite3 .node addon is
			// unmapped from the process before NSIS overwrites resources/native.
			// An open handle keeps the DB + WAL locked (stalls the installer) and
			// keeps the addon mapped (a mid-overwrite require is the file-race that
			// surfaces as spurious "NODE_MODULE_VERSION" ABI errors).
			closeDatabase(db);
		},
	});
	// Push IM activity to the renderer so the task list refreshes live (the
	// renderer otherwise never learns about asynchronously-stored IM messages).
	im.setOnActivity((conversationId: string) => {
		const wc = mainWindow?.webContents;
		if (wc && !wc.isDestroyed()) wc.send("im:activity", conversationId);
	});
	app.on("activate", () => {
		if (BrowserWindow.getAllWindows().length === 0) createWindow();
	});
}

app.whenReady().then(() => {
	main().catch((err) => {
		console.error("[main] fatal", err);
		app.quit();
	});
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});
