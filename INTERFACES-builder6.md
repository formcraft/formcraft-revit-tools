# INTERFACES-builder6.md: Dynamo graph tools contract (Builder 6)

Contract version: **1.3** (28 Nov 2026, EAT). 1.3 only adds (section 12; GraphPlan.graph_id and input_meta, binding metadata, safe requested_by, CLI graph_request). 1.1 only added fields. 1.2 hardens `jailCheck` (new optional third argument, stricter refusals), adds the BUILD.queue and load rules and a Known issues section. Branch `builder6/dynamo-graph-tools` from `cf71214`.
Builder 7 (form, study, schedule, graph packs, pane) codes against this. If anything here changes, the version
number goes up and the change is listed in "Change log" at the end. Server modules are TypeScript ESM under
`server/src/fmc/graph/`; tools are under `server/src/tools/`.

Spec: Tool Research, `DYNAMO_TOOLS_PROPOSAL-2026-11-28.md` (rows DT-xx). Only Builder 6 rows are built here.

## 0. Hard rules (code, not config)

- `PYTHON_ALWAYS_NEEDS_PERSON = true` (`fmc/graph/decisions.ts`). A graph with a Python node, a Python-from-string
  node, or a package that ships a DLL needs a person's approval bound to its `plan_hash` for **every** run mode
  (preview, apply, offline). No config key, `access:"full"`, `allow_code` or `auto_approve` turns this off.
- Every `apply` of any graph needs a person's approval bound to its `plan_hash` (DT-65). `dry_run:false` alone is no longer a yes.
- Every `offline` (DynamoCLI) run and every library `python` runner run needs a person's approval (R-3 / DT-60).
- Approvals are person-only, single-use, expire (default 30 min). The AI can only *request*; only the pane CLI
  (`graph_approve` / `graph_refuse`, never MCP) decides. An approval whose `decided_by` starts with `auto` is refused.
- Kit is read-only. Drafts, versions and lock proposals go under `<project>\00_Formcraft\Graphs\` (D4), where
  `<project>` is the folder above `01_WIP` of the **target document**. Callers never pass roots.

## 1. Module map

| Module | Exports (stable) |
|---|---|
| `fmc/graph/decisions.ts` | `PYTHON_ALWAYS_NEEDS_PERSON`, `GRAPH_DECISIONS_DEFAULT`, `graphDecisions(cfg): GraphDecisions`, `type GraphDecisions` |
| `fmc/graph/hash.ts` | `sha256Text(s)`, `sha256File(file)`, `sha256Folder(dir)`, `stableJson(v)`, `inputsHash(inputs)` |
| `fmc/graph/jail.ts` | `projectRootOf(docPath)`, `graphsDir(projectRoot)`, `jailCheck(file, root, opts?: {base?, mustExist?}): {ok:true, real}\|{ok:false, code:"FMC-GRAPH-JAIL", reason, message}` (v1.2, see section 11), `pathInputsOutsideJail(inputs, root): string[]`, `type JailOptions`, `type JailReason` |
| `fmc/graph/approvals.ts` | `approvalsDir(env)`, `requestGraphApproval(req, env?, now?)`, `readGraphApproval(id, env?)`, `listGraphApprovals(filter?, env?)`, `decideGraphApproval(id, "approved"\|"refused", by, env?, now?)` (pane only), `claimGraphApproval(id, planHash, env?, now?)`, `type GraphApproval` |
| `fmc/graph/plan.ts` | `buildPlan(args): {ok:true, plan: GraphPlan}\|{ok:false, code, message}`, `planHash(parts)`, `bindInputsByName(inspect, inputs)` (the single name/id binder; see section 11), `runNeedsApproval(plan): {needed, why[]}`, `type GraphPlan` |
| `fmc/graph/rungate.ts` | `graphRunGate(plan, approvalId, env?, now?): {ok:true, approval?}\|{ok:false, code, message, needs_approval?}` (used by `executeDynamo` and the python runner) |
| `fmc/graph/scan.ts` | `scanGraph(file, opts?): GraphScan` (DT-55), `scanPythonCode(code): Finding[]` |
| `fmc/graph/packages.ts` | `packageFolders(env)`, `installedPackages(folders)`, `checkPackages(inspect, installed): PackageCheck` (DT-26) |
| `fmc/graph/allowlist.ts` | `allowlistFile(env)`, `readAllowlist(env): Allowlist` (DT-56, read-only to the AI) |
| `fmc/graph/lib.ts` | `listGraphs({kit, projectRoot})` (DT-42), `versionDraft({projectRoot, draft, id, reason, author})` (DT-45), `proposeLock({kit, projectRoot})` (DT-47), `readLock(kit)`, `lockCheck(kit, file, sha)` |
| `fmc/graph/author.ts` | `TEMPLATES`, `scaffoldGraph(template, opts)` (DT-01), `generateGraph(spec)` (DT-02), `validateGraph(file\|json)` (DT-03), `type GraphSpec` |

## 2. plan_hash

`fmc_dynamo action:"plan"` (DT-64) returns a `GraphPlan`; `plan_hash` is computed in `plan.ts`:

```ts
interface GraphPlan {
  v: 1;
  graph: string;            // absolute path of the .dyn
  graph_sha256: string;     // sha256 of the file bytes
  deps_sha256: string;      // sha256 of stableJson(sorted [{name, version, folder_sha256}]) for packages found installed; "" if none
  inputs_by_id: Record<string, unknown>; // named inputs bound to node GUIDs (R-1 / DT-62)
  inputs_hash: string;      // sha256(stableJson(inputs_by_id))
  document: { title: string; path: string; state: string }; // state = "<size>:<mtimeMs>" of the model file on disk, "" if unreadable
  mode: "preview" | "apply" | "offline";
  scan_hash: string;        // GraphScan.scan_hash
  allowlist_version: string;// Allowlist.version ("none" when the file is missing)
  lock: "match" | "absent" | "mismatch" | "unlisted";
  python: boolean;          // python node, python-from-string node, or DLL package
  needs_approval: boolean; approval_why: string[];
  // v1.1 additions:
  input_binding: Array<{ given: string; id: string; name: string }>;
  approval_kind: "graph_run" | "graph_python" | "graph_offline";
  project_root: string; findings: number; packages: PackageCheck;
  plan_hash: string;
}
plan_hash = sha256(stableJson({ v, graph_sha256, deps_sha256, inputs_hash,
  document: { path: lower(path), title, state }, mode, scan_hash, allowlist_version }))
