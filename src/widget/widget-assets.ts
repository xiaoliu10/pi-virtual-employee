/**
 * Widget assets (v0.2.176): the embeddable loader and the full chat page.
 *
 * Both are self-contained (no framework, no external assets) and rendered from
 * template functions so per-deployment strings (title/subtitle/suggestions)
 * are injected server-side from the live config. The loader mounts a Shadow
 * DOM so the host page's CSS can never break the panel (and vice versa).
 *
 * Visual reference: Aliyun console's AI 助理 — a round launcher bottom-right,
 * expanding into a light panel with a header (title + close), a greeting
 * headline, suggestion chips, a message list, an auto-growing input with
 * Shift+Enter for newline, and a small AI disclaimer footer.
 */

/**
 * Built-in launcher marks (v0.2.180).
 *
 * Inline SVG on purpose: a business system that embeds us must not have to
 * whitelist an image host (CSP) just to get an entry point, and the mark must
 * not disappear when it has no internet. `currentColor` lets it inherit the
 * launcher's white-on-gradient treatment.
 */
const LAUNCHER_ICONS = {
	robot: '<svg viewBox="0 0 24 24" width="56%" height="56%" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
		'<rect x="4" y="7" width="16" height="12" rx="4"/>' +
		'<path d="M12 3.6V7"/>' +
		'<circle cx="12" cy="3" r="1.3" fill="currentColor" stroke="none"/>' +
		'<circle cx="9.2" cy="12.6" r="1.35" fill="currentColor" stroke="none"/>' +
		'<circle cx="14.8" cy="12.6" r="1.35" fill="currentColor" stroke="none"/>' +
		'<path d="M9.6 16.2h4.8"/>' +
		'<path d="M2.8 11.4v3.2M21.2 11.4v3.2"/>' +
		'</svg>',
	spark: '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="currentColor" aria-hidden="true">' +
		'<path d="M12 2.6l1.7 5.2a3 3 0 0 0 1.9 1.9l5.2 1.7-5.2 1.7a3 3 0 0 0-1.9 1.9L12 20.2l-1.7-5.2a3 3 0 0 0-1.9-1.9L3.2 11.4l5.2-1.7a3 3 0 0 0 1.9-1.9z"/>' +
		'</svg>',
} as const;

/** Launcher look passed to the loader (mirrors the stored widget config). */
export interface LauncherLook {
	icon: "text" | "robot" | "spark" | "url";
	iconUrl: string;
	size: number;
}

const SHARED_CSS = `
* { box-sizing: border-box; margin: 0; padding: 0; }
button { font-family: inherit; cursor: pointer; }
input, textarea { font-family: inherit; }
/* ── 过程展示（v0.2.179）：工具调用行 / 思考折叠 / 流式光标 ── */
/* ── 过程行：对齐 Desktop pi-tool —— 摘要行（图标+粗体状态词+名称+右侧状态章），
   无卡片边框；箭头悬停出现、展开旋转 90°（chat.css 同款交互）。 ── */
.step { margin:2px 0; }
.step > summary { display:flex; align-items:center; gap:7px; padding:7px 2px; font-size:13px; line-height:20px; color:#6e6e73; cursor:pointer; list-style:none; border-radius:6px; }
.step > summary::-webkit-details-marker { display:none; }
.step > summary:hover { background:#f7f8fa; }
.step .t-run { color:#1d1d1f; font-weight:600; }
.step .t-chip { margin-left:auto; flex:0 0 auto; font-size:11px; color:#86868b; }
.step.ok .t-chip { color:#00b42a; }
.step.bad .t-chip { color:#f53f3f; }
.think { margin:0 0 10px; }
.think > summary { display:flex; align-items:center; gap:7px; padding:8px 2px; font-size:13px; line-height:20px; color:#86909c; cursor:pointer; list-style:none; border-radius:6px; user-select:none; }
.think > summary::-webkit-details-marker { display:none; }
.think > summary:hover { background:#f7f8fa; }
.think.on .t-title { color:#1d1d1f; font-weight:600; }
  /* Field 2026-11-05 (screenshot): with a 160-char ticker the title had no
     nowrap and inside a flex row it wrapped one character per line —
     「正/在/思/考」 stacked vertically. Never let the label break. */
  .think > summary .t-title { flex:0 0 auto; white-space:nowrap; }
.think-ticker { flex:1 1 0; min-width:0; margin-left:6px; display:flex; justify-content:flex-end; overflow:hidden;
  -webkit-mask-image:linear-gradient(to right, transparent, #000 10%, #000 92%, transparent);
  mask-image:linear-gradient(to right, transparent, #000 10%, #000 92%, transparent); }
.think-ticker > span { flex:0 0 auto; white-space:pre; color:#a1a1a6; font-size:12px; }
.t-ico { flex:0 0 auto; width:16px; height:16px; color:#86868b; }
.t-ico svg { width:16px; height:16px; display:block; }
.t-chev { flex:0 0 auto; width:12px; height:12px; color:#c9c9cf; opacity:0; transition:transform .12s ease, opacity .16s ease; }
.t-chev svg { width:12px; height:12px; display:block; }
.step > summary:hover .t-chev, .think > summary:hover .t-chev,
.step[open] > summary .t-chev, .think[open] > summary .t-chev { opacity:1; }
.think[open] > summary .t-chev, .step[open] > summary .t-chev { transform:rotate(90deg); }
/* 思考正文：浅灰虚化（用户要求）——浅灰 + 极轻 blur，读感是「背景过程」而非结论 */
/* 拖拽调整大小（v0.2.193）：右下角抓手，浮窗与独立页共用。
   P1/P2（2026-11-14 ETC 报障）：28×28 热区 + 双层 ≥12px 角标、常态对比 ≥3:1、焦点环不被 overflow 裁切 */
.rzer { position:absolute; right:0; bottom:0; width:28px; height:28px; z-index:3;
  cursor:nwse-resize; touch-action:none; user-select:none; -webkit-user-select:none; }
.rzer::before { content:""; position:absolute; right:10px; bottom:10px; width:7px; height:7px;
  border-right:2px solid #76767a; border-bottom:2px solid #76767a; border-radius:0 0 2px 0;
  opacity:.8; transition:border-color .15s ease, opacity .15s ease; }
.rzer::after { content:""; position:absolute; right:5px; bottom:5px; width:13px; height:13px;
  border-right:2px solid #76767a; border-bottom:2px solid #76767a; border-radius:0 0 4px 0;
  opacity:1; transition:border-color .15s ease, opacity .15s ease; }
.rzer:hover::before, .rzer:hover::after { opacity:1; border-color:#1f2329; }
.rzer:focus-visible { outline:2px solid #4c6ef5; outline-offset:-3px; border-radius:4px; }
.rzer:focus-visible::before, .rzer:focus-visible::after { opacity:1; border-color:#4c6ef5; }
/* 拖动期间：禁掉选中/文本光标，避免拖出蓝色选区 */
.ve-resizing, .ve-resizing * { user-select:none !important; -webkit-user-select:none !important;
  cursor:nwse-resize !important; }
.ve-moving, .ve-moving * { user-select:none !important; -webkit-user-select:none !important;
  cursor:grabbing !important; }
/* 八向缩放手柄（2026-11-14）：抓哪条边/哪个角，哪条边就跟鼠标走；只有 se 角
   保留可见折角（视觉语言裁定），其余七向是无命中区但光标诚实的热区。 */
.rzh { position:absolute; z-index:3; }
.rzh[data-dir="n"] { left:10px; right:10px; top:0; height:8px; cursor:ns-resize; }
.rzh[data-dir="s"] { left:10px; right:10px; bottom:0; height:8px; cursor:ns-resize; }
.rzh[data-dir="e"] { top:10px; bottom:10px; right:0; width:8px; cursor:ew-resize; }
.rzh[data-dir="w"] { top:10px; bottom:10px; left:0; width:8px; cursor:ew-resize; }
.rzh[data-dir="ne"] { top:0; right:0; width:16px; height:16px; cursor:nesw-resize; }
.rzh[data-dir="nw"] { top:0; left:0; width:16px; height:16px; cursor:nwse-resize; }
.rzh[data-dir="sw"] { bottom:0; left:0; width:16px; height:16px; cursor:nesw-resize; }
/* 标题栏 = 移动把手（按住整窗跟鼠标） */
.head { cursor:grab; user-select:none; -webkit-user-select:none; touch-action:none; }
.head:active { cursor:grabbing; }
.head:focus-visible { outline:2px solid #4c6ef5; outline-offset:-2px; }
.think-b { margin:0 0 10px; padding:2px 2px 2px 14px; border-left:1px solid #f0f0f2;
  font-size:13px; line-height:1.65; color:#a9a9ae; filter:blur(.3px); white-space:pre-wrap; word-break:break-word;
  max-height:240px; overflow-y:auto; }
.msg.streaming::after { content:"▍"; color:#4f6ef7; animation:ve-blink 1s step-start infinite; }
@keyframes ve-blink { 50% { opacity:0; } }
`;

