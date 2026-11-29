# BUILDER6-LOG.md (Builder 6, Dynamo graph tools; times EAT, UTC+3)

Builder 6 cannot message agents directly; this is the running log for Plugin Bot (88c528ea-...) via the parent.

- 13:42 Worktree `C:\Users\USER\agent-tools\builder-6-dynamo-graph-tools\repo`, branch `builder6/dynamo-graph-tools` from `cf71214`.
- 13:47 d0903f5 INTERFACES-builder6.md v1 committed (contract for Builder 7).
- 14:17 dec6581 run-path fixes (R-7/X-05, R-3, R-1, R-2, R-5, R-8; R-4/R-9 cores). Python approval hard-coded.
- 14:17 abb2eec fmc_graph_guard. cf4387c fmc_graph_lib. 3f6b2ad fmc_graph. b2def9d fmc_dynamo author op.
- 14:17 Box pre-check: tsc clean at every commit; new tests 15/15 pass on the box (graph.test 14, author.test 1).
- BUILD.lock held by Builder 1 Safety Fixes (14:13); gated builds (npm ci/tsc/suite/dotnet R25) wait for it.
- 14:18-14:46 b6-build.ps1 (lock-only, pre-queue) waited for BUILD.lock (Family Kit Loader Bot held it). It never took the lock before crafty27 went offline.
- 14:46-19:32 crafty27 offline; no builds possible. Plugin Bot later removed a stale BUILD.lock attributed to Builder 6 (15:33, no build running).
- 19:36 Back online. No b6-build.ps1 / pid 7232 running. Worktree clean at 426d451; no box-only commits to carry over.
- 19:36 Queued in BUILD.queue: "Builder 6 Dynamo Graph Tools 19:36 EAT tsc+targeted+suite+dotnet R25". Old script retired; new queue-aware b6-qbuild.ps1 (pid 21600) waits for lock free + first line.
- 19:40 INTERFACES v1.2: section 8 BUILD.queue rule, section 10 Known issues (double approval under live-model lock; log only per Plugin Bot).
- Plugin Bot confirmed: "gap 28" = GAP-28/DYN-01, so the draft writer (fmc_dynamo author) is correct; DT-28 install_plan stays unbuilt. The 13:36 proposal date is accepted.
- 19:52 Load rule (Plugin Bot 19:50): b6-qbuild.ps1 v2 checks CPU<85% and free RAM>=1.5 GB before each step (readings logged below), skips npm ci (lockfile unchanged; node_modules junction to builder-1-gate, same lock hash), targeted tests only (no full suite), lock released in finally. First queued script (pid 21600) was gone by 19:51 (not started any build).
- 19:58 b765b80 jailCheck hardening (Builder 7 item): device/UNC/'..'/relative-without-base/missing/link refusals with reason; mustExist default true, only writeDraft passes false; 2 new targeted tests; box check tsc clean, graph+author 17/17 pass. INTERFACES v1.2 sections 8, 10, 11.
- 20:25 v1.3 Builder 7 asks: 5c2dfb7 CLI_TOOLS; e22a1c3 plan summary graph+inputs_by_id; 09322e3 safe requested_by (graph_request pane CLI, ledger); 82dfc61 binder metadata is_path/needs_revit/value_kind. Box check: tsc clean; graph/author/dynamo/scriptjobs/scripts/scriptlib/testrun 61/62 (only fail: testrun F75 scenarios, box lacks tests/revit). Contract v1.3 section 12 incl. pane batch_lease findings (no code change). Waiter pid 17564 stopped 20:16 before my commits; b6-qbuild.ps1 v3 adds the 20:05 skip rule.