```
`stableJson` sorts object keys recursively, no whitespace. Any change to graph bytes, inputs, mode, model file on disk,
scan result or allowlist version gives a new `plan_hash` and the approval no longer matches. Revit/Dynamo versions are
not in v1 (they need a Revit round trip); planned for v2.

## 3. Approval call signature and flow (FC-1 pattern)

1. AI: `fmc_dynamo {action:"plan", path, inputs, mode}` -> `GraphPlan`.
2. AI: `fmc_graph_guard {action:"request_approval", path, inputs, mode, reason}` -> server rebuilds the plan, writes
   a pending record, returns `{approval_id, status:"pending", plan_hash, expires_at, kind}`.
   TS: `requestGraphApproval({ kind, plan, reason, requested_by }) -> GraphApproval`.
3. Person (pane, Builder 7 hook): `node build/fmc/cli.js graph_approve` with stdin `{"id":"<approval_id>"}`
   (or `graph_refuse`). `by` = Windows `USERNAME`. CLI only; no MCP tool can decide. `graph_approvals` CLI lists
   pending records for the pane (`{"status":"pending"}` optional filter).
4. AI: `fmc_dynamo {action:"run"|"submit", path, inputs, mode, approval_id}` -> server rebuilds the plan, then
   `graphRunGate`: record must exist, `status:"approved"`, `decided_by` not `auto*`, not expired, `plan_hash` equal.
   It is claimed (`status:"used"`) **before** Revit or DynamoCLI runs. Wait: `fmc_graph_guard {action:"approval_status", approval_id}`.
5. Log: one JSON line per gated run in `%LOCALAPPDATA%\Formcraft\graph_runs.jsonl` (graph sha, plan_hash, approval id, approver, caller, mode).

```ts
interface GraphApproval {
  id: string;                     // 16 hex
  kind: "graph_run" | "graph_python" | "graph_offline" | "script_python";
  status: "pending" | "approved" | "refused" | "used" | "expired";
  plan_hash: string; graph: string; graph_sha256: string; inputs_hash: string; scan_hash: string;
  allowlist_version: string; mode: string; document: { title: string; path: string; state: string };
  python: boolean; findings: number; reason: string; requested_by: string;
  created_at: string; expires_at: string; decided_by?: string; decided_at?: string; used_at?: string;
}
```
Store: `%LOCALAPPDATA%\Formcraft\graph_approvals\<id>.json` (env override `FMC_GRAPH_APPROVALS` for tests).
Refusal codes: `FMC-GRAPH-APPROVAL-NEEDED`, `-NOT-FOUND`, `-PENDING`, `-REFUSED`, `-USED`, `-EXPIRED`, `-MISMATCH`, `-AUTO`.

## 4. Package-check result (DT-26)

```ts
interface PackageCheck {
  ok: boolean;                     // nothing missing or older
  folders: string[];               // searched: %APPDATA%\Dynamo\Dynamo Revit\<v>\packages, %ProgramData%\Autodesk\RVT <yr>\Dynamo\<v>\packages, built-in
  packages: Array<{ name: string; wanted: string; installed: string | null; folder: string | null;
                    status: "ok" | "missing" | "older" | "newer"; folder_sha256: string | null; has_dll: boolean;
                    allowed: boolean }>;   // allowed = in D3 list or the allowlist
  missing: string[]; older: string[];
}
```

## 5. Library shapes (DT-42/45/47)

```ts
interface GraphEntry { id: string; version: number | null; file: string; sha256: string; tier: "K" | "P";
  status: "kit" | "draft" | "version" | "retired"; runner: "dynamo"; packages: string[]; python: boolean; writes_model: boolean; lock: "match"|"absent"|"mismatch"|"unlisted" }
