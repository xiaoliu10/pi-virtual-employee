import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import XLSX from "xlsx";

const sourceUrl = new URL("../src/engine/improvement/spreadsheet-oracle.ts", import.meta.url);
// Compile in memory: the oracle and its harness create no workbook or oracle state files.
const compiled = await build({
	entryPoints: [sourceUrl.pathname], bundle: true, write: false,
	platform: "node", format: "esm", metafile: true,
});
const { freezeSpreadsheetSnapshot: freeze, referenceSpreadsheetStats: reference, verifySpreadsheetStats: verify } =
	await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString("base64")}`);

// Hand-computed before constructing fixtures: amount 1200.5 - 200.5 + 1000 + 0 = 2000;
// percentage .25 + .5 - .25 = .5; cached 7 + 3 = 10. Header row never contributes.
const expected = [
	{ name: "same", sum: 2000, avg: 500, min: -200.5, max: 1200.5, count: 4 },
	{ name: "same", sum: 0.5, avg: 1 / 6, min: -0.25, max: 0.5, count: 3 },
	{ name: "列4", sum: 10, avg: 5, min: 3, max: 7, count: 2 },
];
function fixture() {
	return {
		"!ref": "C5:F12",
		C5: { t: "n", v: 999 }, D5: { t: "n", v: 999 },
		C6: { t: "n", v: 1200.5, w: "$1,200.50", z: "$#,##0.00", s: { numFmt: "$#,##0.00" } },
		C7: { t: "n", v: -200.5, w: "($200.50)" }, C8: { t: "s", v: " 1，000 " }, C9: { v: 0 },
		C10: { t: "b", v: true }, C11: { t: "e", v: 42 }, C12: { t: "s", v: "   " },
		D6: { t: "n", v: 0.25, w: "25%" }, D7: { v: "0.5" }, D8: { v: -0.25 },
		D9: { t: "b", v: 1 }, D10: { t: "e", v: "12" }, D11: { v: "n/a", w: "800" },
		E6: { t: "n", v: 7, f: "1+6" }, E7: { v: "3", f: "1+2" },
		E8: { t: "n", f: "100+200", w: "300" }, E9: { t: "e", v: 7, f: "1/0" },
		F6: { w: "900" }, F7: { t: "s", v: "text", w: "42" }, F8: { t: "z", v: 5 },
	};
}

test("spreadsheet-oracle independent shifted-range totals honor raw values, caches and exclusions", () => {
	const snapshot = freeze(fixture(), ["same", "same", null]);
	assert.ok(snapshot);
	assert.deepEqual([snapshot.firstRow, snapshot.lastRow, snapshot.firstCol, snapshot.lastCol], [4, 11, 2, 5]);
	assert.deepEqual(reference(snapshot), expected);
	assert.equal(verify(snapshot, expected), true);
	assert.deepEqual(Object.keys(snapshot.cells.C6).sort(), ["t", "v", "w"]);
});

test("spreadsheet-oracle actual in-memory XLSX format/cache parsing retains expected primitive semantics", () => {
	const workbook = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(workbook, fixture(), "synthetic");
	const bytes = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
	const parsed = XLSX.read(bytes, { type: "buffer", cellStyles: true, cellNF: true }).Sheets.synthetic;
	assert.equal(parsed.C6.v, 1200.5);
	assert.equal(parsed.C6.w, "$1,200.50");
	assert.equal(parsed.E6.f, "1+6");
	const snapshot = freeze(parsed, ["same", "same", null]);
	assert.ok(snapshot);
	assert.deepEqual(reference(snapshot), expected);
});

test("spreadsheet-oracle snapshot is deeply frozen and independent of source and headers", () => {
	const sheet = fixture();
	const headers = ["same", "same", null];
	const snapshot = freeze(sheet, headers);
	sheet.C6.v = 9;
	sheet.C6.w = "9";
	sheet.E6.f = "999";
	sheet["!ref"] = "A1";
	delete sheet.C7;
	headers[0] = "changed";
	assert.deepEqual(reference(snapshot), expected);
	for (const value of [snapshot, snapshot.headers, snapshot.cells, ...Object.values(snapshot.cells)]) assert.equal(Object.isFrozen(value), true);
	assert.throws(() => { snapshot.cells.C6.v = 9; }, TypeError);
	assert.throws(() => { snapshot.headers[0] = "changed"; }, TypeError);
	const output = reference(snapshot);
	output[0].sum = 999;
	assert.deepEqual(reference(snapshot), expected);
});

test("spreadsheet-oracle single/header-only ranges, holes, last Excel address and primitive headers", () => {
	for (const ref of ["A1", "C5:F5", "XFD1048576"]) {
		const snapshot = freeze({ "!ref": ref }, []);
		assert.ok(snapshot);
		assert.deepEqual(reference(snapshot), []);
		assert.equal(verify(snapshot, []), true);
	}
	assert.equal(freeze({}, []), undefined);
	const snapshot = freeze({ "!ref": "XFB1048574:XFD1048576", XFB1048575: { v: -2 }, XFD1048576: { v: "0" } }, [false, 12, ""]);
	assert.deepEqual(reference(snapshot), [
		{ name: false, sum: -2, avg: -2, min: -2, max: -2, count: 1 },
		{ name: "", sum: 0, avg: 0, min: 0, max: 0, count: 1 },
	]);
});

test("spreadsheet-oracle preserves ascending row floating-point order despite reverse property insertion", () => {
	const snapshot = freeze({ "!ref": "A1:A4", A4: { v: -1e16 }, A3: { v: 1 }, A2: { v: 1e16 } }, ["ordered"]);
	assert.deepEqual(reference(snapshot), [{ name: "ordered", sum: 0, avg: 0, min: -1e16, max: 1e16, count: 3 }]);
});

test("spreadsheet-oracle rejects malformed, oversized, reversed and out-of-ref addresses", () => {
	for (const ref of ["", "a1", "A0", "A01", "A1048577", "XFE1", "AAAA1", "$A$1", " A1", "A1 ", "A1:B2:C3", "B1:A2", "A2:A1", "A1:", "A1:B100001", "A1:XFD1048576", 12, null]) {
		assert.equal(freeze({ "!ref": ref }, []), undefined, String(ref));
	}
	for (const key of ["A0", "a1", "A01", "A1048577", "XFE1", "path", "B2", "A3"]) {
		assert.equal(freeze({ "!ref": "A1:A2", [key]: { v: 1 } }, []), undefined, key);
	}
	assert.ok(freeze({ "!ref": "A1:B100000" }, []), "exact 200000-cell rectangle accepted");
	const keys = { "!ref": "A1" };
	for (let i = 0; i < 200000; i++) keys[`!${i}`] = null;
	assert.equal(freeze(keys, []), undefined, "actual keys including metadata exceed 200000");
});

test("spreadsheet-oracle enforces UTF-8 string budget across headers, values and metadata", () => {
	assert.equal(freeze({ "!ref": "A1:A2", A2: { v: "x".repeat(2 * 1024 * 1024) } }, []), undefined);
	assert.equal(freeze({ "!ref": "A1:A2", A2: { v: "中".repeat(400000) } }, ["中".repeat(400000)]), undefined);
	assert.equal(freeze({ "!ref": "A1", "!metadata": "x".repeat(2 * 1024 * 1024) }, []), undefined);
	assert.ok(freeze({ "!ref": "A1:A2", A2: { v: "x".repeat(100000) } }, []));
});

test("spreadsheet-oracle rejects unsupported values and unsafe shapes without coercion", () => {
	let called = 0;
	const hostile = { valueOf() { called++; return 1; }, toString() { called++; return "1"; } };
	for (const value of [new Date(), {}, [], hostile, () => 1, Symbol("x"), 1n, NaN, Infinity, -Infinity]) {
		assert.equal(freeze({ "!ref": "A1:A2", A2: { v: value } }, []), undefined);
		assert.equal(freeze({ "!ref": "A1" }, [value]), undefined);
	}
	for (const cell of [null, 1, [], new Date(), { t: "d", v: "2026-01-01" }, { t: "unknown", v: 1 }, { w: {} }, { f: () => 1 }]) {
		assert.equal(freeze({ "!ref": "A1:A2", A2: cell }, []), undefined);
	}
	assert.equal(called, 0);
	assert.equal(freeze({ "!ref": "A1" }, [1, 2]), undefined);
	assert.equal(freeze(Object.create({ "!ref": "A1" }), []), undefined);
	assert.equal(freeze({ "!ref": "A1:A2", A2: Object.create({ v: 1 }) }, []), undefined);
	assert.equal(freeze(JSON.parse('{"!ref":"A1","__proto__":{}}'), []), undefined);
	assert.equal(freeze({ "!ref": "A1", [Symbol("x")]: 1 }, []), undefined);
});

test("spreadsheet-oracle rejects getters and proxies at every executed trust boundary without traps", () => {
	let called = 0;
	const getter = { get() { called++; throw new Error("must not run"); }, enumerable: true };
	const proxy = (target) => new Proxy(target, {
		get() { called++; throw new Error("get trap"); },
		getPrototypeOf() { called++; throw new Error("prototype trap"); },
		ownKeys() { called++; throw new Error("keys trap"); },
		getOwnPropertyDescriptor() { called++; throw new Error("descriptor trap"); },
	});
	const sheet = { "!ref": "A1:A2" };
	assert.equal(freeze(Object.defineProperty({}, "!ref", getter), []), undefined);
	assert.equal(freeze(Object.defineProperty({ ...sheet }, "A2", getter), []), undefined);
	assert.equal(freeze(Object.defineProperty({ ...sheet }, "!metadata", getter), []), undefined);
	assert.equal(freeze({ ...sheet, A2: Object.defineProperty({}, "v", getter) }, []), undefined);
	assert.equal(freeze({ ...sheet, A2: Object.defineProperty({ v: 1 }, "s", getter) }, []), undefined);
	assert.equal(freeze(sheet, Object.defineProperty([], "0", getter)), undefined);
	assert.equal(freeze(proxy(sheet), []), undefined);
	assert.equal(freeze(sheet, proxy([])), undefined);
	assert.equal(freeze({ ...sheet, A2: proxy({ v: 1 }) }, []), undefined);
	assert.equal(freeze({ ...sheet, A2: { v: proxy({}) } }, []), undefined);
	const revoked = Proxy.revocable({}, {});
	revoked.revoke();
	assert.equal(freeze(revoked.proxy, []), undefined);
	const snapshot = freeze(fixture(), ["same", "same", null]);
	assert.equal(verify(snapshot, proxy(expected)), false);
	assert.equal(verify(snapshot, [proxy(expected[0]), ...expected.slice(1)]), false);
	assert.equal(verify(snapshot, Object.defineProperty([...expected], "0", getter)), false);
	assert.equal(verify(snapshot, [Object.defineProperty({ ...expected[0] }, "sum", getter), ...expected.slice(1)]), false);
	assert.equal(called, 0);
});

test("spreadsheet-oracle verifier rejects every mismatch, incomplete/extra schema, forged snapshots and nonfinite aggregates", () => {
	const snapshot = freeze(fixture(), ["same", "same", null]);
	for (const field of Object.keys(expected[0])) {
		const changed = expected.map((entry) => ({ ...entry }));
		changed[0][field] = field === "name" ? "wrong" : changed[0][field] + 1;
		assert.equal(verify(snapshot, changed), false, `changed ${field}`);
		delete changed[0][field];
		assert.equal(verify(snapshot, changed), false, `missing ${field}`);
	}
	for (const actual of [null, {}, "stats", expected.slice(1), [...expected, expected[0]], [...expected].reverse(), new Array(3),
		Object.assign([...expected], { complete: true }), [{ ...expected[0], extra: true }, ...expected.slice(1)],
		[{ ...expected[0], [Symbol("extra")]: 1 }, ...expected.slice(1)], [Object.create(expected[0]), ...expected.slice(1)],
		[{ ...expected[0], count: "4" }, ...expected.slice(1)], [{ ...expected[0], sum: Infinity }, ...expected.slice(1)],
		[{ ...expected[0], name: { toString: () => "same" } }, ...expected.slice(1)]]) {
		assert.equal(verify(snapshot, actual), false);
	}
	for (const forged of [null, {}, { ...snapshot }, structuredClone(snapshot), { ...snapshot, lastRow: Infinity }]) {
		assert.throws(() => reference(forged), TypeError);
		assert.equal(verify(forged, expected), false);
	}
	const overflow = freeze({ "!ref": "A1:A3", A2: { v: Number.MAX_VALUE }, A3: { v: Number.MAX_VALUE } }, []);
	assert.throws(() => reference(overflow), RangeError);
	assert.equal(verify(overflow, [{ name: "列0", sum: Infinity, avg: Infinity, min: Number.MAX_VALUE, max: Number.MAX_VALUE, count: 2 }]), false);
});

test("spreadsheet-oracle exposes only bounded primitives and has no raw path, persistence, network or callback dependency", async () => {
	const secretPath = "/synthetic/not-a-real-workbook.xlsx";
	const sheet = { "!ref": "A1:A2", "!sourcePath": secretPath, A2: { v: 4, sourcePath: secretPath } };
	const snapshot = freeze(sheet, []);
	assert.deepEqual(Object.keys(snapshot).sort(), ["cells", "firstCol", "firstRow", "headers", "lastCol", "lastRow"]);
	assert.equal(JSON.stringify(snapshot).includes(secretPath), false);
	assert.equal(JSON.stringify(reference(snapshot)).includes(secretPath), false);
	assert.equal(verify(snapshot, reference(snapshot)), true);
	const imports = Object.values(compiled.metafile.outputs).flatMap((output) => output.imports.map((entry) => entry.path));
	assert.deepEqual(imports, ["node:util"], "only dependency is native proxy detection");
	const source = await readFile(sourceUrl, "utf8");
	assert.doesNotMatch(source, /\b(?:fetch|XMLHttpRequest|eval|require|import\s*\()\s*\(/);
	assert.doesNotMatch(source, /\b(?:process|localStorage|indexedDB|optimizer|candidate)\b/);
	assert.equal(freeze(secretPath, []), undefined, "API cannot open a path");
});
