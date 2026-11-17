import { types } from "node:util";

const MAX_CELLS = 200_000;
const MAX_KEYS = 200_000;
const MAX_STRING_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 1_048_576;
const MAX_COLS = 16_384;
const snapshots = new WeakSet<object>();
const statFields = ["name", "sum", "avg", "min", "max", "count"] as const;

type SnapshotCell = Readonly<{ t?: string; v?: unknown; w?: string; f?: string }>;

export interface SpreadsheetStat {
	name: unknown;
	sum: number;
	avg: number;
	min: number;
	max: number;
	count: number;
}

/** Coordinates are zero-based, inclusive, and headers are relative to firstCol. */
export interface SpreadsheetSnapshot {
	readonly firstRow: number;
	readonly lastRow: number;
	readonly firstCol: number;
	readonly lastCol: number;
	readonly headers: readonly unknown[];
	readonly cells: Readonly<Record<string, SnapshotCell>>;
}

function plainRecord(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || types.isProxy(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === null || prototype === Object.prototype;
}

function primitive(value: unknown): boolean {
	return value === null || value === undefined || typeof value === "string" ||
		typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

function address(key: string): { row: number; col: number } | undefined {
	if (key.length > 10) return undefined;
	const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(key);
	if (!match) return undefined;
	let col = 0;
	for (const letter of match[1]) col = col * 26 + letter.charCodeAt(0) - 64;
	const row = Number(match[2]);
	return row <= MAX_ROWS && col <= MAX_COLS ? { row: row - 1, col: col - 1 } : undefined;
}

function columnName(col: number): string {
	let name = "";
	for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) {
		name = String.fromCharCode(65 + (n - 1) % 26) + name;
	}
	return name;
}

/**
 * Memory-only trust boundary. Reject out-of-range cells, accessors and proxies without
 * invoking user code. Ignore data-only SheetJS metadata; retain only t/v/w/f primitives.
 * This certifies a parsed snapshot, not export completeness or formula recalculation.
 */
export function freezeSpreadsheetSnapshot(
	sheet: Record<string, unknown>, headers: readonly unknown[],
): SpreadsheetSnapshot | undefined {
	try {
		let stringBytes = 0;
		const budgetString = (value: unknown): void => {
			if (typeof value !== "string") return;
			if (value.length > MAX_STRING_BYTES) throw new RangeError("Spreadsheet string budget exceeded");
			stringBytes += Buffer.byteLength(value, "utf8");
			if (stringBytes > MAX_STRING_BYTES) throw new RangeError("Spreadsheet string budget exceeded");
		};
		const dataProperties = (value: Record<string, unknown>): Map<string, unknown> => {
			const keys = Reflect.ownKeys(value);
			if (keys.length > MAX_KEYS) throw new RangeError("Spreadsheet key budget exceeded");
			const data = new Map<string, unknown>();
			for (const key of keys) {
				if (typeof key !== "string" || ["__proto__", "prototype", "constructor"].includes(key)) {
					throw new TypeError("Unsupported spreadsheet key");
				}
				const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
				if (!("value" in descriptor)) throw new TypeError("Spreadsheet accessors are unsupported");
				budgetString(key);
				budgetString(descriptor.value);
				data.set(key, descriptor.value);
			}
			return data;
		};
		if (!plainRecord(sheet)) return undefined;
		const properties = dataProperties(sheet);
		const ref = properties.get("!ref");
		if (typeof ref !== "string" || ref.length > 21) return undefined;
		const parts = ref.split(":");
		if (parts.length > 2) return undefined;
		const start = address(parts[0]);
		const end = address(parts[1] ?? parts[0]);
		if (!start || !end || start.row > end.row || start.col > end.col) return undefined;
		const width = end.col - start.col + 1;
		if ((end.row - start.row + 1) * width > MAX_CELLS) return undefined;
		if (types.isProxy(headers) || !Array.isArray(headers) || Object.getPrototypeOf(headers) !== Array.prototype) return undefined;
		const length = Object.getOwnPropertyDescriptor(headers, "length")!.value as number;
		if (length > width) return undefined;
		const headerKeys = Reflect.ownKeys(headers);
		if (headerKeys.length > length + 1) return undefined;
		for (const key of headerKeys) {
			if (key === "length") continue;
			if (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= length) return undefined;
			const descriptor = Object.getOwnPropertyDescriptor(headers, key)!;
			if (!("value" in descriptor) || !primitive(descriptor.value)) return undefined;
		}
		const copiedHeaders: unknown[] = [];
		for (let i = 0; i < length; i++) {
			const value = Object.getOwnPropertyDescriptor(headers, String(i))?.value;
			budgetString(value);
			copiedHeaders.push(value);
		}
		const cells: Record<string, SnapshotCell> = Object.create(null);
		for (const [key, value] of properties) {
			if (key.startsWith("!")) continue;
			const position = address(key);
			if (!position || position.row < start.row || position.row > end.row ||
				position.col < start.col || position.col > end.col || !plainRecord(value)) return undefined;
			const fields = dataProperties(value);
			const cell: { t?: string; v?: unknown; w?: string; f?: string } = Object.create(null);
			for (const field of ["t", "v", "w", "f"] as const) {
				if (!fields.has(field)) continue;
				const content = fields.get(field);
				if (field === "v") {
					if (!primitive(content)) return undefined;
					cell.v = content;
				} else {
					if (content !== undefined && typeof content !== "string") return undefined;
					if (field === "t" && content !== undefined && !["n", "s", "str", "b", "e", "z"].includes(content)) return undefined;
					cell[field] = content;
				}
			}
			cells[key] = Object.freeze(cell);
		}
		const snapshot = Object.freeze({
			firstRow: start.row, lastRow: end.row, firstCol: start.col, lastCol: end.col,
			headers: Object.freeze(copiedHeaders), cells: Object.freeze(cells),
		});
		snapshots.add(snapshot);
		return snapshot;
	} catch {
		return undefined;
	}
}

/** Independent dense row-major reference; only freezer-produced snapshots are accepted. */
export function referenceSpreadsheetStats(snapshot: SpreadsheetSnapshot): SpreadsheetStat[] {
	if (!snapshots.has(snapshot)) throw new TypeError("Expected an original frozen spreadsheet snapshot");
	const { firstRow, lastRow, firstCol, lastCol } = snapshot;
	// Defense before loops even though the immutable freezer already enforces these bounds.
	if (![firstRow, lastRow, firstCol, lastCol].every(Number.isInteger) || firstRow < 0 ||
		lastRow >= MAX_ROWS || firstCol < 0 || lastCol >= MAX_COLS || firstRow > lastRow || firstCol > lastCol ||
		(lastRow - firstRow + 1) * (lastCol - firstCol + 1) > MAX_CELLS) throw new RangeError("Invalid spreadsheet bounds");
	const columns = Array.from({ length: lastCol - firstCol + 1 }, (_, index) => ({
		name: snapshot.headers[index] ?? `列${firstCol + index}`,
		sum: 0, avg: 0, min: Infinity, max: -Infinity, count: 0,
	}));
	const labels = columns.map((_, index) => columnName(firstCol + index));
	for (let row = firstRow + 1; row <= lastRow; row++) {
		for (let col = firstCol; col <= lastCol; col++) {
			const cell = snapshot.cells[`${labels[col - firstCol]}${row + 1}`];
			if (!cell || cell.t === "e" || cell.t === "b" || cell.t === "z") continue;
			let value = cell.v;
			if (typeof value === "string") {
				const text = value.trim().replace(/[,，]/g, "");
				if (!text) continue;
				value = Number(text);
			}
			if (typeof value !== "number" || !Number.isFinite(value)) continue;
			const stat = columns[col - firstCol];
			stat.sum += value;
			if (!Number.isFinite(stat.sum)) throw new RangeError("Nonfinite spreadsheet aggregate");
			stat.count++;
			stat.min = Math.min(stat.min, value);
			stat.max = Math.max(stat.max, value);
		}
	}
	return columns.filter((stat) => {
		if (!stat.count) return false;
		stat.avg = stat.sum / stat.count;
		return true;
	});
}

/** Developer-owned full-output check: no tolerance, missing fields, getters or extra data. */
export function verifySpreadsheetStats(snapshot: SpreadsheetSnapshot, actual: unknown): boolean {
	try {
		const expected = referenceSpreadsheetStats(snapshot);
		if (types.isProxy(actual) || !Array.isArray(actual) || Object.getPrototypeOf(actual) !== Array.prototype) return false;
		if (Object.getOwnPropertyDescriptor(actual, "length")?.value !== expected.length ||
			Reflect.ownKeys(actual).length !== expected.length + 1) return false;
		for (let index = 0; index < expected.length; index++) {
			const entry = Object.getOwnPropertyDescriptor(actual, String(index));
			if (!entry || !("value" in entry) || !plainRecord(entry.value)) return false;
			if (Reflect.ownKeys(entry.value).length !== statFields.length) return false;
			for (const field of statFields) {
				const descriptor = Object.getOwnPropertyDescriptor(entry.value, field);
				if (!descriptor || !("value" in descriptor) || !Object.is(descriptor.value, expected[index][field])) return false;
				if (field !== "name" && (typeof descriptor.value !== "number" || !Number.isFinite(descriptor.value))) return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}