// versionDraft -> writes <project>\00_Formcraft\Graphs\versions\<id>@<n>.dyn and <id>@<n>.json (never overwrites):
interface GraphVersion { id: string; version: number; file: string; sha256: string; parent_sha256: string | null;
  author: "person" | "ai"; author_name: string; reason: string; created_at: string }
// proposeLock -> writes <project>\00_Formcraft\Graphs\graphs.lock.proposed.json; a person/release copies it to <kit>\05_Scripts\graphs.lock.json
interface GraphsLock { v: 1; created_at: string; kit: string;
  graphs: Record<string /* path relative to kit, '\\' separators, lower-case */, { sha256: string }>;
  custom_nodes: Record<string, { sha256: string }>; packages: Record<string, { version: string; folder_sha256: string }> }
```
Run rule: when `<kit>\05_Scripts\graphs.lock.json` exists, a kit graph whose sha differs (`mismatch`) or is not listed
(`unlisted`) is refused (`FMC-GRAPH-LOCK`). When it is absent, runs report `lock:"absent"` and continue.

## 6. Pane hook (D6, owned by Builder 7)

Builder 7's pane calls the server CLI (`ServerCli.RunAsync`) with: `graph_approvals` (list), `graph_approve {id}`,
`graph_refuse {id}`, and the normal tools `fmc_graph_lib {action:"list"}`, `fmc_dynamo {action:"plan"}`,
`fmc_graph_guard {action:"scan"}`. The record JSON in section 3 is what the pane shows (code + findings via `scan`).
Approve never runs the graph; the requester runs it with `approval_id`.

## 7. Decisions D1-D14 (decided 2026-11-28; config with these defaults)

Config: `fmc_guard.json` -> `graph_tools.decisions.<key>` overrides; `graphDecisions(cfg)` merges onto defaults.

| # | Key | Default (decided 2026-11-28) |
|---|---|---|
| D1 | `python_policy` | `"person_approves_each_hash"` (`off` refuses Python graphs; `signed_kit_only` refuses Python graphs not in the kit lock). Person approval is hard-coded in all cases. |
| D2 | `allowlist_owner`, `allowlist_file` | `"BIM Manager"`, `%LOCALAPPDATA%\Formcraft\graph_allowlist.json` (read-only to the AI) |
| D3 | `allowed_packages`, `python_engine`, `third_party_packages` | Autodesk built-ins + `GenerativeDesign 8.2.1.0`; `"PythonNet3"`; `[]` |
| D4 | `drafts_folder`, `tier_p_runs` | `"00_Formcraft\\Graphs"`; `"preview_scratch_only"` (v1: drafts are not runnable; see deferred) |
| D5 | `dynamo_player_kit_graphs` | `false` |
| D6 | `pane_form_owner` | `"builder-7"` (hook in section 6) |
| D7 | `generative_engine` | `"builtin_first"` |
| D8 | `study_limits` | `{ max_runs: 200, max_minutes: 60, scratch_only: true, fixed_seed: true }` |
| D9 | `scheduled_apply`, `schedule_registration` | `false`; `"person"` |
| D10 | `formcraft_nodes_signed` | `true` |
| D11 | `graph_release` | `"person"` |
| D12 | `apply_needs_person` | `true` (approval on apply; config cannot set it false: hard rule) |
| D13 | `pin_min_dynamo` | `true` |
| D14 | `diagnostics_outside_jail` | `"read_only"` (paths, names, versions only) |
| - | `approval_ttl_minutes` | `30` |

## 8. BUILD.lock convention and BUILD.queue (v1.2)

- Lock: `C:\Users\USER\agent-tools\BUILD.lock`. Also respect `C:\Users\USER\agent-tools\LIVE_TEST.hold` (no build while it exists).
- Queue (Plugin Bot rule, 14:12 EAT): `C:\Users\USER\agent-tools\BUILD.queue`, FIFO. Lines starting with `#` are comments.
  - To queue: append one line at the END: `<bot name> <time EAT> <what>`, e.g. `Builder 6 Dynamo Graph Tools 19:36 EAT tsc+targeted+suite+dotnet R25`.
  - Take BUILD.lock ONLY when it is free (no file), there is no LIVE_TEST.hold, AND your line is the FIRST non-comment line.
  - One build per hold. If a fix needs another build: release, delete your line, append a fresh line at the end.
  - On release: delete your own queue line. Plugin Bot may reorder the queue; nobody else edits other bots' lines.
