const RETAINED_BYTES = 256_000;
const PAGE_BYTES = 32_000;

export interface ObservationLogPage {
	output: string;
	offset: number;
	nextOffset: number;
	totalBytes: number;
	truncated: boolean;
	hasMore: boolean;
}

export interface ProcessLogObserver {
	append(text: string): void;
	closed(): void;
}

/** Independent, memory-only reference for the decoded stream, not process success. */
export class ProcessObservationOracle implements ProcessLogObserver {
	private bytes: Uint8Array | undefined = new Uint8Array(RETAINED_BYTES);
	private totalBytes = 0;
	private childClosed = false;

	append(text: string): void {
		if (!this.bytes || !text) return;
		const encoded = Buffer.from(text, "utf8");
		const nextTotal = this.totalBytes + encoded.length;
		if (!Number.isSafeInteger(nextTotal)) throw new RangeError("Observation byte count exceeds safe integer range");
		const kept = encoded.subarray(Math.max(0, encoded.length - RETAINED_BYTES));
		const writeAt = (nextTotal - kept.length) % RETAINED_BYTES;
		const firstLength = Math.min(kept.length, RETAINED_BYTES - writeAt);
		this.bytes.set(kept.subarray(0, firstLength), writeAt);
		this.bytes.set(kept.subarray(firstLength), 0);
		this.totalBytes = nextTotal;
	}

	closed(): void {
		if (this.bytes) this.childClosed = true;
	}

	state(): { totalBytes: number; retainedFrom: number; closed: boolean } {
		return {
			totalBytes: this.totalBytes,
			retainedFrom: Math.max(0, this.totalBytes - RETAINED_BYTES),
			closed: this.childClosed,
		};
	}

	page(requestedOffset: number): ObservationLogPage {
		if (!this.bytes) throw new Error("Process observation oracle is disposed");
		if (!Number.isSafeInteger(requestedOffset) || requestedOffset < 0) {
			throw new RangeError("Observation offset must be a nonnegative safe integer");
		}
		const { retainedFrom } = this.state();
		const requested = Math.min(this.totalBytes, Math.max(retainedFrom, requestedOffset));
		// Walk code points forward, independently of CommandSession's boundary scanner.
		// Retention can discard a lead byte, so ignore any orphan continuation prefix.
		const widthAt = (offset: number): number => {
			const lead = this.bytes![offset % RETAINED_BYTES];
			return lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 0;
		};
		let start = retainedFrom;
		while (start < this.totalBytes) {
			const width = widthAt(start);
			if (width && start >= requested) break;
			start += width || 1;
		}
		let end = start;
		const limit = Math.min(this.totalBytes, start + PAGE_BYTES);
		while (end < limit) {
			const width = widthAt(end);
			if (!width || end + width > limit) break;
			end += width;
		}
		const outputBytes = Buffer.alloc(end - start);
		for (let i = 0; i < outputBytes.length; i++) outputBytes[i] = this.bytes[(start + i) % RETAINED_BYTES];
		return {
			output: outputBytes.toString("utf8"),
			offset: start,
			nextOffset: end,
			totalBytes: this.totalBytes,
			truncated: requestedOffset < retainedFrom,
			hasMore: end < this.totalBytes,
		};
	}

	verify(page: ObservationLogPage, requestedOffset: number): boolean {
		if (!this.bytes) return false;
		try {
			const expected = this.page(requestedOffset);
			// Inspect data descriptors so accessors cannot change the page during verification.
			const descriptors = Object.getOwnPropertyDescriptors(page);
			const keys = Object.keys(expected) as (keyof ObservationLogPage)[];
			return Reflect.ownKeys(descriptors).length === keys.length && keys.every((key) => {
				const descriptor = descriptors[key];
				return descriptor && "value" in descriptor && descriptor.value === expected[key];
			});
		} catch {
			return false;
		}
	}

	/** Refuse reads after disposal; late passive notifications cannot recreate the buffer. */
	dispose(): void {
		this.bytes?.fill(0);
		this.bytes = undefined;
		this.totalBytes = 0;
	}
}