/**
 * Free windowing for both widget channels (2026-11-14 user ruling: "the panel
 * is anchored dead at the bottom-right and the grip does not follow the
 * mouse"). Replaces the v0.2.193 bottom-right-anchored resize:
 *   - the panel/wrap is positioned by left/top (right/bottom:auto) — NOTHING
 *     stays pinned to the viewport;
 *   - holding the TITLE BAR moves the whole window with the pointer;
 *   - EIGHT resize handles (4 edges + 4 corners); the grabbed edge/corner
 *     tracks the pointer (the opposite edge stays put while clamped);
 *   - only the se corner keeps the visible chevron (visual language ruling);
 *     the other seven are invisible hit zones with honest cursors;
 *   - size AND position persist in localStorage and are re-applied (clamped)
 *     on boot and on viewport resize.
 * Embedded into both channel scripts; plain ES5-ish, no backticks/${} inside.
 */
const WINDOWING_JS = [
"function initWindowing(target, opts) {",
"  if (!target) return;",
"  var MIN_W = opts.minW || 380, MIN_H = opts.minH || 420;",
"  var maxHGap = opts.maxHGap == null ? 130 : opts.maxHGap;",
"  function clampNum(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }",
"  function vw() { return window.innerWidth || 1280; }",
"  function vh() { return window.innerHeight || 800; }",
"  function limits() { return { maxW: Math.max(MIN_W, vw() - 32), maxH: Math.max(MIN_H, vh() - maxHGap) }; }",
"  function readJSON(key) {",
"    try {",
"      if (!window.localStorage) return null;",
"      var raw = window.localStorage.getItem(key);",
"      if (!raw) return null;",
"      var o = JSON.parse(raw);",
"      return o && typeof o === \"object\" ? o : null;",
"    } catch (e) { return null; }",
"  }",
"  function writeJSON(key, o) {",
"    try { if (window.localStorage) window.localStorage.setItem(key, JSON.stringify(o)); } catch (e) {}",
"  }",
"  function rect() { return target.getBoundingClientRect(); }",
"  function setSize(w, h) {",
"    var lim = limits();",
"    target.style.width = clampNum(w, MIN_W, lim.maxW) + \"px\";",
"    target.style.height = clampNum(h, MIN_H, lim.maxH) + \"px\";",
"  }",
"  function setPos(x, y) {",
"    var r = rect();",
"    target.style.right = \"auto\";",
"    target.style.bottom = \"auto\";",
"    target.style.left = Math.round(clampNum(x, 0, Math.max(0, vw() - r.width))) + \"px\";",
"    target.style.top = Math.round(clampNum(y, 0, Math.max(0, vh() - r.height))) + \"px\";",
"  }",
"  function save() {",
"    var r = rect();",
"    writeJSON(opts.sizeKey, { w: Math.round(r.width), h: Math.round(r.height) });",
"    writeJSON(opts.posKey, { x: Math.round(r.left), y: Math.round(r.top) });",
"  }",
"  var ss = readJSON(opts.sizeKey);",
"  if (ss && isFinite(ss.w) && isFinite(ss.h)) setSize(ss.w, ss.h);",
"  var sp = readJSON(opts.posKey);",
"  if (sp && isFinite(sp.x) && isFinite(sp.y)) setPos(sp.x, sp.y);",
"  else if (opts.anchored) setPos(vw() - (opts.gapRight || 24) - rect().width, vh() - (opts.gapBottom || 92) - rect().height);",
"  else setPos(Math.max(0, (vw() - rect().width) / 2), 0);",
"  var head = target.querySelector(\".head\");",
"  if (head) {",
"    head.setAttribute(\"tabindex\", \"0\");",
"    head.setAttribute(\"title\", \"拖动或用方向键移动面板\");",
"    head.setAttribute(\"aria-label\", \"拖动或用方向键移动面板\");",
"    var mst = null;",
"    head.addEventListener(\"pointerdown\", function (e) {",
"      var t = e.target;",
"      if (t && (t.tagName === \"BUTTON\" || (t.closest && t.closest(\"button\")))) return;",
"      var r = rect();",
"      mst = { x: e.clientX, y: e.clientY, left: r.left, top: r.top };",
"      if (document.documentElement && document.documentElement.classList) document.documentElement.classList.add(\"ve-moving\");",
"      if (head.setPointerCapture && e.pointerId != null) { try { head.setPointerCapture(e.pointerId); } catch (err) {} }",
"      if (e.preventDefault) e.preventDefault();",
"    });",
"    head.addEventListener(\"pointermove\", function (e) {",
"      if (!mst) return;",
"      setPos(mst.left + (e.clientX - mst.x), mst.top + (e.clientY - mst.y));",
"    });",
"    function moveEnd(e) {",
"      if (!mst) return;",
"      mst = null;",
"      save();",
"      if (document.documentElement && document.documentElement.classList) document.documentElement.classList.remove(\"ve-moving\");",
"      if (head.releasePointerCapture && e && e.pointerId != null) { try { head.releasePointerCapture(e.pointerId); } catch (err) {} }",
"    }",
"    head.addEventListener(\"pointerup\", moveEnd);",
"    head.addEventListener(\"pointercancel\", moveEnd);",
"    head.addEventListener(\"keydown\", function (e) {",
"      var dx = e.key === \"ArrowRight\" ? 24 : e.key === \"ArrowLeft\" ? -24 : 0;",
"      var dy = e.key === \"ArrowDown\" ? 24 : e.key === \"ArrowUp\" ? -24 : 0;",
"      if (!dx && !dy) return;",
"      var r = rect();",
"      setPos(r.left + dx, r.top + dy);",
"      save();",
"      if (e.preventDefault) e.preventDefault();",
"    });",
"  }",
"  var DIRS = [\"n\", \"s\", \"e\", \"w\", \"ne\", \"nw\", \"se\", \"sw\"];",
"  var grip = null;",
"  var handles = {};",
"  DIRS.forEach(function (dir) {",
"    var hEl = document.createElement(\"div\");",
"    var isSe = dir === \"se\";",
"    hEl.className = isSe ? \"rzer\" : \"rzh\";",
"    hEl.setAttribute(\"data-dir\", dir);",
"    if (isSe) {",
"      grip = hEl;",
"      hEl.setAttribute(\"tabindex\", \"0\");",
"      hEl.setAttribute(\"role\", \"separator\");",
"      hEl.setAttribute(\"aria-orientation\", \"both\");",
"      hEl.setAttribute(\"title\", \"拖动或聚焦后用方向键调整大小\");",
"      hEl.setAttribute(\"aria-label\", \"拖动或聚焦后用方向键调整大小\");",
"    } else {",
"      hEl.setAttribute(\"aria-hidden\", \"true\");",
"    }",
"    target.appendChild(hEl);",
"    handles[dir] = hEl;",
"    var st = null;",
"    hEl.addEventListener(\"pointerdown\", function (e) {",
"      var r = rect();",
"      st = { x: e.clientX, y: e.clientY, left: r.left, top: r.top, w: r.width, h: r.height };",
"      if (document.documentElement && document.documentElement.classList) document.documentElement.classList.add(\"ve-resizing\");",
"      if (hEl.setPointerCapture && e.pointerId != null) { try { hEl.setPointerCapture(e.pointerId); } catch (err) {} }",
"      if (e.preventDefault) e.preventDefault();",
"    });",
"    hEl.addEventListener(\"pointermove\", function (e) {",
"      if (!st) return;",
"      var dx = e.clientX - st.x, dy = e.clientY - st.y;",
"      var L = st.left, T = st.top, R = st.left + st.w, B = st.top + st.h;",
"      if (dir.indexOf(\"e\") >= 0) R = R + dx;",
"      if (dir.indexOf(\"s\") >= 0) B = B + dy;",
"      if (dir.indexOf(\"w\") >= 0) L = L + dx;",
"      if (dir.indexOf(\"n\") >= 0) T = T + dy;",
"      var lim = limits();",
"      var w = clampNum(R - L, MIN_W, lim.maxW);",
"      var h = clampNum(B - T, MIN_H, lim.maxH);",
"      if (dir.indexOf(\"w\") >= 0) L = st.left + st.w - w; else L = st.left;",
"      if (dir.indexOf(\"n\") >= 0) T = st.top + st.h - h; else T = st.top;",
"      target.style.width = w + \"px\";",
"      target.style.height = h + \"px\";",
"      target.style.right = \"auto\";",
"      target.style.bottom = \"auto\";",
"      target.style.left = Math.round(L) + \"px\";",
"      target.style.top = Math.round(T) + \"px\";",
"    });",
"    function end(e) {",
"      if (!st) return;",
"      st = null;",
"      save();",
"      if (document.documentElement && document.documentElement.classList) document.documentElement.classList.remove(\"ve-resizing\");",
"      if (hEl.releasePointerCapture && e && e.pointerId != null) { try { hEl.releasePointerCapture(e.pointerId); } catch (err) {} }",
"    }",
"    hEl.addEventListener(\"pointerup\", end);",
"    hEl.addEventListener(\"pointercancel\", end);",
"  });",
"  grip.addEventListener(\"keydown\", function (e) {",
"    var dw = e.key === \"ArrowRight\" ? 24 : e.key === \"ArrowLeft\" ? -24 : 0;",
"    var dh = e.key === \"ArrowDown\" ? 24 : e.key === \"ArrowUp\" ? -24 : 0;",
"    if (!dw && !dh) return;",
"    var r = rect();",
"    setSize(r.width + dw, r.height + dh);",
"    save();",
"    if (e.preventDefault) e.preventDefault();",
"  });",
"  window.addEventListener(\"resize\", function () {",
"    var r = rect();",
"    if (!r || !r.width) return;",
"    setSize(r.width, r.height);",
"    setPos(r.left, r.top);",
"  });",
"  window.__veWidgetResize = {",
"    grip: grip,",
"    handles: handles,",
"    setPanelSize: setSize,",
"    setSize: setSize,",
"    setPos: setPos,",
"    readSize: function () { return readJSON(opts.sizeKey); },",
"    readPos: function () { return readJSON(opts.posKey); },",
"  };",
"}",
].join("\n");



