# VE continuous improvement / 持续改进（已批准实施方案）

Status: implementation in progress. No release authorization. This document records the user-approved scope; completion requires behavioral evidence, not the presence of modules.

## Objective

Improve correctness, reliability, capabilities, safety, efficiency, user experience and maintainability using real task outcomes and scoped user feedback. Reuse telemetry/my_stats, propose_improvement, prompt_lab, knowledge and skills. The prior PR #224 is not accepted as a substitute: deleting sleep is neither broad optimization nor proof of business equivalence.

## Product contract

- Profile-scoped `rsi.enabled` defaults to false. Settings and administrator conversation management use the same persisted setting. Never infer broader authorization from the old `rsi.scriptEfficiency.enabled` value.
- Enabled means automatic discovery, diagnosis, candidate generation, independent evaluation, limited adoption and promotion within authorized scope, without per-candidate approval. Insufficient evidence preserves the stable version and records a reason.
- Disabling cancels queued/cancellable experiments and invalidates the generation; late results cannot apply, including after re-enable. Active business runs retain their selected versions. Rollback/status remain available. Monitoring an already-started trial can finish protective recovery.
- Optimizer cannot enable itself, increase budget/permission, weaken tests or alter evaluators, immutable guards, application kernel or release pipeline. Such findings become development proposals.
- New capability within existing permissions is eligible after validation; new access/credentials/external integrations require separate authorization.
- Scope feedback and artifacts by profile, task family and conversation/person where appropriate; a local preference must not silently become global.

## Reuse and gaps

Existing: turn/tool telemetry and failure clustering; Markdown improvement proposals; prompt lab score/apply/history/rollback; KB and skills; development release gates.
Required fixes: prompt lab caches by evaluation input rather than one reply for all inputs; no unscored or stale candidate application; persist actual before/after scores; bind approval to source/baseline/case/environment hashes. Isolated conversation is not an execution sandbox: evaluator runs with no production tools or secrets.
Background mining discovers future work; RSI discovers improvements to behavior. Keep their switches and semantics separate.

## Two loops

Business: resolve and pin version bundle -> execute -> verify business outcome -> completed/waiting/failed.
Improvement: evidence -> grouped issue -> candidate -> frozen evaluation -> eligible trial -> promoted or quarantined/rolled back.
No rewriting active versions. Raw process exit is evidence, never sufficient business success. Background processes retain leases until actual exit; off-state memory tracking must not require optimization IO. Run parameters are private per invocation.

## Evaluation and safety

Every candidate declares problem, family/environment/input scope, objective, invariants, evidence and recovery. Freeze the contract before generating candidate. Include withheld/negative tests. Correctness and safety gates precede benefit comparison; no weighted-score excuse for critical regressions.

Data transformations use frozen input and semantic expected outputs. Query/UI uses isolated snapshots/fixtures with slow/error states. Writes use isolated environment or write stubs, checking targets/order/count/idempotency. Interaction evaluates independent scenario responses and action evidence. New skills require end-to-end tests and out-of-scope behavior. Static checks/model review are supporting evidence, not business correctness. Production old/new double-writes are forbidden.

Trials run only on fitting naturally occurring tasks after validation. Critical failure quarantines candidate and changes future selections to stable. Read-only work may retry within budget; writes need verified idempotency/checkpoints. Unknown side effects require reconciliation, never blind replay. Rollback of files cannot undo business effects. Avoid repeating known failed candidates. Preserve versions referenced by active runs and stable/trial/rollback pointers.

## Records and visibility

Unify issue, experiment, evidence, evaluation receipt, deployment/version and outcome references using profile/task/run/conversation/process/tool/skill-version identifiers. Keep raw credentials out; bounded sanitized summaries and private artifacts. Reuse KB/skills for learned procedures rather than create another memory store.

Expose status, last activity, paused reason, pending/failed/applied/rolled-back changes, evidence and sample limits through UI and conversation. Aggregate routine updates; send task-affecting failures to the source conversation.

## Resources

Single optimization job per profile; initial maximum two candidates per issue per cycle then cooldown; bound calls/time/cost/storage. Foreground work has priority; no production browser focus use for experiments. Natural completion and correction events trigger cheap filtering with bounded recovery scans. Budget limits are policy, not candidate-editable settings.

## Ordered delivery / acceptance

1. Fix prompt lab isolation, mandatory evaluated-candidate apply, receipts, score history and registry regression coverage.
2. Shared improvement records and trustworthy execution lifetimes, including actual background completion, outcome unknown state and run identity.
3. Default-off switch plus restricted jobs with budget, cancellation/generation, dedupe/cooldown and visible status.
4. Stable bundles, per-run selection/parameters, atomic promotion, crash reconciliation, quarantine and safe recovery.
5. Cross-dimensional validation: long-wait/continuous execution; business reliability or safety; interaction or reusable capability. Each requires baseline evidence, evaluated candidate, later reuse and failure-injection recovery.
6. Limited natural task observation before wider adoption. Offline fixtures are not claims of production improvement; do not enable deployment/prod writes without authorization.

