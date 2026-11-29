/**
 * Crash recovery for Revit. Plan is pure. Apply closes only instances this plan marked crashed or hung.
 * A responsive instance (process alive, responding, plugin port open, heartbeat fresh, no WerFault) is never closed.
 *
 * Needs the add-in: the instance file and its heartbeat, the port the plugin leases, fmc_document_info, and
 * re-registering the instance (the add-in writes instances/<pid>.json when it connects). Restarting Revit.exe
 * and closing a dead process do not need the add-in.
 */
import { createHash } from "node:crypto";
import { FLIGHT_FRESH_MS, QUEUE_ONLY_FRESH_MS, modalDialogTitle } from "./notidle.js";

export const DEFAULT_HEARTBEAT_S = 90;
export const REVIT_EXE = "C:\\Program Files\\Autodesk\\Revit 2025\\Revit.exe";

export const HEBERT_ROLES = ["architecture", "structural", "electrical", "plumbing", "site"] as const;

/** suspected_hung: unwell on one sample, or held back by a live job or a dialog; never closed (P-fmc_recover_revit-03). */
export type InstanceHealth = "healthy" | "crashed" | "hung" | "suspected_hung";

export interface ObservedProcess {
  pid: number;
  name: string;
  commandLine?: string;
  /** False when Windows reports the process is not responding. */
  responding?: boolean;
}

export interface ObservedDocument {
  title: string;
  path: string;
  workshared?: boolean;
  family?: boolean;
  /** The add-in's DocState.IsModified (InstanceRegistry.cs:54). Absent on an older add-in or a torn file: unknown. */
  modified?: boolean;
}

export interface ObservedInstance {
  pid: number;
  port: number;
  revit?: string;
  /** Plugin instance file mtime, ISO. The add-in writes this. */
  updated?: string;
  documents: ObservedDocument[];
}

/** age_s: seconds since the job started. Missing means unknown, which counts as live (Revit may be working). */
export interface JobHint { pid?: number; port?: number; state: string; command?: string; age_s?: number }
export interface SyncHint { title?: string; path?: string; last_sync?: string | null; next_sync?: string | null }
export interface RecoveryDocument { role?: string; title?: string; path: string; workshared?: boolean }

export interface ClassifiedInstance {
  pid: number;
  port: number;
  health: InstanceHealth;
  close: boolean;
  reasons: string[];
  documents: DocumentReport[];
}

export interface DocumentReport {
  title: string;
  path: string;
  workshared: boolean;
  family: boolean;
  last_sync: string | null;
  last_save: string | null;
  unsynced: boolean;
  unsaved: boolean;
  unsaved_known: boolean;
  /** The add-in's modified flag for this document, or null when it was not recorded. */
  modified: boolean | null;
  /** The instance file's updated time the modified flag comes from. */
  modified_as_of: string | null;
  protected_original: boolean;
  open_as: "file" | "new_local_from_central";
  risk: string;
}

export interface RecoveryPlan {
  action: "plan";
  ok: true;
  /** The single-use nonce from the server's nonce store (recovergate.ts). Empty until the tool issues one. Not a human approval. */
  confirm: string;
  /** SHA-256 of the facts an approval is bound to: close pids, each document's path, title, unsaved, modified, unsynced, and plan.unsaved. */
  plan_hash: string;
  expires_at?: string;
  unsaved: boolean;
  heartbeat_s: number;
  needs_addin: string[];
  instances: ClassifiedInstance[];
  reopen: DocumentReport[];
  would_close: number[];
  healthy_left_alone: number[];
  risk: string;
  revit_exe: string;
}

export interface RecoveryInput {
  now: number;
  heartbeatS: number;
  processes: ObservedProcess[];
  instances: ObservedInstance[];
  portOpen: (port: number) => boolean;
  fileMtime: (path: string) => string | null;
  jobs: JobHint[];
  syncs: SyncHint[];
  protectedRoots: string[];
  documents: RecoveryDocument[];
  revitExe?: string;
  /** Modal dialog title for a pid ("" for none). Defaults to notidle's read-only modalDialogTitle. */
  modalDialog?: (pid: number) => string;
  /** First unwell sample per pid (two samples at least 30 s apart are needed for hung). Defaults to this module's store. */
  samples?: Map<number, { first: number }>;
  /** Last known instance snapshots kept under the recovery folder (for an instance whose file is gone). */
  lastKnown?: ObservedInstance[];
}