/**
 * The embeddable loader. Usage on the business system's page:
 *
 *   <script src="http://ve-host:17880/widget.js"
 *           data-token="..." data-user="endUserKey" data-title="业务助理"></script>
 *
 * `data-*` beats server config when present, so one deployment can serve many
 * business systems with different titles without extra endpoints. The API base
 * derives from the script's own URL — no configuration beyond the script tag.
 */
export function renderWidgetLoader(look: LauncherLook = { icon: "text", iconUrl: "", size: 52 }): string {
	// Server-side defaults; the client also re-applies whatever /api/widget/config
	// returns, so a config change does not require re-fetching this script.
	const size = Math.min(72, Math.max(44, Math.round(look.size || 52)));
	const iconMarkup =
		look.icon === "robot" ? LAUNCHER_ICONS.robot
		: look.icon === "spark" ? LAUNCHER_ICONS.spark
		: "";
	return `(function () {
  "use strict";
  var script = document.currentScript;
  if (!script) return;
  var base = script.src.replace(/\\/widget\\.js.*$/, "");
  var token = script.getAttribute("data-token") || "";
  var user = script.getAttribute("data-user") || "";
  var titleOverride = script.getAttribute("data-title") || "";
  // SESSION TICKET (v0.2.178). The browser must never hold the widget secret —
  // with it, anyone could mint themselves an admin ticket. So the business
  // system's BACKEND calls POST /api/widget/session {user, role} once and puts
  // the resulting short-lived ticket here. The ticket is bound to that caller's
  // address + Origin, so copying it to another machine does not work.
  var ticket = script.getAttribute("data-ticket") || "";

  var state = { open: false, busy: false, cfg: null, messages: [] };

  var host = document.createElement("div");
  // Full-viewport layer (2026-11-14): the panel is positioned by left/top in
  // VIEWPORT coordinates, so the host can no longer be a zero-size point at
  // the bottom-right corner. Children re-enable pointer events.
  host.style.cssText = "position:fixed;left:0;top:0;width:100%;height:100%;z-index:2147483000;pointer-events:none;";
  var root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
  document.body.appendChild(host);

  var css = ${JSON.stringify(SHARED_CSS)} + \`
  .launcher { position:absolute; right:24px; bottom:24px; width:${size}px; height:${size}px; border-radius:50%;
    border:none; background:linear-gradient(135deg,#4f6ef7,#7a5cf0); color:#fff; font-size:${Math.max(11, Math.round(size * 0.23))}px; font-weight:600;
    box-shadow:0 6px 20px rgba(79,110,247,.4); display:flex; align-items:center; justify-content:center;
    transition:transform .18s ease, box-shadow .18s ease; }
  .launcher:hover { transform:scale(1.06); box-shadow:0 8px 26px rgba(79,110,247,.5); }
  .launcher img { width:100%; height:100%; object-fit:cover; border-radius:50%; display:block; }
  .launcher svg { display:block; }
  .panel,.launcher { pointer-events:auto; }
  .panel { position:absolute; right:24px; bottom:92px; width:460px; max-width:calc(100vw - 32px);
    height:680px; max-height:calc(100vh - 130px); background:#fff; border-radius:14px;
    box-shadow:0 12px 48px rgba(0,0,0,.18); display:flex; flex-direction:column; overflow:hidden;
    font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif; }
  .head { padding:14px 16px; display:flex; align-items:center; justify-content:space-between;
    border-bottom:1px solid #eef0f4; flex-shrink:0; }
  .head .t { font-size:15px; font-weight:600; color:#1f2329; }
  .head button { background:none; border:none; font-size:16px; color:#86909c; padding:4px; }
  .body { flex:1; overflow-y:auto; padding:16px; background:#f7f8fa; }
  .hero { font-size:20px; font-weight:700; color:#1f2329; line-height:1.4; margin:6px 0 14px; }
  .hero em { font-style:normal; color:#4f6ef7; }
  .chips { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:14px; }
  .chip { padding:8px 12px; background:#fff; border:1px solid #e5e6eb; border-radius:10px;
    font-size:13px; color:#4e5969; text-align:left; }
  .chip:hover { border-color:#4f6ef7; color:#4f6ef7; }
  .msg { max-width:86%; padding:10px 12px; border-radius:12px; font-size:14px; line-height:1.6;
    color:#1f2329; margin-bottom:10px; white-space:pre-wrap; word-break:break-word; }
  .msg.ai { background:#fff; border:1px solid #e5e6eb; border-top-left-radius:4px; }
  .msg.me { background:#4f6ef7; color:#fff; margin-left:auto; border-top-right-radius:4px; }
  .msg.err { background:#fff7e8; border:1px solid #ffd591; color:#ad6800; }
  .foot { border-top:1px solid #eef0f4; padding:10px 12px 6px; background:#fff; flex-shrink:0; }
  .box { width:100%; height:64px; resize:none; border:1px solid #e5e6eb; border-radius:10px;
    padding:8px 10px; font-size:14px; color:#1f2329; outline:none; }
  .box:focus { border-color:#4f6ef7; }
  .sendrow { display:flex; justify-content:flex-end; padding-top:6px; }
  .send { background:#4f6ef7; border:none; color:#fff; border-radius:8px; padding:6px 16px; font-size:13px; }
  .send:disabled { background:#c9cdd4; }
  .dis { text-align:center; font-size:11px; color:#c9cdd4; padding:4px 0 6px; }
  .hidden { display:none !important; }
  \`;
  var style = document.createElement("style");
  style.textContent = css;
  root.appendChild(style);

  var panel = document.createElement("div");
  panel.className = "panel hidden";
  panel.innerHTML =
    '<div class="head"><span class="t"></span><button title="收起">─</button></div>' +
    '<div class="body"><div class="hero"></div><div class="chips"></div><div class="msgs"></div></div>' +
    '<div class="foot"><textarea class="box" placeholder="请将您遇到的问题告诉我，使用 Shift + Enter 换行"></textarea>' +
    '<div class="sendrow"><button class="send">发送</button></div><div class="dis"></div></div>';
  root.appendChild(panel);

  var launcher = document.createElement("button");
  launcher.className = "launcher";
  launcher.title = "AI 助理";
  // Look is applied from a single place so the live config can override it.
  applyLauncher(${JSON.stringify(look.icon)}, ${JSON.stringify(look.iconUrl || "")}, ${size});
  root.appendChild(launcher);

  /**
   * Render the entry point. Order of preference:
   *   url  → the business system's own image (only http/https; anything else
   *          falls back rather than injecting an unvetted scheme)
   *   robot/spark → bundled inline SVG (no network, no CSP whitelist needed)
   *   text → the legacy "AI" letters, so existing embeds look unchanged
   */
  function applyLauncher(icon, iconUrl, px) {
    var size = Math.min(72, Math.max(44, px || 52));
    launcher.style.width = size + "px";
    launcher.style.height = size + "px";
    launcher.style.fontSize = Math.max(11, Math.round(size * 0.23)) + "px";
    launcher.textContent = "";
    // String check, not a regex literal: this code lives inside a TS template
    // literal, where backslash-escapes are collapsed before the browser sees
    // them (/^https?:\/\//i degenerates into a broken literal).
    var raw = String(iconUrl || "");
    var lower = raw.toLowerCase();
    var safeUrl = (lower.indexOf("http://") === 0 || lower.indexOf("https://") === 0) ? raw : "";
    if (icon === "url" && safeUrl) {
      var img = document.createElement("img");
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      // A broken/blocked image must not leave an empty circle.
      img.addEventListener("error", function () {
        launcher.textContent = "AI";
      });
      img.src = safeUrl;
      launcher.appendChild(img);
      return;
    }
    var preset = icon === "robot" ? ${JSON.stringify(LAUNCHER_ICONS.robot)} : icon === "spark" ? ${JSON.stringify(LAUNCHER_ICONS.spark)} : "";
    if (preset) { launcher.innerHTML = preset; return; }
    launcher.textContent = "AI";
  }

  function q(sel) { return panel.querySelector(sel); }

  ${WINDOWING_JS}
  // Floating channel: remember size+position; first open keeps the classic
  // bottom-right LOOK (computed, not anchored) so nothing jumps for users.
  initWindowing(panel, { sizeKey: "ve-widget-size", posKey: "ve-widget-pos", anchored: true, gapRight: 24, gapBottom: 92, maxHGap: 130, minW: 380, minH: 420 });
  function body() { return q(".body"); }
  function msgs() { return q(".msgs"); }
  function scrollEnd() { body().scrollTop = body().scrollHeight; }

  function addMsg(cls, text) {
    var el = document.createElement("div");
    el.className = "msg " + cls;
    el.textContent = text;
    msgs().appendChild(el);
    scrollEnd();
    return el;
  }

  function renderCfg(cfg) {
    state.cfg = cfg;
    if (cfg.launcher) applyLauncher(cfg.launcher.icon, cfg.launcher.iconUrl, cfg.launcher.size);
    q(".head .t").textContent = titleOverride || cfg.title || "AI 助理";
    q(".hero").innerHTML = "";
    var hero = q(".hero");
    hero.appendChild(document.createTextNode("你好，我是 "));
    var em = document.createElement("em");
    em.textContent = titleOverride || cfg.title || "AI 助理";
    hero.appendChild(em);
    var chips = q(".chips");
    chips.innerHTML = "";
    (cfg.suggestions || []).forEach(function (s) {
      if (!s) return;
      var b = document.createElement("button");
      b.className = "chip"; b.textContent = s;
      b.addEventListener("click", function () { send(s); });
      chips.appendChild(b);
    });
    q(".dis").textContent = cfg.disclaimer || "内容由 AI 生成，仅供参考。";
  }

  function api(path, options) {
    options = options || {};
    var headers = { "Authorization": "Bearer " + token, "Content-Type": "application/json" };
    if (path === "/api/widget/chat" && ticket) headers["X-VE-Ticket"] = ticket;
    options.headers = headers;
    return fetch(base + path, options).then(function (r) {
      return r.json().then(function (data) { return { ok: r.ok, status: r.status, data: data }; });
    });
  }

  // ── 过程展示（v0.2.179）：流式文本 / 思考 / 工具调用，参考桌面控制台 ──
  // 一个回合可能跑几分钟且中间有多次工具调用；只等最终回复的交互在业务
  // 页面里等于「点了没反应」。渲染规则：
  //   thinking_delta → 折叠的「思考过程」面板（灰色小字，默认收起）
  //   delta          → 流式追加到当前 AI 气泡
  //   tool_start/end → 「调用工具 …」过程行，进行中转圈，结束标 ✓/✗
  //   replace        → 服务端凭据门禁整条替换时，重置当前气泡
  function streamChat(messageText, handlers) {
    fetch(base + "/api/widget/chat", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + token,
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "X-VE-Ticket": ticket
      },
      body: JSON.stringify({ message: messageText })
    }).then(function (res) {
      if (!res.ok || !res.body) {
        return res.json().catch(function () { return {}; }).then(function (d) {
          handlers.onerror((d && d.error) || ("请求失败（" + res.status + "）"));
        });
      }
      // The durable kernel serves plain JSON (no process events exist there);
      // render it through the same path as a final reply instead of hanging.
      var ctype = res.headers.get("content-type") || "";
      if (ctype.indexOf("text/event-stream") === -1) {
        return res.json().then(function (d) {
          if (d && d.reply != null) handlers.onevent({ type: "replace", text: d.reply });
          else if (d && d.error) { handlers.onerror(d.error); return; }
          handlers.onend();
        });
      }
      var reader = res.body.getReader();
      var dec = new TextDecoder();
      var buf = "";
      function pump() {
        return reader.read().then(function (chunk) {
          if (chunk.done) { handlers.onend(); return; }
          buf += dec.decode(chunk.value, { stream: true });
          var frames = buf.split("\\n\\n");
          buf = frames.pop();
          frames.forEach(function (frame) {
            var line = frame.split("\\n").find(function (l) { return l.indexOf("data:") === 0; });
            if (!line) return;
            try { handlers.onevent(JSON.parse(line.slice(5))); } catch (e) { /* 忽略坏帧 */ }
          });
          return pump();
        });
      }
      return pump();
    }).catch(function (e) { handlers.onerror("网络错误：" + e); });
  }

  /** 工具行 — Desktop pi-tool 摘要：工具族 SVG 图标 + 粗体「正在执行」+ 状态章。
   *  插在回答气泡之前（thinking → tools → answer，field 2026-11-14）。 */
  function addStep(msgs, toolName, anchor) {
    var step = document.createElement("details");
    step.className = "step";
    var head = document.createElement("summary");
    head.appendChild(ico(toolIcon(toolName)));
    var run = document.createElement("span");
    run.className = "t-run";
    run.textContent = "正在执行";
    var name = document.createElement("span");
    name.textContent = String(toolName || "");
    var chip = document.createElement("span");
    chip.className = "t-chip";
    chip.textContent = "运行中";
    var chev = document.createElement("span");
    chev.className = "t-chev";
    chev.innerHTML = ICONS.chev;
    head.appendChild(run); head.appendChild(name); head.appendChild(chip); head.appendChild(chev);
    step.appendChild(head);
    if (anchor && anchor.parentNode === msgs) msgs.insertBefore(step, anchor);
    else msgs.appendChild(step);
    scrollEnd();
    return step;
  }
  function finishStep(step, ok, ms) {
    if (!step) return;
    step.classList.add(ok ? "ok" : "bad");
    var run = step.querySelector(".t-run");
    if (run && run.remove) run.remove();
    var chip = step.querySelector(".t-chip");
    if (chip) chip.textContent = (ok ? "成功" : "失败") + (ms != null ? " · " + Math.round(ms / 100) / 10 + "s" : "");
  }
  /**
   * Thinking panel, inserted BEFORE the answer bubble it belongs to.
   *
   * Field 2026-11-04: reasoning rendered BELOW the answer, so a finished turn
   * read "result … then what it thought getting there". Desktop (and any
   * transcript) puts the process first: thinking → tools → answer. The answer
   * bubble is already in the list when reasoning arrives, so appending puts it
   * after; the anchor is guarded because a caller may create the panel before
   * the
   * bubble exists.
   */
  /* Desktop Icons.tsx 的 stroke SVG 子集：过程行不再用 emoji 充数。 */
  var ICONS = {
    brain: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/><path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4"/><path d="M17.599 6.5a3 3 0 0 0 .399-1.375"/><path d="M6.003 5.125A3 3 0 0 0 6.401 6.5"/><path d="M3.477 10.896a4 4 0 0 1 .585-.396"/><path d="M19.938 10.5a4 4 0 0 1 .585.396"/><path d="M6 18a4 4 0 0 1-1.967-.516"/><path d="M19.964 17.484A4 4 0 0 1 18 18"/></svg>',
    chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9.5 6.5 5.5 5.5-5.5 5.5"/></svg>',
    terminal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="m7 9.5 3 2.5-3 2.5M12.5 15H17"/></svg>',
    globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.3 2.3 3.4 5.2 3.4 8.5s-1.1 6.2-3.4 8.5c-2.3-2.3-3.4-5.2-3.4-8.5S9.7 5.8 12 3.5Z"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3.5h6.5L18 8v11a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19V5a1.5 1.5 0 0 1 1-1.5Z"/><path d="M13.5 3.5V8H18"/></svg>',
    book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6.5C10.5 5 8.5 4.5 5.5 4.5c-.6 0-1 .4-1 1v11c0 .6.4 1 1 1 3 0 5 .5 6.5 2 1.5-1.5 3.5-2 6.5-2 .6 0 1-.4 1-1v-11c0-.6-.4-1-1-1-3 0-5 .5-6.5 2Z"/><path d="M12 6.5v13"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
    wrench: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4.5 4.5 0 0 0-6 6L3 18l3 3 5.7-5.7a4.5 4.5 0 0 0 6-6L14.5 12 12 9.5l2.7-3.2Z"/></svg>'
  };
  function ico(name) {
    var el = document.createElement("span");
    el.className = "t-ico";
    el.innerHTML = ICONS[name] || ICONS.wrench;
    return el;
  }
  function toolIcon(name) {
    var n = String(name || "").toLowerCase();
    if (/bash|shell|command|script|powershell|cmd|exec/.test(n)) return "terminal";
    if (/browser|web|http|navigate|page/.test(n)) return "globe";
    if (/file|read|write|edit|text|dir|path/.test(n)) return "file";
    if (/knowledge|memory|skill|search/.test(n)) return "book";
    if (/sched|time|cron|task/.test(n)) return "clock";
    return "wrench";
  }

  /**
   * Thinking note — Desktop pi-execution__note port: native details/summary
   * (brain icon + bold 正在思考 + right-aligned scrolling tail ticker), body as
   * a left-rule block. Inserted BEFORE its answer bubble (先思考、再给结果 —
   * field 2026-11-04). Streaming keeps it open; finish collapses it and the
   * title switches to 「思考 · 用时 N 秒」, exactly like the desktop note.
   */
  function addThinking(msgs, anchor) {
    var wrap = document.createElement("details");
    wrap.className = "think on";
    wrap.setAttribute("open", "open");
    var head = document.createElement("summary");
    head.appendChild(ico("brain"));
    var title = document.createElement("span");
    title.className = "t-title";
    title.textContent = "正在思考";
    var ticker = document.createElement("span");
    ticker.className = "think-ticker";
    var tickerInner = document.createElement("span");
    ticker.appendChild(tickerInner);
    var chev = document.createElement("span");
    chev.className = "t-chev";
    chev.innerHTML = ICONS.chev;
    head.appendChild(title); head.appendChild(ticker); head.appendChild(chev);
    var bodyEl = document.createElement("div");
    bodyEl.className = "think-b";
    wrap.appendChild(head); wrap.appendChild(bodyEl);
    if (anchor && anchor.parentNode === msgs) msgs.insertBefore(wrap, anchor);
    else msgs.appendChild(wrap);
    wrap._veTitle = title; wrap._veTicker = tickerInner; wrap._veStartedAt = Date.now();
    scrollEnd();
    return wrap;
  }

  /** 刷新思考面板：流式=滚动尾部（剥 markdown 装饰取尾 160 字）；完成=用时+折叠。 */
  function paintThinking(wrap, text, streaming) {
    if (!wrap || !wrap._veTitle) return;
    var body = wrap.children[1];
    if (body) body.textContent = text;
    if (text) wrap._veHasText = true;
    var phaseNow = streaming ? "thinking" : "done";
    var phaseBefore = wrap._vePhase;
    wrap._vePhase = phaseNow;
    if (streaming) {
      wrap.classList.add("on");
      // 只有进入思考阶段才自动展开：同一阶段内不反复改写用户的手动开合
      if (phaseBefore !== "thinking") wrap.setAttribute("open", "open");
      wrap._veTitle.textContent = "正在思考";
      if (wrap._veTicker) {
        var flat = String(text)
          .replace(/\\*\\*(.+?)\\*\\*/g, "$1")
          .replace(/\\*(.+?)\\*/g, "$1")
          .replace(/[\\x60]([^\\x60]+?)[\\x60]/g, "$1")
          .replace(/\\s+/g, " ").trim();
        wrap._veTicker.textContent = flat.length > 160 ? flat.slice(-160) : flat;
      }
    } else {
      // 从没产生过思考文本：这一相位切换就是「空壳」，直接摘掉而不是画一个
      // 「思考 · 用时 1 秒」的空面板挂在答文上方（code review P2-1）。
      if (!wrap._veHasText) { wrap.remove(); return; }
      wrap.classList.remove("on");
      var secs = Math.max(1, Math.ceil((Date.now() - (wrap._veStartedAt || Date.now())) / 1000));
      wrap._veTitle.textContent = "思考 · 用时 " + secs + " 秒";
      if (wrap._veTicker) wrap._veTicker.textContent = "";
      // 只在「思考刚结束」这一刻自动收起；此后 delta/tool_start 反复调用
      // 不得再关掉用户手动展开的面板（用户要求：可手动打开查看）。
      if (phaseBefore === "thinking") wrap.removeAttribute("open");
    }
  }

  function send(text) {
    text = (text || "").trim();
    if (!text || state.busy) return;
    if (!ticket) {
      // Explicit guidance beats a bare 401: the integration step is on the
      // business system's backend, not in this page.
      addMsg("err", "未配置会话票据（data-ticket）。请业务系统后端先调用 POST /api/widget/session 换取票据，再写入本页面。");
      return;
    }
    state.busy = true;
    q(".send").disabled = true;
    addMsg("me", text);
    // Placeholder keeps legacy/durable kernels (no process events) readable —
    // the first real event clears it.
    var box = addMsg("ai", "正在思考…");
    box.classList.add("streaming");
    var m = msgs();
    var aiText = "";          // 当前气泡累计文本
    // 最早出现：回合一开始就建好思考面板（用户要求），插在回答气泡之前。
    // 从不思考的模型在 finish() 时移除空面板，不留噪音。
    var thinkEl = addThinking(m, box);
    var thinkText = "";
    var tools = {};           // toolCallId → step 元素
    var lastTool = null;
    var ended = false;

    function finish() {
      if (ended) return;
      ended = true;
      if (thinkEl) {
        if (thinkText) paintThinking(thinkEl, thinkText, false);
        else { thinkEl.remove(); thinkEl = null; } // 从不思考的模型：不留空面板
      }
      box.classList.remove("streaming");
      box.classList.remove("hidden");
      if (!box.textContent || box.textContent === "正在思考…") box.textContent = aiText || "（空回复）";
      state.busy = false;
      q(".send").disabled = false;
      q(".box").focus();
      scrollEnd();
    }

    streamChat(text, {
      onerror: function (msg) { box.remove(); addMsg("err", msg); finish(); },
      onend: function () { finish(); },
      onevent: function (ev) {
        switch (ev.type) {
          case "delta":
            aiText += ev.text;
            box.textContent = aiText;
            box.classList.remove("hidden");
            // 回答文本开始 → 思考阶段结束，按用户要求收起面板（思考恢复会重开）
            if (thinkEl) paintThinking(thinkEl, thinkText, false);
            scrollEnd();
            break;
          case "replace":
            aiText = ev.text;
            box.textContent = aiText || "（内容已按安全策略隐藏）";
            box.classList.remove("hidden");
            if (thinkEl) paintThinking(thinkEl, thinkText, false);
            scrollEnd();
            break;
          case "tool_start":
            if (!aiText) { box.textContent = ""; box.classList.add("hidden"); }
            if (thinkEl) paintThinking(thinkEl, thinkText, false);
            lastTool = addStep(m, ev.toolName, box);
            if (ev.toolCallId) tools[ev.toolCallId] = lastTool;
            scrollEnd();
            break;
          case "tool_end": {
            var step = (ev.toolCallId && tools[ev.toolCallId]) || lastTool;
            finishStep(step, !ev.isError, ev.durationMs);
            break;
          }
          case "thinking_delta":
            if (!aiText) { box.textContent = ""; box.classList.add("hidden"); }
            if (!thinkEl) thinkEl = addThinking(m, box);
            thinkText += ev.text;
            paintThinking(thinkEl, thinkText, true);
            scrollEnd();
            break;
          case "thinking_replace":
            if (!aiText) { box.textContent = ""; box.classList.add("hidden"); }
            if (!thinkEl) thinkEl = addThinking(m, box);
            thinkText = ev.text;
            paintThinking(thinkEl, thinkText, true);
            scrollEnd();
            break;
          case "error":
            box.remove();
            addMsg("err", ev.message || "处理失败");
            finish();
            break;
          case "done":
            finish();
            break;
        }
      }
    });
  }

  function open() {
    state.open = true;
    panel.classList.remove("hidden");
    // The launcher is pinned at right:24/bottom:24 — exactly where the panel's
    // send row lands once the panel is enlarged or dragged (free windowing,
    // v0.2.234), and the field report is the two overlapping. While the panel
    // is open the launcher must yield: it is redundant anyway (the panel's own
    // header button closes it), and it comes back on close.
    launcher.classList.add("hidden");
    if (!state.cfg) {
      api("/api/widget/config").then(function (r) {
        renderCfg(r.ok ? r.data : { title: titleOverride || "AI 助理", suggestions: [], disclaimer: "" });
      }).catch(function () { renderCfg({ title: titleOverride || "AI 助理", suggestions: [], disclaimer: "" }); });
    }
    q(".box").focus();
  }
  function close() {
    state.open = false;
    panel.classList.add("hidden");
    launcher.classList.remove("hidden");
  }
  launcher.addEventListener("click", function () { state.open ? close() : open(); });
  panel.querySelector(".head button").addEventListener("click", close);
  q(".send").addEventListener("click", function () { send(q(".box").value); q(".box").value = ""; });
  // Test hook (no-op in production): lets headless suites drive the REAL send
  // path instead of guessing at the DOM. Never read by the widget itself.
  window.__veWidgetSend = send;
  q(".box").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(q(".box").value); q(".box").value = ""; }
  });
})();`;
}

