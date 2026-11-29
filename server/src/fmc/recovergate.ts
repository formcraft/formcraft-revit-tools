/**
 * P-fmc_recover_revit-01 (FINAL 2026-11-28, RV-4): the gates on fmc_recover_revit apply. plan stays open to agents.
 *
 * apply runs, in order: Stop AI, the single-use nonce from plan (bound to plan_hash, 30 minutes), the engine's own
 * refusals (healthy in the close list, unsaved without force_unsaved, nothing to recover), the AI switch for each
 * document, the batch lease under the write name fmc_recover_revit_apply, a person's recover_apply approval and, when
 * the plan is unsaved, a person's recover_force_unsaved approval. Only then are the nonce and the approvals marked
 * used, before any process is closed or Revit is started. Full access does not skip any of this: it is not an aiuse
 * NEVER entry and it never rides the AI gate's batch auto-approve.
 *
 * Testing mode with auto_approve may approve recover_apply only (Emlyn 2026-11-28 12:54 EAT, against Tool Research's
 * recommendation), logged visibly. recover_force_unsaved always needs a person (O1 default).
 */
import crypto from "node:crypto";
import { batchKey, generalState, USER_LINE, type AiModellerConfig } from "./aiuse.js";
import { enqueue, readItem, setStatus } from "./aiuse_io.js";
import { batchBoard } from "./batchline.js";
import { applyRecovery, applyRefusal, buildRecoveryPlan, type ApplyResult, type RecoveryActions, type RecoveryInput, type RecoveryPlan } from "./recover.js";

export const RECOVER_TTL_MS = 30 * 60_000;
export const RECOVER_WRITE = "fmc_recover_revit_apply";
export const STOP_AI_LINE = `[FMC-RECOVER] Stop AI is on: every AI change is refused until it is switched off. ${USER_LINE.stopped}`;
const AUTO_BY = "auto-approved (testing)";

export const TOKEN_WRONG = "[FMC-RECOVER] Apply needs the confirm token from plan. Nothing was closed.";
export const TOKEN_REUSED = "[FMC-RECOVER] This confirm token was already used once. Run plan again for a new token. Nothing was closed.";
export const TOKEN_EXPIRED = `[FMC-RECOVER] This confirm token has expired (it is valid for ${RECOVER_TTL_MS / 60_000} minutes). Run plan again. Nothing was closed.`;
export const TOKEN_CHANGED = "[FMC-RECOVER] The plan changed since this token was issued (close list, documents or unsaved facts). Run plan again. Nothing was closed.";

interface NonceRow { plan_hash: string; expires_at: number; used: boolean }

/** Server-side single-use nonces. An integrity and replay check, not a human approval. */
export class RecoverNonces {
  private rows = new Map<string, NonceRow>();
  issue(planHash: string, now: number): { nonce: string; expires_at: number } {
    for (const [key, row] of this.rows) if (row.expires_at + RECOVER_TTL_MS < now) this.rows.delete(key);
    const nonce = crypto.randomBytes(16).toString("hex");
    const expires = now + RECOVER_TTL_MS;
    this.rows.set(nonce, { plan_hash: planHash, expires_at: expires, used: false });
    return { nonce, expires_at: expires };
  }
  check(nonce: string | undefined, planHash: string, now: number): string | null {
    const row = nonce ? this.rows.get(nonce) : undefined;
    if (!row) return TOKEN_WRONG;
    if (row.used) return TOKEN_REUSED;
    if (now > row.expires_at) return TOKEN_EXPIRED;
    if (row.plan_hash !== planHash) return TOKEN_CHANGED;
    return null;
  }
  use(nonce: string): void { const row = this.rows.get(nonce); if (row) row.used = true; }
}

export const recoverNonces = new RecoverNonces();

/** plan: a fresh nonce for this plan_hash. Creates no approval and takes no lease. */
export function issuePlan(plan: RecoveryPlan, store: RecoverNonces = recoverNonces, now = Date.now()): RecoveryPlan {
  const { nonce, expires_at } = store.issue(plan.plan_hash, now);
  return { ...plan, confirm: nonce, expires_at: new Date(expires_at).toISOString() };
}

export type RecoverKind = "recover_apply" | "recover_force_unsaved";

const isAuto = (by: string | undefined) => !by || !by.trim() || /^auto/i.test(by.trim());
const testingAuto = (kind: RecoverKind, ai: AiModellerConfig | null) =>
  kind === "recover_apply" && !!ai && ai.mode === "testing" && (ai as { auto_approve?: boolean }).auto_approve === true && !ai.stop;