export const HUNG_CONFIRM_MS = 30_000;
const hungSamples = new Map<number, { first: number }>();
/** Test hook: forget the first hung samples. */
export function resetHungSamples(): void { hungSamples.clear(); }

const NEEDS_ADDIN = [
  "The plugin heartbeat is the instance file's updated time. Without the add-in a silent Revit is not called hung.",
  "The plugin leases the port (8080-8089). Verification that the port is leased needs the add-in.",
  "fmc_document_info checks the opened title and path. That command is the add-in.",
  "Re-registering the instance is the add-in writing instances/<pid>.json when it connects.",
];

export function recoverySettings(raw: { heartbeat_s?: number; documents?: RecoveryDocument[] } | undefined): { heartbeatS: number; documents: RecoveryDocument[] } {
  const n = Math.floor(Number(raw?.heartbeat_s ?? DEFAULT_HEARTBEAT_S));
  const heartbeatS = Number.isFinite(n) && n > 0 ? n : DEFAULT_HEARTBEAT_S;
  const documents = (raw?.documents ?? []).filter((d) => d && typeof d.path === "string" && d.path.trim());
  return { heartbeatS, documents };
}

function norm(p: string): string {
  return p.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

export function underRoot(path: string, roots: string[]): boolean {
  const file = norm(path);
  if (!file) return false;
  return roots.some((root) => {
    const base = norm(root);
    return !!base && (file === base || file.startsWith(base + "\\"));
  });
}

function werFaultFor(pid: number, processes: ObservedProcess[]): boolean {
  return processes.some((p) => /werfault/i.test(p.name) && (p.commandLine ?? "").includes(String(pid)));
}

function processOf(pid: number, processes: ObservedProcess[]): ObservedProcess | undefined {
  return processes.find((p) => p.pid === pid && /revit/i.test(p.name));
}

function liveJob(inst: ObservedInstance, jobs: JobHint[]): JobHint | undefined {
  return jobs.find((j) => (j.pid === inst.pid || (j.port != null && j.port === inst.port)) && (j.state === "running" || j.state === "queued") &&
    !(typeof j.age_s === "number" && j.age_s * 1000 >= (j.state === "queued" ? QUEUE_ONLY_FRESH_MS : FLIGHT_FRESH_MS)));
}

/**
 * P-fmc_recover_revit-03 (RV-3): hung with close:true needs several signals: two samples at least 30 s apart that agree
 * the instance is unwell, no live job, no modal dialog, and at the confirming sample at least two signals, one of them
 * not the heartbeat (not responding, port closed). One stale heartbeat, or one responding:false sample, is never enough.
 * A gone process and WerFault stay crashed as before.
 */
export function classifyInstance(
  inst: ObservedInstance,
  input: Pick<RecoveryInput, "now" | "heartbeatS" | "processes" | "portOpen"> & Partial<Pick<RecoveryInput, "jobs" | "modalDialog" | "samples">>,
): { health: InstanceHealth; close: boolean; reasons: string[] } {
  const proc = processOf(inst.pid, input.processes);
  const fault = werFaultFor(inst.pid, input.processes);
  const samples = input.samples ?? hungSamples;
  const reasons: string[] = [];
  if (!proc) {
    samples.delete(inst.pid);
    reasons.push("process is gone");
    if (fault) reasons.push("WerFault is present for this pid");
    return { health: "crashed", close: false, reasons };
  }
  if (fault) {
    samples.delete(inst.pid);
    reasons.push("WerFault is present for this pid");
    return { health: "crashed", close: true, reasons };
  }
  const open = input.portOpen(inst.port);
  const updated = inst.updated ? Date.parse(inst.updated) : NaN;
  const stale = !Number.isFinite(updated) || input.now - updated > input.heartbeatS * 1000;
  const notResponding = proc.responding === false;
  if (!notResponding && open) {
    samples.delete(inst.pid);
    if (stale) reasons.push(`plugin heartbeat is older than ${input.heartbeatS}s; the process is responding and the port is open, so it is left alone`);
    return { health: "healthy", close: false, reasons };
  }
  const signals: string[] = [];
  if (notResponding) signals.push("process is not responding");
  if (!open) signals.push("the plugin port is not accepting");
  if (stale) signals.push(`no plugin heartbeat for more than ${input.heartbeatS}s`);
  const held = (why: string) => ({ health: "suspected_hung" as const, close: false, reasons: [...signals, why] });
  const job = liveJob(inst, input.jobs ?? []);
  if (job) { samples.delete(inst.pid); return held(`a live job (${job.command ?? job.state}) is running for this instance: Revit is working, not hung, so it is left alone`); }
  let dialog = "";
  try { dialog = (input.modalDialog ?? modalDialogTitle)(inst.pid); } catch { dialog = ""; }
  if (dialog) { samples.delete(inst.pid); return held(`a dialog is open for this pid (${dialog}): a person or a prompt is in the way, so it is left alone`); }
  const prior = samples.get(inst.pid);
  if (!prior) {
    samples.set(inst.pid, { first: input.now });
    return held(`first unwell sample; suspected hung, being confirmed: plan again at least ${HUNG_CONFIRM_MS / 1000}s later`);
  }
  const gap = input.now - prior.first;
  if (gap < HUNG_CONFIRM_MS) return held(`suspected hung; the confirming sample must be at least ${HUNG_CONFIRM_MS / 1000}s after the first (${Math.round(gap / 1000)}s so far)`);
  const independent = signals.filter((s) => !s.startsWith("no plugin heartbeat"));
  if (signals.length < 2 || independent.length < 1) return held(`only one signal (${signals.join(", ")}); one signal is never enough to close Revit`);
  return {
    health: "hung",
    close: true,
    reasons: [`two samples ${Math.round(gap / 1000)}s apart agree`, ...signals, "no live job for this instance", "no modal dialog for this pid"],
  };
}

function syncFor(doc: ObservedDocument, syncs: SyncHint[]): SyncHint | undefined {
  const path = norm(doc.path);
  const title = doc.title.trim().toLowerCase();
  return syncs.find((s) => (s.path && norm(s.path) === path) || (s.title && s.title.trim().toLowerCase() === title));
}

/**
 * P-fmc_recover_revit-02 (RV-1): unsaved follows the add-in's modified flag (InstanceRegistry.cs:54), never the job
 * log. A stale running or queued job row does not make a saved document unsaved. unsynced stays the batch sync record.
 */
function reportDocument(doc: ObservedDocument, input: RecoveryInput, ids: { pid: number; port: number; updated?: string }): DocumentReport {
  const sync = syncFor(doc, input.syncs);
  const unsynced = !!(doc.workshared && sync?.next_sync);
  const modified = typeof doc.modified === "boolean" ? doc.modified : null;
  const unsaved = modified === true;
  const lastSave = input.fileMtime(doc.path);
  const protectedOriginal = underRoot(doc.path, input.protectedRoots);
  const asOf = ids.updated ?? null;
  return {
    title: doc.title,
    path: doc.path,
    workshared: doc.workshared === true,
    family: doc.family === true,
    last_sync: sync?.last_sync ?? null,
    last_save: lastSave,
    unsynced,
    unsaved,
    unsaved_known: modified !== null,
    modified,
    modified_as_of: asOf,
    protected_original: protectedOriginal,
    open_as: doc.workshared ? "new_local_from_central" : "file",
    risk: unsaved || unsynced
      ? `Unsaved or unsynced work may be lost (${unsaved ? `the add-in reports this document modified${asOf ? ` as of ${asOf}` : ""}` : "a sync is due"}). Apply needs force_unsaved=true and a person's approval.`
      : modified === false
        ? `The add-in reports no unsaved change${asOf ? ` as of ${asOf}` : ""}. Work done after that snapshot may still be lost.`
        : "The modified state was not recorded for this document (older add-in, or a torn or missing instance file). Unsaved work may be lost.",
  };
}

function findObserved(path: string, title: string, sets: ObservedInstance[][]): { doc: ObservedDocument; updated?: string } | undefined {
  const key = norm(path);
  for (const set of sets) {
    for (const inst of set) {
      const doc = inst.documents.find((d) => (key && norm(d.path) === key) || (!key && title && d.title.toLowerCase() === title.toLowerCase()));
      if (doc) return { doc, updated: inst.updated };
    }
  }
  return undefined;
}

function reopenFrom(instances: ClassifiedInstance[], configured: RecoveryDocument[], input: RecoveryInput): DocumentReport[] {
  if (configured.length) {
    return configured.map((doc) => {
      // The modified flag comes from the live snapshot, else the last copy kept under the recovery folder.
      const seen = findObserved(doc.path, doc.title ?? "", [input.instances, input.lastKnown ?? []]);
      return reportDocument({
        title: doc.title ?? doc.role ?? "",
        path: doc.path,
        workshared: doc.workshared === true,
        family: false,
        ...(seen && typeof seen.doc.modified === "boolean" ? { modified: seen.doc.modified } : {}),
      }, input, { pid: 0, port: 0, updated: seen?.updated });
    });
  }
  const seen = new Set<string>();
  const out: DocumentReport[] = [];
  for (const inst of instances) {
    if (inst.health === "healthy" || inst.health === "suspected_hung") continue;
    for (const doc of inst.documents) {
      const key = norm(doc.path) || doc.title.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(doc);
    }
  }
  return out;
}

/** FINAL 2.3: the plan hash an approval and a nonce are bound to. A changed close list, document or unsaved fact differs. */
export function planHash(closePids: number[], documents: DocumentReport[], unsaved: boolean): string {
  const docs = documents.map((d) => ({ path: norm(d.path), title: d.title, unsaved: d.unsaved, modified: d.modified, unsynced: d.unsynced }))
    .sort((a, b) => (a.path + "|" + a.title).localeCompare(b.path + "|" + b.title));
  const body = JSON.stringify({ close: [...closePids].sort((a, b) => a - b), documents: docs, unsaved });
  return createHash("sha256").update(body).digest("hex");
}

export function buildRecoveryPlan(input: RecoveryInput): RecoveryPlan {
  const instances = input.instances.map((inst) => {
    const kind = classifyInstance(inst, input);
    const documents = inst.documents.map((doc) => reportDocument(doc, input, { pid: inst.pid, port: inst.port, updated: inst.updated }));
    return { pid: inst.pid, port: inst.port, ...kind, documents };
  });
  const reopen = reopenFrom(instances, input.documents, input);
  // The job log never contributes: unsaved is the add-in's modified flag or a due sync.
  const unsaved = instances.some((i) => i.documents.some((d) => d.unsaved || d.unsynced)) || reopen.some((d) => d.unsaved || d.unsynced);
  const would_close = instances.filter((i) => i.close).map((i) => i.pid);
  const plan: RecoveryPlan = {
    action: "plan",
    ok: true,
    confirm: "",
    plan_hash: "",
    unsaved,
    heartbeat_s: input.heartbeatS,
    needs_addin: NEEDS_ADDIN,
    instances,
    reopen,
    would_close,
    healthy_left_alone: instances.filter((i) => i.health === "healthy").map((i) => i.pid),
    risk: unsaved
      ? "Unsaved or unsynced changes were found. Apply needs force_unsaved=true. Unsaved work may be lost."
      : "The add-in reports no modified document and no sync is due. Work after the last snapshot, or in a document whose modified state was not recorded, may still be lost.",
    revit_exe: input.revitExe || REVIT_EXE,
  };
  const bound = [...reopen, ...instances.filter((i) => i.close).flatMap((i) => i.documents)];
  plan.plan_hash = planHash(would_close, bound, unsaved);
  return plan;
}

export function applyRefusal(plan: RecoveryPlan, args: { confirm?: string; force_unsaved?: boolean }): string | null {
  if (plan.instances.some((i) => i.close && i.health === "healthy")) {
    return "[FMC-RECOVER] Refusing: a healthy instance would be closed. Nothing was closed.";
  }
  if (!args.confirm || args.confirm !== plan.confirm) {
    return "[FMC-RECOVER] Apply needs the confirm token from plan. Nothing was closed.";
  }
  if (plan.unsaved && args.force_unsaved !== true) {
    return "[FMC-RECOVER] Unsaved or unsynced changes were found. Apply again with force_unsaved=true. Nothing was closed.";
  }
  if (!plan.would_close.length && !plan.reopen.length) {
    return "[FMC-RECOVER] Nothing to recover. No crashed or hung instance, and no documents to reopen.";
  }
  return null;
}

export interface RecoveryActions {
  log(line: string): void;
  alive(pid: number): boolean;
  closeGraceful(pid: number): Promise<string>;
  kill(pid: number): Promise<string>;
  startRevit(exe: string, files: string[]): Promise<string>;
  verify?(doc: DocumentReport): Promise<{ ok: boolean; title?: string; path?: string; port?: number; detail: string }>;
  requeue?(): { requeued: unknown[] };
  resume?(): string[];
}

export interface ApplyResult {
  ok: boolean;
  action: "apply";
  message?: string;
  closed: Array<{ pid: number; graceful: string; killed?: string }>;
  started: string;
  verified: Array<{ title: string; path: string; ok: boolean; port?: number; detail: string }>;
  requeued: unknown[];
  resumed: string[];
  needs_addin: string[];
  writes_originals: false;
}

/** Close only the crashed and hung pids in the plan, then start Revit 2025 with the reopen list. */
export async function applyRecovery(plan: RecoveryPlan, args: { confirm?: string; force_unsaved?: boolean }, actions: RecoveryActions): Promise<ApplyResult> {
  const refusal = applyRefusal(plan, args);
  actions.log(`[FMC-RECOVER] apply ${refusal ? "refused" : "starting"}: close ${plan.would_close.join(",") || "none"}; reopen ${plan.reopen.length}`);
  if (refusal) {
    return { ok: false, action: "apply", message: refusal, closed: [], started: "", verified: [], requeued: [], resumed: [], needs_addin: plan.needs_addin, writes_originals: false };
  }
  const closed: ApplyResult["closed"] = [];
  for (const pid of plan.would_close) {
    if (!actions.alive(pid)) {
      closed.push({ pid, graceful: "already gone" });
      actions.log(`[FMC-RECOVER] pid ${pid} is already gone`);
      continue;
    }
    const graceful = await actions.closeGraceful(pid);
    let killed: string | undefined;
    if (actions.alive(pid)) killed = await actions.kill(pid);
    closed.push({ pid, graceful, ...(killed ? { killed } : {}) });
    actions.log(`[FMC-RECOVER] pid ${pid} graceful: ${graceful}${killed ? `; kill: ${killed}` : ""}`);
  }
  const files = plan.reopen.map((d) => d.path).filter(Boolean);
  const started = files.length ? await actions.startRevit(plan.revit_exe, files) : "no files to reopen";
  actions.log(`[FMC-RECOVER] start ${plan.revit_exe}: ${started}. Workshared files are opened as a new local by Revit. This step does not write originals.`);
  const verified: ApplyResult["verified"] = [];
  for (const doc of plan.reopen) {
    if (!actions.verify) {
      verified.push({ title: doc.title, path: doc.path, ok: false, detail: "Verification needs the add-in (fmc_document_info and the leased port)." });
      continue;
    }
    const row = await actions.verify(doc);
    verified.push({ title: row.title || doc.title, path: row.path || doc.path, ok: row.ok, port: row.port, detail: row.detail });
    actions.log(`[FMC-RECOVER] verify ${doc.path}: ${row.detail}`);
  }
  const requeued = actions.requeue ? actions.requeue().requeued : [];
  const resumed = verified.every((v) => v.ok) && actions.resume ? actions.resume() : [];
  actions.log(`[FMC-RECOVER] requeued ${requeued.length}; resumed ${resumed.length}`);
  return { ok: true, action: "apply", closed, started, verified, requeued, resumed, needs_addin: plan.needs_addin, writes_originals: false };
}