- Lock format: one line, `<owner> yyyy-MM-dd HH:mm:ss (<purpose>)`.
- Acquire: create atomically with `[IO.File]::Open($lock,'CreateNew','Write','None')`; poll every 15 s.
- Hold: refresh the timestamp every ~4 min while the content is still yours (stale, unrefreshed locks may be removed by Plugin Bot).
- Release: delete the file only if its content starts with your owner tag.
- Load rule (Plugin Bot, 19:50 EAT): before any npm install, test or build on crafty27, CPU must be under 85% and free RAM
  at least 1.5 GB; wait (poll ~30 s) if not, and log each reading. Skip `npm ci` unless `server/package-lock.json` changed.
  Run targeted tests only, not the full server suite. tsc and `dotnet build -c "Release R25"` run under the same check.
- Skip rule (Plugin Bot, 20:05 EAT): if BUILD.lock has been free for 10+ min and the first line has not taken it, the next (second)
  line may build. b6-qbuild.ps1 counts the 10 min from its own observation and restarts the count whenever the lock is
  seen held or the first line changes.
- Every step that holds the lock releases it (and deletes the queue line) in a `finally`.
- Builder 6 script: `C:\Users\USER\agent-tools\builder-6-dynamo-graph-tools\b6-qbuild.ps1` (queue-aware). The old lock-only
  `b6-build.ps1` was retired (renamed `b6-build.OLD-lockonly-DO-NOT-USE.txt`).

## 10. Known issues (logged, not fixed in this slice)

- **Double approval under the live-model lock.** An `apply` run of a graph needs the person's graph approval
  (`graph_approve`, bound to plan_hash). When the live-model lock is on, `sendCommand` also routes the same write
  through the existing aiGate "Fix with approval" queue (`ai_queue`), so the person may be asked twice for one run, and
  the aiGate replay path does not carry `approval_id`. Plugin Bot (19:36 EAT): log it, don't fix it in this slice.
  Planned fix: let a claimed graph approval satisfy aiGate for that one command (same plan_hash, same session).
## 9. As built (v1.1)

- Tools: `fmc_graph` (scaffold, generate, validate), `fmc_graph_lib` (list, version, lock), `fmc_graph_guard`
  (packages, scan, allowlist, request_approval, approval_status, seal, status), `fmc_dynamo` new actions `plan`, `author`
  and new arg `approval_id`; `fmc_script_run` new arg `approval_id`. CLI: the same tools plus `graph_approvals`,
  `graph_approve`, `graph_refuse`.
