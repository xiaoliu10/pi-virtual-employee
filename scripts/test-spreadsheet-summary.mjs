import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import XLSX from "xlsx";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundleDir = mkdtempSync(join(root, "node_modules/.spreadsheet-summary-"));
const work = mkdtempSync(join(tmpdir(), "ve-spreadsheet-summary-"));
process.on("exit", () => {
	rmSync(bundleDir, { recursive: true, force: true });
	rmSync(work, { recursive: true, force: true });
});
await build({
	stdin: {
		contents: `export { createDownloadTools, numericColumnStats } from "./src/engine/tools/downloads.ts";
			export { DownloadService } from "./src/downloads/download-service.ts";`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(bundleDir, "tools.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	logLevel: "silent",
	plugins: [{ name: "expose-summary-for-contract-test", setup(builder) {
		builder.onLoad({ filter: /downloads[.]ts$/ }, args => ({
			contents: readFileSync(args.path, "utf8") + "\nexport { numericColumnStats };", loader: "ts", resolveDir: dirname(args.path),
		}));
	} }],
});
const { createDownloadTools, DownloadService, numericColumnStats } = await import(pathToFileURL(join(bundleDir, "tools.mjs")).href);
const managed = join(work, "downloads");
const allowed = join(work, "allowed");
mkdirSync(managed);
mkdirSync(allowed);
const downloads = new DownloadService({ all: () => ({ downloads: { dir: managed }, filesystem: { allowedDirs: [allowed] } }) }, work, {});
const inspect = createDownloadTools(downloads, {}).find((tool) => tool.name === "inspect_spreadsheet");
assert.ok(inspect);
const text = (result) => result.content.map((part) => part.text ?? "").join("\n");

function fixture(path, origin = "A1") {
	const sheet = XLSX.utils.aoa_to_sheet([]);
	XLSX.utils.sheet_add_aoa(sheet, [
		["Group", "Amount", "Rate"],
		["alpha", 1000.25, 0.125],
		["alpha", -20.5, 0.375],
		["alpha", 0, null],
		["alpha", "1,000", null],
		["alpha", null, null],
		["alpha", " ", null],
		["alpha", true, null],
		["alpha", "not numeric", null],
		["alpha", null, null],
		["alpha", null, null],
		["alpha", null, null],
		["empty", null, null],
		["empty", "", null],
		[null, 2, null],
	], { origin });
	const start = XLSX.utils.decode_cell(origin);
	const addr = (r, c) => XLSX.utils.encode_cell({ r: start.r + r, c: start.c + c });
	sheet[addr(1, 1)].z = '"$"#,##0.00';
	sheet[addr(2, 1)].z = '0'; // formatted -20 must not replace raw -20.5
	sheet[addr(1, 2)].z = "0%";
	sheet[addr(2, 2)].z = "0%";
	sheet[addr(9, 1)] = { t: "e", v: 7 }; // #DIV/0!, numeric error code must be excluded
	sheet[addr(10, 1)] = { t: "n", f: "1+2", v: 3 };
	sheet[addr(11, 1)] = { t: "n", f: "5+6" }; // no cached result: do not evaluate
	// sheet_add_aoa starts its range at A1 on an empty sheet; pin the real used range.
	sheet["!ref"] = `${origin}:${addr(14, 2)}`;
	const wb = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(wb, sheet, "Data");
	XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Other"], [99]]), "Second");
	XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([]), "Empty");
	XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Group", "Amount"]]), "HeaderOnly");
	XLSX.writeFile(wb, path);
	return path;
}
const ordinary = fixture(join(managed, "ordinary.xlsx"));
const shifted = fixture(join(allowed, "shifted.xlsx"), "C4");
const outside = fixture(join(work, "outside.xlsx"));
const call = (params = {}) => inspect.execute("spreadsheet-test", { path: ordinary, mode: "summary", ...params });

// Independent expectations: eligible alpha numbers = 1000.25, -20.5, 0, 1000, cached 3.
const expected = { sum: 1982.75, avg: 396.55, min: -20.5, max: 1000.25, count: 5 };
for (const [aggFunc, value] of Object.entries(expected)) {
	test(`inspect_spreadsheet grouped ${aggFunc} uses raw numbers and eligible numeric count`, async () => {
		const result = await call({ groupBy: "Group", aggColumn: "Amount", aggFunc });
		assert.equal(result.details.ok, true, text(result));
		const groups = new Map(result.details.groups);
		assert.equal(groups.get("alpha").value, value);
		assert.equal(groups.get("alpha").count, 11, "count is group row count, including nonnumeric cells");
		assert.equal(groups.get("alpha").numericCount, 5);
		assert.equal(groups.get("empty").value, ["sum", "count"].includes(aggFunc) ? 0 : null);
		assert.equal(groups.get("empty").numericCount, 0);
		assert.equal(groups.get("empty").min, null);
		assert.equal(groups.get("empty").max, null);
		assert.equal(groups.get("").count, 1, "blank group is retained");
		assert.match(text(result), /\(空\)：1 行/);
		if (["avg", "min", "max"].includes(aggFunc)) assert.match(text(result), /empty：2 行.*=—/);
		if (aggFunc === "count") assert.match(text(result), /Amount数值计数=5/);
	});
}

test("inspect_spreadsheet count without aggColumn counts rows; missing numeric column refuses other functions", async () => {
	const result = await call({ groupBy: "Group" });
	assert.equal(result.details.ok, true);
	assert.equal(new Map(result.details.groups).get("alpha").value, 11);
	for (const aggFunc of ["sum", "avg", "min", "max"]) {
		const invalid = await call({ groupBy: "Group", aggFunc });
		assert.equal(invalid.details.ok, false);
		assert.match(text(invalid), /aggColumn/);
	}
});

const expectedStats = [
	{ name: "Amount", sum: 1984.75, avg: 1984.75 / 6, min: -20.5, max: 1000.25, count: 6 },
	{ name: "Rate", sum: 0.5, avg: 0.25, min: 0.125, max: 0.375, count: 2 },
];
for (const [name, path] of [["A1", ordinary], ["C4", shifted]]) {
	test(`inspect_spreadsheet numericColumnStats at ${name} preserves raw numeric values and header names`, async () => {
		const result = await call({ path });
		assert.equal(result.details.ok, true, text(result));
		assert.deepEqual(result.details.stats, expectedStats);
		assert.match(text(result), /数值个数=6/);
	});
}

test("shifted nullish headers retain absolute column fallback across the baseline seam", () => {
	const sheet = { "!ref": "C3:C4", C4: { t: "n", v: 5 } };
	for (const headers of [[null], []]) {
		assert.deepEqual(numericColumnStats(sheet, { headers, totalRows: 2 }),
			[{ name: "列2", sum: 5, avg: 5, min: 5, max: 5, count: 1 }]);
	}
});

test("inspect_spreadsheet group/aggregate column offsets follow C4 !ref and header lookup remains case insensitive", async () => {
	const result = await call({ path: shifted, groupBy: " group ", aggColumn: " amount ", aggFunc: "avg" });
	assert.equal(result.details.ok, true, text(result));
	assert.equal(result.details.groupCount, 3);
	const alpha = new Map(result.details.groups).get("alpha");
	assert.equal(alpha.value, 396.55);
	assert.equal(alpha.numericCount, 5);
	assert.equal(alpha.count, 11);
});

test("inspect_spreadsheet preview keeps currency/percentage formatting and shifted range", async () => {
	const result = await call({ path: shifted, mode: "preview", limit: 2 });
	assert.equal(result.details.ok, true);
	assert.equal(result.details.rows, 15, "existing metadata includes the header row");
	assert.equal(result.details.cols, 3);
	assert.match(text(result), /\[0\] Group.*\[1\] Amount.*\[2\] Rate/);
	assert.match(text(result), /alpha \| \$1,000\.25 \| 13%/);
	assert.match(text(result), /alpha \| -20 \| 38%/);
	assert.match(text(result), /前 2 行样本/);
});

for (const mode of ["preview", "summary"]) {
	test(`inspect_spreadsheet ${mode} explicitly refuses a missing sheet`, async () => {
		const result = await call({ mode, sheet: "Missing" });
		assert.equal(result.details.ok, false);
		assert.match(text(result), /未找到工作表「Missing」/);
		assert.match(text(result), /Data.*Second/);
		assert.equal(result.details.stats, undefined);
	});
}

test("inspect_spreadsheet honors existing explicit sheets and returns no invented data for empty/header-only sheets", async () => {
	const second = await call({ sheet: "Second" });
	assert.deepEqual(second.details.stats, [{ name: "Other", sum: 99, avg: 99, min: 99, max: 99, count: 1 }]);
	for (const sheet of ["Empty", "HeaderOnly"]) {
		const result = await call({ sheet });
		assert.equal(result.details.ok, true);
		assert.deepEqual(result.details.stats, []);
	}
});

test("inspect_spreadsheet continues to refuse inaccessible paths before parsing", async () => {
	for (const path of [outside, join(work, "missing.xlsx"), join(managed, "..", "outside.xlsx")]) {
		const result = await call({ path });
		assert.equal(result.details.ok, false);
		assert.match(text(result), /不在可读取范围内/);
	}
});

test("inspect_spreadsheet refuses nonexistent group/aggregation headers", async () => {
	for (const params of [{ groupBy: "Absent" }, { groupBy: "Group", aggColumn: "Absent" }]) {
		const result = await call(params);
		assert.equal(result.details.ok, false);
		assert.match(text(result), /未找到.*列/);
	}
});
