/**
 * Widget launcher must YIELD while the panel is open.
 *
 * Field report (2026-11-15): with the panel enlarged/dragged (free windowing,
 * v0.2.234) the panel's send row lands on the launcher's fixed anchor
 * (right:24/bottom:24) and the two overlap — the ETC-branded launcher button
 * sat on top of the send button. Fix: `open()` hides the launcher (it is
 * redundant while the panel is open — the panel's header button closes it),
 * `close()` brings it back. Same interaction model as the Aliyun console the
 * widget was modelled on.
 *
 * Pinned properties (behaviour, through the SERVED loader script):
 *   1. boot: launcher visible, panel hidden;
 *   2. open: panel visible AND launcher hidden — nothing else can overlap;
 *   3. close (header button): panel hidden, launcher visible again;
 *   4. re-open: idempotent, launcher stays hidden, no stuck states;
 *   5. the standalone page channel has no launcher at all (nothing to overlap).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "widget-launcher-"));
const bundle = join(dir, "l.mjs");
await build({
	stdin: {
		contents: `export { renderWidgetPage, renderWidgetLoader } from "./src/widget/widget-assets.ts";`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: bundle,
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	logLevel: "silent",
});
const { renderWidgetPage, renderWidgetLoader } = await import(pathToFileURL(bundle).href);

class El {
	constructor(tag) {
		this.tagName = String(tag).toUpperCase();
		this.children = [];
		this.parentNode = null;
		this.id = "";
		this._text = "";
		this._classes = new Set();
		this.style = {};
		this._attrs = new Map();
		this._listeners = new Map();
		this.scrollTop = 0;
		this.scrollHeight = 0;
		this._inner = "";
	}
	// className and classList are the SAME state, exactly like a real browser —
	// the panel boots via `className = "panel hidden"` (a string assignment) and
	// is toggled via classList; a stub where those diverge would assert fiction.
	get className() {
		return [...this._classes].join(" ");
	}
	set className(v) {
		this._classes = new Set(String(v ?? "").split(/\s+/).filter(Boolean));
	}
	get classList() {
		const self = this;
		return {
			add: (...c) => c.forEach((x) => self._classes.add(x)),
			remove: (...c) => c.forEach((x) => self._classes.delete(x)),
			contains: (c) => self._classes.has(c),
			toggle: (c, force) => {
				const want = force === undefined ? !self._classes.has(c) : force;
				if (want) self._classes.add(c);
				else self._classes.delete(c);
				return want;
			},
		};
	}
	get textContent() {
		return this._text + this.children.map((c) => c.textContent).join("");
	}
	set textContent(v) {
		this._text = String(v ?? "");
		this.children = [];
	}
	get value() {
		return this._value ?? "";
	}
	set value(v) {
		this._value = String(v ?? "");
	}
	appendChild(child) {
		child.parentNode = this;
		this.children.push(child);
		return child;
	}
	remove() {
		if (!this.parentNode) return;
		const i = this.parentNode.children.indexOf(this);
		if (i >= 0) this.parentNode.children.splice(i, 1);
		this.parentNode = null;
	}
	setAttribute(k, v) {
		this._attrs.set(String(k), String(v));
	}
	getAttribute(k) {
		return this._attrs.has(String(k)) ? this._attrs.get(String(k)) : null;
	}
	addEventListener(type, fn) {
		if (!this._listeners.has(type)) this._listeners.set(type, []);
		this._listeners.get(type).push(fn);
	}
	/** Fire a listener the way a browser would. */
	fire(type, ev = {}) {
		for (const fn of this._listeners.get(type) ?? []) fn(ev);
	}
	focus() {}
	querySelector(sel) {
		return this._find(sel);
	}
	querySelectorAll(sel) {
		const out = [];
		const walk = (node) => {
			for (const c of node.children ?? []) {
				if (matches(c, sel)) out.push(c);
				walk(c);
			}
		};
		walk(this);
		return out;
	}
	_find(sel) {
		let found = null;
		const walk = (node) => {
			for (const c of node.children ?? []) {
				if (found) return;
				if (matches(c, sel)) {
					found = c;
					return;
				}
				walk(c);
			}
		};
		walk(this);
		return found;
}
_setInner(v) {
		this._inner = String(v);
		this.children = [];
		// The floating panel builds its chrome via innerHTML. A browser parses it
		// into real nodes; the stub must too, otherwise panel.querySelector(".head
		// button") is null and the shipped wiring cannot be exercised.
		if (this._inner.includes('class="head"')) {
			const head = new El("div");
			head.className = "head";
			const title = new El("span");
			title.className = "t";
			head.appendChild(title);
			const closeBtn = new El("button");
			head.appendChild(closeBtn);
			this.appendChild(head);
			const body = new El("div");
			body.className = "body";
			for (const cls of ["hero", "chips", "msgs"]) {
				const d = new El("div");
				d.className = cls;
				body.appendChild(d);
			}
			this.appendChild(body);
			const foot = new El("div");
			foot.className = "foot";
			const box = new El("textarea");
			box.className = "box";
			foot.appendChild(box);
			const sendRow = new El("div");
			sendRow.className = "sendrow";
			const sendBtn = new El("button");
			sendBtn.className = "send";
			sendRow.appendChild(sendBtn);
			foot.appendChild(sendRow);
			const dis = new El("div");
			dis.className = "dis";
			foot.appendChild(dis);
			this.appendChild(foot);
		}
	}
	get innerHTML() {
		return this._inner ?? "";
	}
	set innerHTML(v) {
		this._setInner(v);
	}
	getBoundingClientRect() {
		const w = Number.parseFloat(this.style.width) || 380;
		const h = Number.parseFloat(this.style.height) || 560;
		const left = Number.parseFloat(this.style.left) || 0;
		const top = Number.parseFloat(this.style.top) || 0;
		return { width: w, height: h, left, top, right: left + w, bottom: top + h };
	}
	setPointerCapture() {}
	releasePointerCapture() {}
}

