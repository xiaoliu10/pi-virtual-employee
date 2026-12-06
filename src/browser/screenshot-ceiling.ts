// Cap raw JPEG bytes before Base64 adds roughly one third to the payload.
export const SCREENSHOT_MAX_BYTES = 400 * 1024;
const SCREENSHOT_QUALITY_LADDER = [70, 50, 35, 25];

/** Lower JPEG quality until the image fits, preserving viewport coordinates. */
export async function screenshotWithinCeiling(shoot: (quality: number) => Promise<Buffer>, maxBytes = SCREENSHOT_MAX_BYTES): Promise<Buffer> {
	for (const quality of SCREENSHOT_QUALITY_LADDER) {
		const frame = await shoot(quality);
		if (frame.length <= maxBytes) return frame;
	}
	throw new Error(`截图在最低 JPEG 质量下仍超过 ${maxBytes} 字节，已省略。可尝试读取页面文本，无法核实的画面请如实说明。`);
}