All changes stay in independent branches and reviewed OPEN PRs. No automatic merge/release. Run relevant behavior tests, full test:all, typecheck and verify:immutable; report existing failures honestly.

## Implementation evidence checkpoint (2026-11-17)

This is a progress matrix, not full acceptance. Frozen implementation `d085d09` passed all 162 suites (2011 reported tests), typecheck, immutable verification (16 unchanged regions), and build. A prior attempt was interrupted by the tool wrapper timeout and was not counted as passed. Focused independent source rereview found the three recovery/registration blockers resolved; it did not run tests.

| Area | Implemented behavior | Evidence and remaining boundary |
| --- | --- | --- |
| Prompt lab | Input-specific scoring, frozen receipts, stale/unevaluated apply refusal, transactional history/config | Fixture prompt omits live memory, skills, persona and extra instructions; reply evaluation has no tools. It does not prove full live prompt equivalence. Global rule apply still uses the existing explicit administrator action. |
| Process lifetime | Shared actual-start/close observation, separate process/business outcomes, private per-run parameter files | Real child-process and registered-tool tests cover background lifetime and cleanup. Unknown restart files/pins are retained conservatively. |
| Control | Default-off profile setting, persistent budgets/generation, single optimizer, live foreground check | Disable invalidates pending adoption; current business versions remain pinned. Capacity exhaustion stops new work. |
| Versions and recovery | Immutable bundles, scope-bound quarantine, trial/promotion, failed-ancestor rollback, persisted settlement recovery | Fault injection covers lost completion closures, corrupted predecessors and late failures across generations. No business replay or side-effect undo. |
| Document metadata presentation | Natural observation, bounded policy candidate, exact typed projection oracle, trial/reuse/rollback | Registered list_documents test uses one query per request. Offline representative UTF-8 bytes decrease; token cost, latency and user preference remain unmeasured. |
| Directory reads | Bounded metadata concurrency and offline fixture evaluation | Recommendation only: no trustworthy natural completeness oracle for a concurrently changing filesystem. No automatic trial/promotion. |
| Workflow policies | Closed data interpreter and frozen multidimensional cases | Fixture-only evidence; this is not a production script sandbox or completed long-wait/reliability pilot. |
| Background script observation | Actual decoded stream oracle, scoped latest/unread policy, per-process pin, close-and-drain acceptance, protective read recovery | Registered tools and real local processes reproduce omitted startup logs, trial continuous pages, and reuse in a distinct process while disabled. This proves generated tool-return bytes only; scripts deliberately exit nonzero and their external business outcome is not upgraded. |
| Read-only spreadsheet extraction | Correct raw/cached numeric aggregation, fixed grouped functions/offset headers, independent frozen-snapshot oracle, closed dense/sparse policy, natural request trial/reuse | Real XLSX tool tests verify numeric counts, totals, means and extrema while preserving source bytes. Candidate traverses populated cells in numeric row order. Snapshot bounds and unsupported cases retain the corrected baseline; remote export completeness and formula freshness are not certified. |
| Settings UI | Enable/save, disable, rollback while disabled, samples, stale-status warning | Real React UI in a browser with mocked IPC. Packaged Electron integration and app-restart persistence are not established by this UI test. |

Observation pilot limits: no second script execution or business replay; explicit offsets retain their original meaning; overflow or incomplete reads cannot pass completeness. A profile retains at most sixteen attached observation buffers (256000 bytes each) until session disposal/eviction, so exhausted capacity falls back to existing explicit-cursor behavior. The coordinator promotes after one accepted natural session; later distinct-session reuse is tested separately. No downstream delivery acknowledgement, model comprehension, human response or external task correctness is inferred.

The next user-selected pilot is read-only data extraction. Supported numeric summaries freeze at most 200000 declared cells with a 2 MiB string budget and verify exact statistics against an independent row-major reference. Only a closed data policy changes traversal; no generated program is executed. Existing grouped-summary correctness fixes apply regardless of RSI. Reported cell-visit counts exclude snapshot enumeration/sorting and do not imply latency improvement; the independent verifier adds its own bounded scans. The parser and already-loaded workbook are trusted inputs: this proves snapshot statistical completeness, not that an upstream export contains all remote records.

Outstanding acceptance remains reusable script/skill continuous execution with authoritative external business postconditions (for example remote extraction completeness or write reconciliation), followed by integrated validation and reviewed OPEN PR delivery. The observation pilot is a transport reliability improvement and does not close that broader requirement. No production RSI activation, merge or release has occurred.