/** Ultra-minimal selector match: ".cls" and "tag.cls" chains. */
function matches(el, sel) {
	// Text nodes (createTextNode) are plain objects without element state — they
	// can never match, but the walker does visit them.
	if (!el || !el._classes) return false;
	const s = String(sel).trim();
	if (/\s/.test(s)) return matches(el, s.split(/\s+/).pop());
	if (s.startsWith(".")) {
		const cls = s.slice(1).split(".")[0];
		return el._classes.has(cls);
	}
	const [tag, ...rest] = s.split(".");
	if (el.tagName !== tag.toUpperCase()) return false;
	return rest.every((c) => el._classes.has(c));
}

function makeEnv({ store = new Map(), width = 1280, height = 900 } = {}) {
	const body = new El("body");
	const html = new El("html");
	const localStorage = {
		getItem: (k) => (store.has(k) ? store.get(k) : null),
		setItem: (k, v) => store.set(k, String(v)),
		removeItem: (k) => store.delete(k),
	};
	const byId = new Map();
	const doc = {
		currentScript: null,
		createElement: (tag) => new El(tag),
		createTextNode: (t) => ({ textContent: String(t) }),
		getElementById: (id) => byId.get(id) ?? new El("div"),
		querySelector: (sel) => body.querySelector(sel) ?? new El("div"),
		addEventListener() {},
		body,
		documentElement: html,
	};
	const win = {
		addEventListener() {},
		matchMedia: () => ({ matches: false, addEventListener() {} }),
		innerWidth: width,
		innerHeight: height,
		localStorage,
	};
	return { doc, win, body, html, localStorage, store, byId };
}