- `executeDynamo(args)` in `fmc/scriptexec.ts` takes `approvalId?`; `ScriptJob`/`SubmitInput` carry `approval_id?` and the
  approval is claimed when the job runs, not when it is queued.
- `fmc_dynamo` run sends the add-in `inputs` keyed by node GUID plus `input_names`, `graph_sha256`, `kit_root`,
  `target_document`, `plan_hash`, `approval_id`. The add-in answers `inputs_set` and may refuse with
  `FMC-DYNAMO-INPUT`, `FMC-DYNAMO-WRONG-DOCUMENT` or `[FMC-SCRIPT-ROOT]` (path or hash).
- `hub/flows.ts` exports `graphStepProblem(tool, args)`.
- Path inputs: when the target has a project root, a path input must be inside the project folder or the kit (the kit
  is read-only). With no project root (model not in 01_WIP) only the existing protected-path check applies.
- Library python approvals: `request_approval` with `script_id`; plan_hash = sha256(stableJson({v:1, kind:"script_python", sha, ih, doc})).

## 11. Jail hardening and input binding (v1.2)

- `jailCheck(file, root, opts?)` covers every caller itself; callers do not pre-filter. It refuses, with `reason`:
  `no_root`, `empty`, `device` (`\\.\` or `\\?\`, also `//./` and `//?/`), `unc` (any `\\server\share` or `//server/share`,
  even when the root is a share), `dotdot` (any raw `..` segment, in `file` or `opts.base`), `relative` (relative `file`
  with no absolute `opts.base`), `missing` (does not exist while `mustExist` is true), `outside` (outside `root`, or the
  root itself), `link` (links or junctions resolve outside `root`).
- `opts.mustExist` defaults to `true`. Only the author op's draft writer (`writeDraft` in `author.ts`) passes `false`;
  then the nearest existing parent folder, links resolved, must still be inside the jail. `writeDraft` checks the drafts
  folder before creating it, and each draft file before writing.
- Effect for graph path inputs (`pathInputsOutsideJail`, used by `buildPlan`): a path input must now exist, so an output
  file that does not exist yet is refused; pass an existing folder instead. Device and UNC inputs are refused.
- `bindInputsByName(inspect, inputs)` in `plan.ts` is the single name/id binder for graph inputs (names or node ids to node
  GUIDs; unknown or ambiguous names give `FMC-DYNAMO-INPUT`). Builder 7's `bindFormValues` layers form validation on top
  and calls `bindInputsByName`; it does not bind names itself.
## 12. v1.3 additions (Builder 7 asks, 28 Nov 2026 20:15 EAT)