function details(kind: RecoverKind, plan: RecoveryPlan): string[] {
  const docs = [...plan.reopen, ...plan.instances.filter((i) => i.close).flatMap((i) => i.documents)];
  const lines = [
    `Close pids [${plan.would_close.join(", ") || "none"}] and start Revit 2025 with ${plan.reopen.length} document(s).`,
    ...docs.map((d) => `${d.title} ${d.path}: unsaved ${d.unsaved}, modified ${d.modified ?? "not recorded"}, unsynced ${d.unsynced}`),
    `Risk: ${plan.risk}`,
  ];
  if (kind === "recover_force_unsaved") {
    const lost = docs.filter((d) => d.unsaved || d.unsynced).map((d) => `${d.title} (${d.path})`);
    lines.unshift(`Unsaved or unsynced work may be lost in: ${lost.join(", ") || "the documents above"}.`);
  }
  return lines;
}

export type ApprovalCheck = { ok: true; id: string; by: string; auto: boolean } | { ok: false; id: string; message: string };

export function checkRecoverApproval(kind: RecoverKind, plan: RecoveryPlan, ai: AiModellerConfig | null, env: NodeJS.ProcessEnv, now: Date, log: (line: string) => void): ApprovalCheck {
  const id = batchKey(kind, { plan_hash: plan.plan_hash }, "recover-revit");
  const fail = (m: string): ApprovalCheck => ({ ok: false, id, message: `[FMC-RECOVER-APPROVAL] ${m} Nothing was closed.` });
  const auto = testingAuto(kind, ai);
  let item = readItem(id, env);
  if (!item) {
    try { enqueue(kind, { plan_hash: plan.plan_hash }, "recover-revit", "Revit recovery", kind === "recover_apply" ? "recovery (close or restart Revit)" : "recovery: unsaved work may be lost", plan.would_close.length, env, now, details(kind, plan)); } catch { /* the refusal stands */ }
    item = readItem(id, env);
  }
  if (item && item.status === "pending" && auto) {
    item = setStatus(id, "approved", AUTO_BY, env, now) ?? item;
    log(`[FMC-RECOVER] recover_apply ${AUTO_BY}: plan_hash ${plan.plan_hash}, would close [${plan.would_close.join(",") || "none"}]. ` +
      "Allowed by Emlyn on 2026-11-28 12:54 EAT against Tool Research's recommendation.");
  }
  if (!item) return fail(`${kind} needs a person's approval in the pane (request ${id}).`);
  if (item.command !== kind) return fail(`Approval ${id} is not a ${kind} approval.`);
  if (item.status === "used") return fail(`Approval ${id} was already used once. Run plan again and ask for a new approval.`);
  if (item.status !== "approved") return fail(`${kind} needs a person's approval in the pane for exactly this plan (request ${id} is ${item.status}).`);
  if (isAuto(item.by) && !auto) {
    return fail(kind === "recover_force_unsaved"
      ? `recover_force_unsaved needs a person in every mode; auto-approve never covers it (approval ${id}).`
      : `Approval ${id} was not given by a person, and auto-approve covers recover_apply only in testing mode with auto_approve on.`);
  }
  const at = Date.parse(item.at ?? "");
  if (!Number.isFinite(at) || now.getTime() - at > RECOVER_TTL_MS) return fail(`Approval ${id} has expired. Run plan again and ask for a new approval.`);
  return { ok: true, id, by: item.by ?? "", auto: isAuto(item.by) };
}

export interface GateDeps {
  input: RecoveryInput;
  actions: RecoveryActions;
  ai: AiModellerConfig | null;
  env?: NodeJS.ProcessEnv;
  store?: RecoverNonces;
  now?: number;
  lease?: string;
  client?: string;
  /** Who holds a document's batch lease (default the live batch board, read-only). */
  holder?: (document: string) => LeaseHolder | null;
}

export interface LeaseHolder { lease: string; client: string; beat_age_ms: number; writes_in_flight: number }
/** A holder on an instance being recovered with no heartbeat for this long, or stuck with writes in flight, is leftover. */
export const LEFTOVER_BEAT_MS = 30_000;

export type GatedResult = ApplyResult & { plan_hash: string; adopted_leases?: string[]; approvals?: Record<string, { id: string; by: string }>; auto_approved?: boolean; auto_approved_kind?: "recover_apply" };

const norm = (p: string) => p.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

