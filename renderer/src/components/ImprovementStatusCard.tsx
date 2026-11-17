import { useEffect, useState } from "react";
import { api } from "../lib/ipc";
import type { ImprovementStatus } from "../../../src/engine/improvement/runtime";

const states: Record<string, string> = {
	observed: "已发现", diagnosed: "已诊断", candidate: "候选已生成", evaluating: "验证中",
	eligible: "离线验证通过", trial: "试用中", promoted: "已应用", rejected: "验证未通过",
	quarantined: "已隔离", cancelled: "已取消", "rolled-back": "已回退",
};
const diagnostics: Record<string, string> = {
	"run-evidence-unavailable": "运行记录暂时无法保存", "terminal-evidence-unavailable": "执行结果暂时无法保存",
	"telemetry-evidence-unavailable": "任务诊断记录暂时无法保存",
	"history-unavailable": "历史记录暂时无法读取", "recovery-unavailable": "版本回退暂时无法完成，请检查运行记录",
};

export function ImprovementStatusCard() {
	const [status, setStatus] = useState<ImprovementStatus | null>(null);
	const [error, setError] = useState(false);
	const [refresh, setRefresh] = useState(0);
	const [rollingBack, setRollingBack] = useState<string | null>(null);
	const [rollbackMessage, setRollbackMessage] = useState("");
	const rollback = async (issueId: string) => {
		setRollingBack(issueId);
		try {
			const result = await api.rollbackImprovement(issueId);
			setRollbackMessage(result.ok ? "已回退，后续任务使用稳定版本。已完成的业务操作不受回退影响。" : "暂时无法回退，请刷新状态后重试。");
			setRefresh(value => value + 1);
		} catch { setRollbackMessage("回退失败，请检查运行记录。"); }
		finally { setRollingBack(null); }
	};
	useEffect(() => {
		let alive = true;
		let pending = false;
		const load = async () => {
			if (pending) return;
			pending = true;
			try { const next = await api.getImprovementStatus(); if (alive) { setStatus(next); setError(false); } }
			catch { if (alive) setError(true); }
			finally { pending = false; }
		};
		void load();
		const timer = setInterval(() => { void load(); }, 5000);
		return () => { alive = false; clearInterval(timer); };
	}, [refresh]);
	const label = !status ? "正在读取状态" : !status.configuredEnabled ? "已关闭"
		: status.storageFailed ? "已暂停：预算记录不可用"
		: status.running ? "正在处理改进作业"
		: status.foregroundBusy ? "等待业务任务空闲" : status.queued ? "有待处理的改进" : "等待新的任务证据";
	return <section aria-label="持续改进运行状态" className="rounded-2xl border border-slate-200 bg-slate-50/70 px-5 py-4">
		<div className="flex items-center justify-between gap-3">
			<h2 className="text-sm font-medium text-slate-700">运行状态</h2>
			<button type="button" onClick={() => setRefresh(value => value + 1)} className="rounded-md px-2 py-1 text-xs text-blue-600 hover:bg-blue-50">刷新</button>
		</div>
		<p role="status" className={`mt-2 text-sm ${error ? "text-red-600" : "text-slate-700"}`}>{error ? "状态读取失败，下面的信息可能已过期。" : label}</p>
		{rollbackMessage && <p role="status" className="mt-2 text-xs text-slate-600">{rollbackMessage}</p>}
		{status && <>
			<dl className="mt-3 grid grid-cols-3 gap-3 text-xs">
				<div><dt className="text-slate-500">运行中的进程</dt><dd className="mt-1 font-medium text-slate-700">{status.activeRuns}</dd></div>
				<div><dt className="text-slate-500">排队的改进</dt><dd className="mt-1 font-medium text-slate-700">{status.queued}</dd></div>
				<div><dt className="text-slate-500">最近记录</dt><dd className="mt-1 text-slate-700">{status.lastActivityAt ? new Date(status.lastActivityAt).toLocaleTimeString() : "暂无"}</dd></div>
			</dl>
			{status.diagnostics.length > 0 && <ul className="mt-3 space-y-1 text-xs text-amber-700">{status.diagnostics.map(code => <li key={code}>{diagnostics[code] ?? "持续改进服务需要检查"}</li>)}</ul>}
			<div className="mt-4 border-t border-slate-200 pt-3">
				<div className="text-xs font-medium text-slate-600">最近发现与改进</div>
				{status.issues.length === 0 ? <p className="mt-2 text-xs text-slate-500">尚无改进记录；这不代表所有任务都已验证通过。</p>
					: <ul className="mt-2 space-y-3">{status.issues.slice(0, 5).map(issue => <li key={issue.id} className="text-xs">
						<div className="flex items-start justify-between gap-3"><span className="break-words text-slate-700">{issue.title}</span><span className="shrink-0 text-slate-500">{issue.reason === "offline-only-no-trustworthy-natural-oracle" ? "仅建议：缺少业务验收" : states[issue.state] ?? issue.state}</span></div>
						<div className="mt-1 text-slate-500">发现 {issue.detections} 次 · {issue.evidenceRefs.length} 条证据引用</div>
						{status.deployments?.filter(d => d.issueId === issue.id).map(d => <p key={d.versionId} className="mt-1 text-slate-500">实际验收样本：通过 {d.naturalSamples.passed ?? 0} · 失败 {d.naturalSamples.failed ?? 0} · 未知 {d.naturalSamples.unknown ?? 0}</p>)}
						{(issue.state === "trial" || issue.state === "promoted") && <button type="button" disabled={rollingBack !== null} onClick={() => { void rollback(issue.id); }} className="mt-2 rounded border border-slate-300 bg-white px-2 py-1 text-slate-700 disabled:opacity-50">{rollingBack === issue.id ? "回退中…" : "回退改进"}</button>}
					</li>)}</ul>}
			</div>
		</>}
	</section>;
}
