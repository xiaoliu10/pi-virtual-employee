/** Screenshot byte ceiling (field 190, 2026-12-04): a 2.7 MB game frame at
 * quality 70 sailed past the flat token rate and was rejected only at the relay's
 * HTTP body limit (413). The ladder re-shoots at lower JPEG quality — never a
 * smaller size, because screenshot pixels map 1:1 to the coordinate tools. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { screenshotWithinCeiling, SCREENSHOT_MAX_BYTES } from "../src/browser/screenshot-ceiling.ts";

/** A fake shooter whose output size tracks quality the way JPEG really does. */
function shooter(bytesAt) {
	const calls = [];
	const shoot = async (quality) => {
		calls.push(quality);
		return Buffer.alloc(bytesAt(quality), 1);
	};
	return { shoot, calls };
}

test("a frame under the ceiling is returned on the first shot at the default quality", async () => {
	const { shoot, calls } = shooter(() => 120 * 1024);
	const buf = await screenshotWithinCeiling(shoot);
	assert.equal(buf.length, 120 * 1024);
	assert.deepEqual(calls, [70], "no wasted re-shots when the frame already fits");
});

test("an oversized frame steps down the ladder until it fits, dimensions untouched", async () => {
	// 2.7 MB at 70 → 1.4 MB at 50 → 520 KB at 35 → 300 KB at 25 (fits the 400 KB ceiling).
	const sizes = { 70: 2_700_000, 50: 1_400_000, 35: 520_000, 25: 300_000 };
	const { shoot, calls } = shooter((q) => sizes[q]);
	const buf = await screenshotWithinCeiling(shoot);
	assert.deepEqual(calls, [70, 50, 35, 25], "walks the ladder in order and stops at the first fitting rung");
	assert.equal(buf.length, 300_000);
	assert.ok(buf.length <= SCREENSHOT_MAX_BYTES);
});

test("the ladder refuses a frame that exceeds the cap at every quality", async () => {
	const { shoot, calls } = shooter(() => 2_000_000);
	await assert.rejects(() => screenshotWithinCeiling(shoot), /截图在最低 JPEG 质量下仍超过/);
	assert.deepEqual(calls, [70, 50, 35, 25]);
});

test("the ceiling is an argument, and a custom one is honoured", async () => {
	const sizes = { 70: 900_000, 50: 600_000, 35: 250_000, 25: 100 * 1024 };
	const { shoot, calls } = shooter((q) => sizes[q]);
	const buf = await screenshotWithinCeiling(shoot, 100 * 1024);
	assert.deepEqual(calls, [70, 50, 35, 25]);
	assert.equal(buf.length, 100 * 1024);
});

test("a shoot that throws propagates — the ceiling never swallows a capture failure", async () => {
	await assert.rejects(
		() => screenshotWithinCeiling(async () => { throw new Error("page closed"); }),
		/page closed/,
	);
});