1. **CLI_TOOLS** (`fmc/testrun.ts`) lists `fmc_graph`, `fmc_graph_lib`, `fmc_graph_guard`, so the testrun CLI-list test matches cli.ts.
2. **Plan summary** (`planSummary` in `fmc/scriptexec.ts`, returned by `fmc_dynamo action:"plan"` and on run refusals) adds
   `graph: { id, path, sha256 }` and `inputs_by_id`, plus `input_meta`. `id` = `GraphPlan.graph_id`: the kit lock key
   (path under the kit, lower case, `\` separators, e.g. `05_scripts\dynamo\g.dyn`) or the file name without `.dyn` outside the kit.
3. **requested_by is safe.** `requestGraphApproval` ignores any caller `requested_by`. It records `"ai"` for every MCP/AI
   caller (`surface` absent or `"mcp"`: the MCP tool `fmc_graph_guard` and the CLI case `fmc_graph_guard`). Only the pane CLI
   command **`graph_request`** (same trusted surface as `graph_approve`; JSON args as `fmc_graph_guard request_approval`)
   passes `surface:"pane"`, which records `person:<OS user>` from `os.userInfo().username` (fallback USERNAME), never a caller
   string. An odd or `auto*` OS user falls back to `"ai"`. Re-asking for an identical pending plan returns that record unchanged.
   New exports: `type RequestSurface`, `paneUser(env)`, `requesterFor(surface, env)`; `runFmcGraphGuard(args, surface = "mcp")`.
   The schema keeps an optional `requested_by` that is documented as ignored.
   Ledger: `%LOCALAPPDATA%\Formcraft\graph_runs.jsonl` gets `approval_requested` (id, plan_hash, requested_by), `approval_approved`
   / `approval_refused` (requested_by, decided_by) and `run` (approval, requested_by, approver).
4. **Shared input metadata** from `bindInputsByName`: each binding is `{given, id, name, is_path, needs_revit, value_kind}`;
   `BindResult.meta` and `GraphPlan.input_meta` give `InputMeta {id, name, type, is_path, needs_revit, value_kind}` for every
   marked input (set or not). `value_kind` is `integer | decimal | string | bool`, from the saved Type plus the node's own type
   (`DynPort.node_type`, new optional field: Dynamo saves Type "number" for an integer slider and "string" for a file picker),
   then the default, then the value. `is_path`: file/folder/path node types, or an absolute-path default or value.
   `needs_revit`: selection, element, category, family, level, view, parameter and similar Revit node types. The run gate uses
   `is_path`: in a project, an is_path input with a relative value is refused (FMC-GRAPH-JAIL). Widget kind, min/max/step and
   dropdown options stay in Builder 7's form layer (`bindFormValues`, which calls `bindInputsByName`).
5. **How a pane apply run gets a batch_lease** (findings; nothing changed):
   - Where it lives: leases are the in-memory `BatchBoard` (`fmc/batchline.ts`, `batchBoard()`), owned by the one shared MCP
     service process (`fmc/httpservice.ts`). `fmc_batch request` grants a lease; `register.ts` puts a call's `batch_lease` into
     `batchLease` (AsyncLocalStorage); `SocketClient.sendCommand` checks it with `admitBatchWrite` -> `BatchBoard.admit`, which
     requires the lease id AND the same client (`holder.client === client`). `executeDynamo` adds `leaseProblem(mode, doc)`
     before the graph gate for `mode:"apply"`.
   - The pane today: `cli.ts` is a separate process. It never sets `batchLease`, and its own board is empty. So a pane
     `fmc_dynamo` apply through the CLI is always refused with FMC-BATCH-LOCKED ("mode apply needs batch_lease"), and a CLI
     write cannot hold or honour a lease that the service granted.
   - Not changed, because the trivial change is unsafe: adding `batchLease.enterWith(input.batch_lease)` to cli.ts would make
     any non-empty string pass (the CLI board does not know the lease and admit passes when there's no holder), which would
     bypass the shared lease line.
   - Correct pane flow, in this order:
     1. `fmc_dynamo action:"plan"` (CLI, read-only) gives `plan_hash`.
     2. `graph_request` (CLI, records `person:<user>`), then the person runs `graph_approve {id}`. Approving never runs anything.
        Get the approval BEFORE the lease, so the lease is not held while a person decides (idle sweep).
     3. Over the service's MCP endpoint, in ONE client session: `fmc_batch request` {document, label "pane graph <graph_id>",
        references kit/standards/rulebook} and `fmc_batch wait` until it is granted.
     4. In the same session: `fmc_dynamo action:"plan"` again with the same path, inputs and mode. If `plan_hash` changed (the
        document size:mtime moved while waiting), release the lease and go back to step 2.
     5. In the same session: `fmc_dynamo` run `mode:"apply"` with `batch_lease` and `approval_id`. Inside: `leaseProblem`, then
        `graphRunGate` claims the approval (single use), then the write is admitted by `admitBatchWrite`.
     6. Release in a `finally`: `fmc_batch release {lease, outcome:"ok"}`, or `outcome:"failed"` after `fmc_batch_undo`. The
        board then runs the deferred save and sync on the lease's document title.
   - Known issue (section 10) still applies: with the live-model lock on, the write may also queue in the aiGate approval queue.
## Change log
- v1 (28 Nov 2026): first version.
- v1.1 (28 Nov 2026): additive GraphPlan fields; section 9 "As built".
- v1.2 (28 Nov 2026, 19:40-20:05 EAT): section 8 adds the BUILD.queue FIFO rule and the 19:50 load rule; section 10 Known issues (double approval under the live-model lock); section 11 jailCheck hardening (opts.base, opts.mustExist, reason) and the bindInputsByName / bindFormValues note.
- v1.3 (28 Nov 2026 20:40 EAT): section 12 (CLI_TOOLS, plan summary graph and inputs_by_id, safe requested_by with CLI graph_request, binder metadata, pane batch_lease findings); section 8 skip rule. Additive only.