/** Full-page variant: same conversation API, standalone layout for iframe/link embedding. */
export function renderWidgetPage(): string {
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>AI 助理</title>
<style>
${SHARED_CSS}
body { font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif; background:#f7f8fa;
  display:flex; justify-content:center; position:relative; }
.wrap { position:absolute; left:0; top:0; width:100%; max-width:880px; display:flex; flex-direction:column; height:100vh; background:#fff; }
.head { padding:16px 20px; border-bottom:1px solid #eef0f4; font-size:16px; font-weight:600; color:#1f2329; flex-shrink:0; }
.body { flex:1; overflow-y:auto; padding:20px; }
.hero { font-size:24px; font-weight:700; color:#1f2329; margin-bottom:16px; }
.hero em { font-style:normal; color:#4f6ef7; }
.chips { display:flex; flex-wrap:wrap; gap:10px; margin-bottom:20px; }
.chip { padding:10px 14px; background:#fff; border:1px solid #e5e6eb; border-radius:10px;
  font-size:14px; color:#4e5969; cursor:pointer; text-align:left; }
.chip:hover { border-color:#4f6ef7; color:#4f6ef7; }
.msg { max-width:80%; padding:12px 14px; border-radius:12px; font-size:14px; line-height:1.6;
  color:#1f2329; margin-bottom:12px; white-space:pre-wrap; word-break:break-word; }
.msg.ai { background:#f7f8fa; border:1px solid #e5e6eb; }
.msg.me { background:#4f6ef7; color:#fff; margin-left:auto; }
.msg.err { background:#fff7e8; border:1px solid #ffd591; color:#ad6800; }
.foot { border-top:1px solid #eef0f4; padding:14px 20px 8px; flex-shrink:0; }
.box { width:100%; height:72px; resize:none; border:1px solid #e5e6eb; border-radius:10px;
  padding:10px 12px; font-size:14px; outline:none; }
.box:focus { border-color:#4f6ef7; }
.sendrow { display:flex; justify-content:flex-end; padding-top:8px; }
.send { background:#4f6ef7; border:none; color:#fff; border-radius:8px; padding:8px 20px; font-size:14px; }
.send:disabled { background:#c9cdd4; }
.dis { text-align:center; font-size:12px; color:#c9cdd4; padding:6px 0; }
.hidden { display:none !important; }
</style>
</head>
<body>
<div class="wrap">
  <div class="head" id="t">AI 助理</div>
  <div class="body" id="body">
    <div class="hero" id="hero"></div>
    <div class="chips" id="chips"></div>
    <div id="msgs"></div>
  </div>
  <div class="foot">
    <textarea class="box" id="box" placeholder="请将您遇到的问题告诉我，使用 Shift + Enter 换行"></textarea>
    <div class="sendrow"><button class="send" id="send">发送</button></div>
    <div class="dis" id="dis">内容由 AI 生成，仅供参考，请自行判断后使用。</div>
  </div>
</div>
<script>
(function () {
  "use strict";
  // Token via FRAGMENT preferred (#token=): fragments are not sent to the
  // server and stay out of access logs (review P2-5). Query still works for
  // convenience, but the settings page documents the fragment form.
  var hash = new URLSearchParams(location.hash.slice(1));
  var qs = new URLSearchParams(location.search);
  var token = hash.get("token") || qs.get("token") || "";
  var user = hash.get("user") || qs.get("user") || "";
  // Ticket comes from the business backend, same as the loader path.
  var ticket = hash.get("ticket") || qs.get("ticket") || "";
  var busy = false;
  function el(id) { return document.getElementById(id); }
  function scrollEnd() { var b = el("body"); b.scrollTop = b.scrollHeight; }

  var wrapEl = document.querySelector(".wrap");
  ${WINDOWING_JS}
  // Standalone page: same free windowing; the column starts centered and can
  // be moved/resized like the floating panel (full viewport height allowed).
  if (wrapEl) initWindowing(wrapEl, { sizeKey: "ve-widget-page-size", posKey: "ve-widget-page-pos", anchored: false, maxHGap: 0, minW: 420, minH: 480 });
  function add(cls, text) {
    var d = document.createElement("div");
    d.className = "msg " + cls; d.textContent = text;
    el("msgs").appendChild(d); el("body").scrollTop = el("body").scrollHeight;
    return d;
  }
  function api(path, options) {
    options = options || {};
    var headers = { "Authorization": "Bearer " + token, "Content-Type": "application/json" };
    if (path.indexOf("/api/widget/chat") === 0 && ticket) headers["X-VE-Ticket"] = ticket;
    options.headers = headers;
    return fetch(path, options).then(function (r) {
      return r.json().then(function (data) { return { ok: r.ok, status: r.status, data: data }; });
    });
  }
  api("/api/widget/config").then(function (r) {
    var cfg = r.data || {};
    if (cfg.title) el("t").textContent = cfg.title;
    el("hero").innerHTML = "";
    el("hero").appendChild(document.createTextNode("你好，我是 "));
    var em = document.createElement("em"); em.textContent = cfg.title || "AI 助理"; el("hero").appendChild(em);
    (cfg.suggestions || []).forEach(function (s) {
      if (!s) return;
      var b = document.createElement("button"); b.className = "chip"; b.textContent = s;
      b.addEventListener("click", function () { send(s); });
      el("chips").appendChild(b);
    });
    if (cfg.disclaimer) el("dis").textContent = cfg.disclaimer;
  }).catch(function () {});
  // ── 过程展示（v0.2.179）：与浮窗同一套渲染规则 ──
  function streamChat(messageText, handlers) {
    fetch("/api/widget/chat", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + token,
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "X-VE-Ticket": ticket
      },
      body: JSON.stringify({ message: messageText })
    }).then(function (res) {
      if (!res.ok || !res.body) {
        return res.json().catch(function () { return {}; }).then(function (d) {
          handlers.onerror((d && d.error) || ("请求失败（" + res.status + "）"));
        });
      }
      // The durable kernel serves plain JSON (no process events exist there);
      // render it through the same path as a final reply instead of hanging.
      var ctype = res.headers.get("content-type") || "";
      if (ctype.indexOf("text/event-stream") === -1) {
        return res.json().then(function (d) {
          if (d && d.reply != null) handlers.onevent({ type: "replace", text: d.reply });
          else if (d && d.error) { handlers.onerror(d.error); return; }
          handlers.onend();
        });
      }
      var reader = res.body.getReader();
      var dec = new TextDecoder();
      var buf = "";
      function pump() {
        return reader.read().then(function (chunk) {
          if (chunk.done) { handlers.onend(); return; }
          buf += dec.decode(chunk.value, { stream: true });
          var frames = buf.split("\\n\\n");
          buf = frames.pop();
          frames.forEach(function (frame) {
            var line = frame.split("\\n").find(function (l) { return l.indexOf("data:") === 0; });
            if (!line) return;
            try { handlers.onevent(JSON.parse(line.slice(5))); } catch (e) { /* 忽略坏帧 */ }
          });
          return pump();
        });
      }
      return pump();
    }).catch(function (e) { handlers.onerror("网络错误：" + e); });
  }
  /** 工具行 — Desktop pi-tool 摘要：工具族 SVG 图标 + 粗体「正在执行」+ 状态章。
   *  插在回答气泡之前（thinking → tools → answer，field 2026-11-14）。 */
  function addStep(list, toolName, anchor) {
    var step = document.createElement("details");
    step.className = "step";
    var head = document.createElement("summary");
    head.appendChild(ico(toolIcon(toolName)));
    var run = document.createElement("span");
    run.className = "t-run";
    run.textContent = "正在执行";
    var name = document.createElement("span");
    name.textContent = String(toolName || "");
    var chip = document.createElement("span");
    chip.className = "t-chip";
    chip.textContent = "运行中";
    var chev = document.createElement("span");
    chev.className = "t-chev";
    chev.innerHTML = ICONS.chev;
    head.appendChild(run); head.appendChild(name); head.appendChild(chip); head.appendChild(chev);
    step.appendChild(head);
    if (anchor && anchor.parentNode === list) list.insertBefore(step, anchor);
    else list.appendChild(step);
    scrollEnd();
    return step;
  }
  function finishStep(step, ok, ms) {
    if (!step) return;
    step.classList.add(ok ? "ok" : "bad");
    var run = step.querySelector(".t-run");
    if (run && run.remove) run.remove();
    var chip = step.querySelector(".t-chip");
    if (chip) chip.textContent = (ok ? "成功" : "失败") + (ms != null ? " · " + Math.round(ms / 100) / 10 + "s" : "");
  }
  /* Desktop Icons.tsx 的 stroke SVG 子集：过程行不再用 emoji 充数。 */
  var ICONS = {
    brain: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/><path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4"/><path d="M17.599 6.5a3 3 0 0 0 .399-1.375"/><path d="M6.003 5.125A3 3 0 0 0 6.401 6.5"/><path d="M3.477 10.896a4 4 0 0 1 .585-.396"/><path d="M19.938 10.5a4 4 0 0 1 .585.396"/><path d="M6 18a4 4 0 0 1-1.967-.516"/><path d="M19.964 17.484A4 4 0 0 1 18 18"/></svg>',
    chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9.5 6.5 5.5 5.5-5.5 5.5"/></svg>',
    terminal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="m7 9.5 3 2.5-3 2.5M12.5 15H17"/></svg>',
    globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.3 2.3 3.4 5.2 3.4 8.5s-1.1 6.2-3.4 8.5c-2.3-2.3-3.4-5.2-3.4-8.5S9.7 5.8 12 3.5Z"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3.5h6.5L18 8v11a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19V5a1.5 1.5 0 0 1 1-1.5Z"/><path d="M13.5 3.5V8H18"/></svg>',
    book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6.5C10.5 5 8.5 4.5 5.5 4.5c-.6 0-1 .4-1 1v11c0 .6.4 1 1 1 3 0 5 .5 6.5 2 1.5-1.5 3.5-2 6.5-2 .6 0 1-.4 1-1v-11c0-.6-.4-1-1-1-3 0-5 .5-6.5 2Z"/><path d="M12 6.5v13"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
    wrench: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4.5 4.5 0 0 0-6 6L3 18l3 3 5.7-5.7a4.5 4.5 0 0 0 6-6L14.5 12 12 9.5l2.7-3.2Z"/></svg>'
  };
  function ico(name) {
    var el = document.createElement("span");
    el.className = "t-ico";
    el.innerHTML = ICONS[name] || ICONS.wrench;
    return el;
  }
  function toolIcon(name) {
    var n = String(name || "").toLowerCase();
    if (/bash|shell|command|script|powershell|cmd|exec/.test(n)) return "terminal";
    if (/browser|web|http|navigate|page/.test(n)) return "globe";
    if (/file|read|write|edit|text|dir|path/.test(n)) return "file";
    if (/knowledge|memory|skill|search/.test(n)) return "book";
    if (/sched|time|cron|task/.test(n)) return "clock";
    return "wrench";
  }

  /**
   * Thinking note — Desktop pi-execution__note port: native details/summary
   * (brain icon + bold 正在思考 + right-aligned scrolling tail ticker), body as
   * a left-rule block. Inserted BEFORE its answer bubble (先思考、再给结果 —
   * field 2026-11-04). Streaming keeps it open; finish collapses it and the
   * title switches to 「思考 · 用时 N 秒」, exactly like the desktop note.
   */
  function addThinking(list, anchor) {
    var wrap = document.createElement("details");
    wrap.className = "think on";
    wrap.setAttribute("open", "open");
    var head = document.createElement("summary");
    head.appendChild(ico("brain"));
    var title = document.createElement("span");
    title.className = "t-title";
    title.textContent = "正在思考";
    var ticker = document.createElement("span");
    ticker.className = "think-ticker";
    var tickerInner = document.createElement("span");
    ticker.appendChild(tickerInner);
    var chev = document.createElement("span");
    chev.className = "t-chev";
    chev.innerHTML = ICONS.chev;
    head.appendChild(title); head.appendChild(ticker); head.appendChild(chev);
    var bodyEl = document.createElement("div");
    bodyEl.className = "think-b";
    wrap.appendChild(head); wrap.appendChild(bodyEl);
    if (anchor && anchor.parentNode === list) list.insertBefore(wrap, anchor);
    else list.appendChild(wrap);
    wrap._veTitle = title; wrap._veTicker = tickerInner; wrap._veStartedAt = Date.now();
    scrollEnd();
    return wrap;
  }

  /** 刷新思考面板：流式=滚动尾部（剥 markdown 装饰取尾 160 字）；完成=用时+折叠。 */
  function paintThinking(wrap, text, streaming) {
    if (!wrap || !wrap._veTitle) return;
    var body = wrap.children[1];
    if (body) body.textContent = text;
    if (text) wrap._veHasText = true;
    var phaseNow = streaming ? "thinking" : "done";
    var phaseBefore = wrap._vePhase;
    wrap._vePhase = phaseNow;
    if (streaming) {
      wrap.classList.add("on");
      // 只有进入思考阶段才自动展开：同一阶段内不反复改写用户的手动开合
      if (phaseBefore !== "thinking") wrap.setAttribute("open", "open");
      wrap._veTitle.textContent = "正在思考";
      if (wrap._veTicker) {
        var flat = String(text)
          .replace(/\\*\\*(.+?)\\*\\*/g, "$1")
          .replace(/\\*(.+?)\\*/g, "$1")
          .replace(/[\\x60]([^\\x60]+?)[\\x60]/g, "$1")
          .replace(/\\s+/g, " ").trim();
        wrap._veTicker.textContent = flat.length > 160 ? flat.slice(-160) : flat;
      }
    } else {
      // 从没产生过思考文本：这一相位切换就是「空壳」，直接摘掉而不是画一个
      // 「思考 · 用时 1 秒」的空面板挂在答文上方（code review P2-1）。
      if (!wrap._veHasText) { wrap.remove(); return; }
      wrap.classList.remove("on");
      var secs = Math.max(1, Math.ceil((Date.now() - (wrap._veStartedAt || Date.now())) / 1000));
      wrap._veTitle.textContent = "思考 · 用时 " + secs + " 秒";
      if (wrap._veTicker) wrap._veTicker.textContent = "";
      // 只在「思考刚结束」这一刻自动收起；此后 delta/tool_start 反复调用
      // 不得再关掉用户手动展开的面板（用户要求：可手动打开查看）。
      if (phaseBefore === "thinking") wrap.removeAttribute("open");
    }
  }

  function send(text) {
    text = (text || "").trim();
    if (!text || busy) return;
    if (!ticket) {
      add("err", "未配置会话票据（#ticket=）。请业务系统后端先调用 POST /api/widget/session 换取票据。");
      return;
    }
    busy = true; el("send").disabled = true;
    add("me", text);
    var list = el("msgs");
    var box = add("ai", "正在思考…");
    box.classList.add("streaming");
    var aiText = "";
    // 最早出现：同浮窗通道——回合一开始即建面板，插在回答气泡之前。
    var thinkEl = addThinking(list, box);
    var thinkText = "";
    var tools = {};
    var lastTool = null;
    var ended = false;
    function finish() {
      if (ended) return;
      ended = true;
      if (thinkEl) {
        if (thinkText) paintThinking(thinkEl, thinkText, false);
        else { thinkEl.remove(); thinkEl = null; } // 从不思考的模型：不留空面板
      }
      box.classList.remove("streaming");
      box.classList.remove("hidden");
      if (!box.textContent || box.textContent === "正在思考…") box.textContent = aiText || "（空回复）";
      busy = false; el("send").disabled = false; el("box").focus();
      scrollEnd();
    }
    streamChat(text, {
      onerror: function (msg) { box.remove(); add("err", msg); finish(); },
      onend: function () { finish(); },
      onevent: function (ev) {
        switch (ev.type) {
          case "delta":
            aiText += ev.text;
            box.textContent = aiText;
            box.classList.remove("hidden");
            // 回答文本开始 → 思考阶段结束，按用户要求收起面板（思考恢复会重开）
            if (thinkEl) paintThinking(thinkEl, thinkText, false);
            scrollEnd();
            break;
          case "replace":
            aiText = ev.text;
            box.textContent = aiText || "（内容已按安全策略隐藏）";
            box.classList.remove("hidden");
            if (thinkEl) paintThinking(thinkEl, thinkText, false);
            scrollEnd();
            break;
          case "tool_start":
            if (!aiText) { box.textContent = ""; box.classList.add("hidden"); }
            if (thinkEl) paintThinking(thinkEl, thinkText, false);
            lastTool = addStep(list, ev.toolName, box);
            if (ev.toolCallId) tools[ev.toolCallId] = lastTool;
            scrollEnd();
            break;
          case "tool_end": {
            var step = (ev.toolCallId && tools[ev.toolCallId]) || lastTool;
            finishStep(step, !ev.isError, ev.durationMs);
            break;
          }
          case "thinking_delta":
            if (!aiText) { box.textContent = ""; box.classList.add("hidden"); }
            if (!thinkEl) thinkEl = addThinking(list, box);
            thinkText += ev.text;
            paintThinking(thinkEl, thinkText, true);
            scrollEnd();
            break;
          case "thinking_replace":
            if (!aiText) { box.textContent = ""; box.classList.add("hidden"); }
            if (!thinkEl) thinkEl = addThinking(list, box);
            thinkText = ev.text;
            paintThinking(thinkEl, thinkText, true);
            scrollEnd();
            break;
          case "error":
            box.remove(); add("err", ev.message || "处理失败"); finish();
            break;
          case "done":
            finish();
            break;
        }
      }
    });
  }
  el("send").addEventListener("click", function () { send(el("box").value); el("box").value = ""; });
  // Test hook — see the floating-widget branch above.
  window.__veWidgetSend = send;
  el("box").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(el("box").value); el("box").value = ""; }
  });
})();
</script>
</body>
</html>`;
}