/** Boot the floating loader (renderWidgetLoader) against the stub DOM. */
function bootLoader(env) {
	const code = renderWidgetLoader({ icon: "text", iconUrl: "", size: 52 });
	// The loader needs attachShadow + a shadow root that supports querySelector.
	const host = new El("div");
	host.attachShadow = () => host;
	env.doc.createElement = (tag) => {
		// The FIRST div the script creates is the full-viewport host itself; the
		// shadow root aliases it, so host.children = [style, panel, launcher].
		if (tag === "div" && !env._hostUsed) {
			env._hostUsed = true;
			return host;
		}
		return new El(tag);
	};
	env.doc.body.appendChild = (c) => {
		host.parentNode = env.body;
		env.body.children.push(host);
		return c;
	};
	const scriptEl = new El("script");
	const attrs = new Map([["data-ticket", "ticket"], ["data-token", ""], ["data-user", "u"], ["data-title", ""]]);
	scriptEl.getAttribute = (k) => attrs.get(k) ?? null;
	scriptEl.src = "http://localhost/widget.js";
	const sandbox = {
		document: { ...env.doc, currentScript: scriptEl },
		window: env.win,
		localStorage: env.localStorage,
		innerWidth: env.win.innerWidth,
		innerHeight: env.win.innerHeight,
		fetch: async () => ({ ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => ({}) }),
		console,
		setTimeout,
		clearTimeout,
		Promise,
		queueMicrotask,
		TextDecoder,
		TextEncoder,
		requestAnimationFrame: (fn) => setTimeout(fn, 0),
		location: { href: "http://localhost/", search: "", hash: "" },
		URLSearchParams,
		JSON,
		isFinite,
		Math,
	};
	const fn = new Function(...Object.keys(sandbox), code);
	fn(...Object.values(sandbox));
	const style = host.children[0];
	const panel = host.children[1];
	const launcher = host.children[2];
	assert.equal(String(panel?._inner ?? "").includes('class="head"'), true, "sanity: children[1] is the panel");
	assert.ok(launcher && launcher._classes.has("launcher"), "sanity: children[2] is the launcher");
	return { host, style, panel, launcher };
}

test("floating widget: boot shows launcher, panel hidden", () => {
	const env = makeEnv();
	const { panel, launcher } = bootLoader(env);
	assert.equal(launcher._classes.has("hidden"), false, "launcher must be visible on boot");
	assert.equal(panel._classes.has("hidden"), true, "panel must start hidden");
});

test("floating widget: open() hides the launcher (nothing left to overlap the send row)", () => {
	const env = makeEnv();
	const { panel, launcher } = bootLoader(env);
	launcher.fire("click"); // → open()
	assert.equal(panel._classes.has("hidden"), false, "panel must be visible after open");
	assert.equal(launcher._classes.has("hidden"), true, "launcher must yield while the panel is open");
});

test("floating widget: close via header button brings the launcher back", () => {
	const env = makeEnv();
	const { panel, launcher } = bootLoader(env);
	launcher.fire("click"); // open
	const closeBtn = panel.querySelector(".head button");
	assert.ok(closeBtn, "the header close button must exist");
	closeBtn.fire("click"); // → close()
	assert.equal(panel._classes.has("hidden"), true, "panel must be hidden after close");
	assert.equal(launcher._classes.has("hidden"), false, "launcher must come back after close");
});

test("floating widget: launcher click toggles; repeated cycles never wedge", () => {
	const env = makeEnv();
	const { panel, launcher } = bootLoader(env);
	for (let i = 0; i < 3; i++) {
		launcher.fire("click"); // open
		assert.equal(panel._classes.has("hidden"), false, `cycle ${i}: panel open`);
		assert.equal(launcher._classes.has("hidden"), true, `cycle ${i}: launcher hidden`);
		launcher.fire("click"); // close (launcher is display:none in a real page, but the listener must still behave)
		assert.equal(panel._classes.has("hidden"), true, `cycle ${i}: panel closed`);
		assert.equal(launcher._classes.has("hidden"), false, `cycle ${i}: launcher restored`);
	}
});

test("floating widget: open() still focuses the input box (regression guard)", () => {
	const env = makeEnv();
	const { host, panel } = bootLoader(env);
	const box = panel.querySelector(".box");
	let focused = false;
	box.focus = () => {
		focused = true;
	};
	const launcher = host.children[2];
	launcher.fire("click");
	assert.equal(focused, true, "open() must keep focusing the input box");
});

test("standalone page channel has no launcher (nothing to overlap there)", () => {
	const html = renderWidgetPage({ title: "t", suggestions: [], disclaimer: "" });
	assert.doesNotMatch(html, /class="launcher"/, "the embedded page must not render a floating launcher");
});
