import type { DB } from "./sqlite.js";
import type { ImprovementBudgetStorage, ImprovementControlState } from "../engine/improvement/control.js";

/** Profile DB checkpoint. Cost/cooldown limits survive restarts and disable/re-enable. */
export class ImprovementBudgetStore implements ImprovementBudgetStorage {
	constructor(private readonly db: DB) {
		db.exec("CREATE TABLE IF NOT EXISTS improvement_control (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)");
	}
	load(): ImprovementControlState | undefined {
		const row = this.db.prepare("SELECT state FROM improvement_control WHERE id=1").get() as { state: string } | undefined;
		if (!row) return undefined;
		let state: unknown;
		try { state = JSON.parse(row.state); } catch { throw new Error("invalid-improvement-budget-checkpoint"); }
		return validate(state);
	}
	save(state: ImprovementControlState): void {
		const checked = validate(state);
		this.db.prepare("INSERT INTO improvement_control(id,state) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state").run(JSON.stringify(checked));
	}
}
function validate(value: unknown): ImprovementControlState {
	const invalid = (): never => { throw new Error("invalid-improvement-budget-checkpoint"); };
	if (!value || typeof value !== "object") return invalid();
	const state = value as ImprovementControlState;
	const integer = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
	if (state.version !== 1 || !integer(state.generation) || !state.daily || !integer(state.daily.count) || !integer(state.daily.resetAt) || !Array.isArray(state.attempts) || state.attempts.length > 1024) return invalid();
	const keys = new Set<string>();
	const attempts: ImprovementControlState["attempts"] = [];
	for (const entry of state.attempts) {
		if (!Array.isArray(entry) || entry.length !== 2) return invalid();
		const [key, attempt] = entry;
		if (typeof key !== "string" || !key || key.length > 200 || keys.has(key) || !attempt || !integer(attempt.count) || !integer(attempt.resetAt)) return invalid();
		keys.add(key);
		attempts.push([key, { count: attempt.count, resetAt: attempt.resetAt }]);
	}
	return { version: 1, generation: state.generation, daily: { count: state.daily.count, resetAt: state.daily.resetAt }, attempts };
}