export async function gatedApply(args: { confirm?: string; force_unsaved?: boolean }, deps: GateDeps): Promise<GatedResult> {
  const now = deps.now ?? Date.now();
  const env = deps.env ?? process.env;
  const store = deps.store ?? recoverNonces;
  const log = (line: string) => { try { deps.actions.log(line); } catch { /* never stops a refusal */ } };
  const plan = buildRecoveryPlan(deps.input);
  const refuse = (message: string): GatedResult => {
    log(`[FMC-RECOVER] apply refused: ${message}`);
    return { ok: false, action: "apply", message, closed: [], started: "", verified: [], requeued: [], resumed: [], needs_addin: plan.needs_addin, writes_originals: false, plan_hash: plan.plan_hash };
  };
  // 1. Stop AI, before the nonce or any approval is read.
  if (deps.ai?.stop) return refuse(`${STOP_AI_LINE} Nothing was closed.`);
  // 2. The nonce: wrong, reused, expired or a changed plan. Not consumed here.
  const token = store.check(args.confirm, plan.plan_hash, now);
  if (token) return refuse(token);
  // 3. The engine's own refusals (healthy in the close list, unsaved without force_unsaved, nothing to recover).
  const basic = applyRefusal({ ...plan, confirm: args.confirm ?? "" }, args);
  if (basic) return refuse(basic);
  // 4. The AI switch for every document that would be closed or reopened.
  const closing = plan.instances.filter((i) => i.close);
  const docs = [...closing.flatMap((i) => i.documents), ...plan.reopen].filter((d) => !d.family);
  if (deps.ai) {
    for (const doc of docs) {
      const state = generalState(deps.ai, doc.title, doc.path);
      if (state !== "On") return refuse(`AI-assisted modeller: AI is ${state === "Stopped" ? "stopped" : "off"} for ${doc.title || doc.path}. ${state === "Stopped" ? USER_LINE.stopped : USER_LINE.off} Nothing was closed.`);
    }
  }
  // 5. The batch lease (write name fmc_recover_revit_apply). A leftover lease on an instance being recovered (stuck with
  //    writes in flight, or no heartbeat for 30 s) is adopted: its job is requeued after the restart, as before. A live
  //    lease held by another client refuses with FMC-BATCH-LOCKED. Recovery itself takes no lease.
  const closingKeys = new Set(closing.flatMap((i) => i.documents.map((d) => norm(d.path) || d.title.toLowerCase())));
  const holderOf = deps.holder ?? ((document: string) => { try { return batchBoard().holderLiveness(document); } catch { return null; } });
  const adopted: string[] = [];
  const seen = new Set<string>();
  for (const doc of docs) {
    const key = norm(doc.path) || doc.title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const holder = holderOf(doc.path || doc.title);
    if (!holder || holder.client === (deps.client ?? "") || (deps.lease && holder.lease === deps.lease)) continue;
    if (closingKeys.has(key) && (holder.writes_in_flight > 0 || holder.beat_age_ms >= LEFTOVER_BEAT_MS)) { adopted.push(`${holder.lease} (${doc.title})`); continue; }
    return refuse(`[FMC-BATCH-LOCKED] ${RECOVER_WRITE}: ${doc.title || doc.path} has a live batch lease held by another client (${holder.client}, lease ${holder.lease}). Wait for it to finish, or ask that client to release it. Nothing was closed.`);
  }
  if (adopted.length) log(`[FMC-RECOVER] adopting leftover batch lease(s) on the recovered instance: ${adopted.join(", ")}`);
  {
    // 6. A person's recover_apply (testing auto-approve allowed), and a person's recover_force_unsaved when unsaved.
    const at = new Date(now);
    const applyOk = checkRecoverApproval("recover_apply", plan, deps.ai, env, at, log);
    if (!applyOk.ok) return refuse(applyOk.message);
    let forceOk: ApprovalCheck | null = null;
    if (plan.unsaved) {
      forceOk = checkRecoverApproval("recover_force_unsaved", plan, deps.ai, env, at, log);
      if (!forceOk.ok) return refuse(forceOk.message);
    }
    // 7. Spend the nonce and the approvals before anything is closed or started.
    store.use(args.confirm!);
    setStatus(applyOk.id, "used", applyOk.by, env, at);
    if (forceOk?.ok) setStatus(forceOk.id, "used", forceOk.by, env, at);
    const result = await applyRecovery({ ...plan, confirm: args.confirm! }, args, deps.actions);
    const approvals: Record<string, { id: string; by: string }> = { recover_apply: { id: applyOk.id, by: applyOk.by } };
    if (forceOk?.ok) approvals.recover_force_unsaved = { id: forceOk.id, by: forceOk.by };
    return { ...result, plan_hash: plan.plan_hash, approvals, ...(adopted.length ? { adopted_leases: adopted } : {}), ...(applyOk.auto ? { auto_approved: true, auto_approved_kind: "recover_apply" as const } : {}) };
  }
}