import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BatchBoard } from "./batchline.js";
import { READ_VIA_SEND_COMMAND, WRITE_COMMANDS } from "./policy.js";
import { batchKey, NEVER, type AiModellerConfig } from "./aiuse.js";
import { enqueue, readItem, setStatus } from "./aiuse_io.js";
import {
  applyRecovery, applyRefusal, buildRecoveryPlan, classifyInstance, HEBERT_ROLES, HUNG_CONFIRM_MS,
  type ObservedInstance, type ObservedProcess, type RecoveryActions, type RecoveryInput, type RecoveryPlan,
} from "./recover.js";
import { gatedApply, issuePlan, RecoverNonces, RECOVER_TTL_MS, type LeaseHolder, type RecoverKind } from "./recovergate.js";

const NOW = Date.parse("2026-11-11T05:00:00.000Z");
const FRESH = new Date(NOW - 10_000).toISOString();
const STALE = new Date(NOW - 10 * 60_000).toISOString();
const ARCH = "D:\\Fomcraft\\HEBERT\\Architecture.rvt";
const NO_DIALOG = () => "";

function revit(pid: number, extra: Partial<ObservedProcess> = {}): ObservedProcess {
  return { pid, name: "Revit.exe", responding: true, ...extra };
}

function inst(pid: number, updated = FRESH, port = 8080, modified?: boolean): ObservedInstance {
  return {
    pid, port, revit: "2025", updated,
    documents: [
      { title: "Architecture", path: ARCH, workshared: true, ...(modified === undefined ? {} : { modified }) },
      { title: "Door", path: "C:\\Fam\\Door.rfa", family: true, ...(modified === undefined ? {} : { modified: false }) },
    ],
  };
}

function input(over: Partial<RecoveryInput> = {}): RecoveryInput {
  return {
    now: NOW,
    heartbeatS: 90,
    processes: [revit(10)],
    instances: [inst(10)],
    portOpen: () => true,
    fileMtime: () => "2026-11-11T04:00:00.000Z",
    jobs: [],
    syncs: [],
    protectedRoots: ["D:\\Fomcraft"],
    documents: [],
    modalDialog: NO_DIALOG,
    samples: new Map(),
    ...over,
  };
}

/** A WerFault crash: close:true without the two-sample rule, so the gates are what is under test. */
function faulted(modified = false): RecoveryInput {
  return input({ processes: [revit(10), { pid: 99, name: "WerFault.exe", commandLine: "WerFault -p 10" }], instances: [inst(10, FRESH, 8080, modified)] });
}

function tmpEnv(): NodeJS.ProcessEnv { return { APPDATA: fs.mkdtempSync(path.join(os.tmpdir(), "fmc-recover-")) }; }

function ai(over: Partial<AiModellerConfig> = {}): AiModellerConfig {
  return { on: true, stop: false, mode: "strict", access: "general", general: true, auto_approve: false, projects: {}, levels: {}, copies: { [ARCH.toLowerCase()]: { general: true } }, ...over } as AiModellerConfig;
}

function approvalId(kind: RecoverKind, plan: RecoveryPlan): string { return batchKey(kind, { plan_hash: plan.plan_hash }, "recover-revit"); }

function approve(kind: RecoverKind, plan: RecoveryPlan, env: NodeJS.ProcessEnv, by = "Emlyn", at = NOW): string {
  enqueue(kind, { plan_hash: plan.plan_hash }, "recover-revit", "Revit recovery", "recovery", 1, env, new Date(at));
  const id = approvalId(kind, plan);
  setStatus(id, "approved", by, env, new Date(at));
  return id;
}

function mocks() {
  const calls = { close: 0, kill: 0, start: 0, log: [] as string[] };
  let alive = true;
  const actions: RecoveryActions = {
    log: (line) => { calls.log.push(line); },
    alive: () => alive,
    closeGraceful: async () => { calls.close++; return "asked to close"; },
    kill: async () => { calls.kill++; alive = false; return "killed"; },
    startRevit: async (_exe, files) => { calls.start++; return `started ${files.join("|")}`; },
  };
  return { calls, actions };
}

test("a responsive instance is healthy and is never closed; dead and WerFault are crashed; hung needs two samples", () => {
  const base = { now: NOW, heartbeatS: 90, modalDialog: NO_DIALOG };
  assert.equal(classifyInstance(inst(10), { ...base, processes: [revit(10)], portOpen: () => true, samples: new Map() }).health, "healthy");
  assert.equal(classifyInstance(inst(10), { ...base, processes: [revit(10)], portOpen: () => true, samples: new Map() }).close, false);
  const staleButUp = classifyInstance(inst(10, STALE), { ...base, processes: [revit(10)], portOpen: () => true, samples: new Map() });
  assert.equal(staleButUp.health, "healthy");
  assert.equal(staleButUp.close, false);
  assert.match(staleButUp.reasons.join(" "), /left alone/);
  assert.equal(classifyInstance(inst(10), { ...base, processes: [], portOpen: () => false, samples: new Map() }).health, "crashed");
  const samples = new Map<number, { first: number }>();
  const first = classifyInstance(inst(10), { ...base, processes: [revit(10, { responding: false })], portOpen: () => false, samples });
  assert.equal(first.health, "suspected_hung");
  assert.equal(first.close, false);
  const second = classifyInstance(inst(10), { ...base, now: NOW + HUNG_CONFIRM_MS, processes: [revit(10, { responding: false })], portOpen: () => false, samples });
  assert.equal(second.health, "hung");
  assert.equal(second.close, true);
  const fault = classifyInstance(inst(10), { ...base, processes: [revit(10), { pid: 99, name: "WerFault.exe", commandLine: "WerFault -p 10" }], portOpen: () => true, samples: new Map() });
  assert.equal(fault.health, "crashed");
  assert.equal(fault.close, true);
});

test("plan reports title, path, workshared, modified, save, sync, and the unsaved risk, and does not close a healthy Revit", () => {
  const plan = buildRecoveryPlan(input({
    instances: [inst(10, FRESH, 8080, true)],
    jobs: [{ pid: 10, state: "running", command: "fmc_model_edit" }],
    syncs: [{ title: "Architecture", last_sync: "2026-11-11T03:00:00.000Z", next_sync: "2026-11-11T03:15:00.000Z" }],
  }));
  assert.deepEqual(plan.would_close, []);
  assert.deepEqual(plan.healthy_left_alone, [10]);
  const doc = plan.instances[0].documents[0];
  assert.equal(doc.title, "Architecture");
  assert.equal(doc.path, ARCH);
  assert.equal(doc.workshared, true);
  assert.equal(doc.open_as, "new_local_from_central");
  assert.equal(doc.last_sync, "2026-11-11T03:00:00.000Z");
  assert.equal(doc.last_save, "2026-11-11T04:00:00.000Z");
  assert.equal(doc.unsynced, true);
  assert.equal(doc.unsaved, true);
  assert.equal(doc.modified, true);
  assert.equal(doc.modified_as_of, FRESH);
  assert.equal(doc.protected_original, true);
  assert.match(doc.risk, /may be lost/);
  assert.equal(plan.unsaved, true);
  assert.equal(plan.confirm, "", "the engine issues no token; plan's nonce comes from the gate");
  assert.match(plan.plan_hash, /^[0-9a-f]{64}$/);
  assert.ok(plan.needs_addin.length >= 3);
  assert.deepEqual([...HEBERT_ROLES], ["architecture", "structural", "electrical", "plumbing", "site"]);
});

test("a configured HEBERT list is what would be reopened, and apply refuses a bad token or unsaved work", async () => {
  const dead = input({
    processes: [],
    instances: [inst(10, STALE, 8080, true)],
    portOpen: () => false,
    documents: [
      { role: "architecture", title: "Architecture", path: ARCH, workshared: true },
      { role: "structural", path: "D:\\Fomcraft\\HEBERT\\Structural.rvt", workshared: true },
    ],
  });
  const plan = issuePlan(buildRecoveryPlan(dead), new RecoverNonces(), NOW);
  assert.equal(plan.reopen.length, 2);
  assert.equal(plan.reopen[0].open_as, "new_local_from_central");
  assert.equal(plan.reopen[0].unsaved, true, "the modified flag comes from the snapshot");
  assert.equal(plan.reopen[1].unsaved_known, false, "no snapshot for Structural: unknown, not unsaved");
  assert.match(applyRefusal(plan, {}) ?? "", /confirm token/);
  assert.match(applyRefusal(plan, { confirm: plan.confirm }) ?? "", /force_unsaved/);
  const { calls, actions } = mocks();
  const result = await applyRecovery(plan, { confirm: plan.confirm, force_unsaved: true }, { ...actions, alive: () => false });
  assert.equal(result.ok, true);
  assert.equal(result.writes_originals, false);
  assert.match(result.started, /Architecture\.rvt\|D:\\Fomcraft\\HEBERT\\Structural\.rvt/);
  assert.equal(result.closed.length, 0, "a process that is already gone is not killed");
  assert.equal(calls.close, 0);
  assert.match(result.verified[0].detail, /needs the add-in/i);
});

test("apply closes a confirmed hung process gracefully then kills it, and will not close one that is healthy", async () => {
  const samples = new Map<number, { first: number }>();
  const shape = { processes: [revit(10, { responding: false })], portOpen: () => false, documents: [], samples };
  assert.deepEqual(buildRecoveryPlan(input(shape)).would_close, [], "one sample is never enough");
  const hung = issuePlan(buildRecoveryPlan(input({ ...shape, now: NOW + HUNG_CONFIRM_MS })), new RecoverNonces(), NOW);
  assert.deepEqual(hung.would_close, [10]);
  let alive = true;
  const steps: string[] = [];
  const closed = await applyRecovery(hung, { confirm: hung.confirm, force_unsaved: true }, {
    log: () => {},
    alive: () => alive,
    closeGraceful: async (pid) => { steps.push(`grace ${pid}`); return "asked to close"; },
    kill: async (pid) => { steps.push(`kill ${pid}`); alive = false; return "killed"; },
    startRevit: async () => "started",
  });
  assert.deepEqual(steps, ["grace 10", "kill 10"]);
  assert.equal(closed.closed[0].killed, "killed");
  const healthy = buildRecoveryPlan(input());
  const blocked = await applyRecovery(healthy, { confirm: "nope" }, {
    log: () => {},
    alive: () => true,
    closeGraceful: async () => { throw new Error("closed a healthy instance"); },
    kill: async () => { throw new Error("killed a healthy instance"); },
    startRevit: async () => "no",
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.message ?? "", /confirm token/);
});

test("in-flight leases are requeued at the tail and can resume", async () => {
  const board = new BatchBoard({ autoSweep: false, log: () => {} });
  const refs = { kit: ["k"], standards: ["s"], rulebook: ["r"] };
  const held = await board.request({ document: "Architecture", label: "grids", client: "a", references: refs });
  await board.request({ document: "Architecture", label: "walls", client: "b", references: refs });
  const moved = board.requeueForRecovery("Architecture");
  assert.equal(moved.requeued[0].lease, held.lease);
  assert.equal(moved.requeued[0].position, 2);
  const after = board.snapshot().documents as Array<{ holder: unknown; line: Array<{ label: string }> }>;
  assert.equal(after[0].holder, null);
  assert.deepEqual(after[0].line.map((row) => row.label), ["walls", "grids"]);
  const resumed = board.resumeAfterRecovery();
  assert.equal(resumed.length, 1);
  assert.equal((board.snapshot().documents as Array<{ holder: { label: string } }>)[0].holder.label, "walls");
});

test("RR-T01 a missing, empty or different confirm token is refused and nothing is closed", async () => {
  const env = tmpEnv(); const store = new RecoverNonces(); const fx = faulted();
  const plan = issuePlan(buildRecoveryPlan(fx), store, NOW);
  approve("recover_apply", plan, env);
  for (const confirm of [undefined, "", "not-the-token"]) {
    const { calls, actions } = mocks();
    const r = await gatedApply({ confirm }, { input: fx, actions, ai: ai(), env, store, now: NOW, holder: () => null });
    assert.equal(r.ok, false);
    assert.match(r.message ?? "", /\[FMC-RECOVER\] Apply needs the confirm token from plan\. Nothing was closed\./);
    assert.deepEqual(r.closed, []);
    assert.equal(calls.close + calls.kill + calls.start, 0);
  }
});

test("RR-T02 a used token is refused the second time", async () => {
  const env = tmpEnv(); const store = new RecoverNonces(); const fx = faulted();
  const plan = issuePlan(buildRecoveryPlan(fx), store, NOW);
  approve("recover_apply", plan, env);
  const first = mocks();
  const ok = await gatedApply({ confirm: plan.confirm }, { input: fx, actions: first.actions, ai: ai(), env, store, now: NOW, holder: () => null });
  assert.equal(ok.ok, true, ok.message);
  assert.equal(first.calls.close, 1);
  assert.equal(readItem(approvalId("recover_apply", plan), env)?.status, "used");
  approve("recover_apply", plan, env);
  const second = mocks();
  const again = await gatedApply({ confirm: plan.confirm }, { input: fx, actions: second.actions, ai: ai(), env, store, now: NOW + 1000, holder: () => null });
  assert.equal(again.ok, false);
  assert.match(again.message ?? "", /already used once/);
  assert.deepEqual(again.closed, []);
  assert.equal(second.calls.close, 0);
});

test("RR-T03 an expired token is refused and the approval is not used", async () => {
  const env = tmpEnv(); const store = new RecoverNonces(); const fx = faulted();
  const plan = issuePlan(buildRecoveryPlan(fx), store, NOW);
  assert.equal(Date.parse(plan.expires_at ?? ""), NOW + RECOVER_TTL_MS);
  const later = NOW + RECOVER_TTL_MS + 1000;
  const id = approve("recover_apply", plan, env, "Emlyn", later);
  const { calls, actions } = mocks();
  const r = await gatedApply({ confirm: plan.confirm }, { input: { ...fx, now: later }, actions, ai: ai(), env, store, now: later, holder: () => null });
  assert.equal(r.ok, false);
  assert.match(r.message ?? "", /expired/);
  assert.deepEqual(r.closed, []);
  assert.equal(calls.close, 0);
  assert.equal(readItem(id, env)?.status, "approved");
});

test("RR-T04 testing auto-approve of recover_apply is logged, listed and flagged in the reply", async () => {
  const env = tmpEnv(); const store = new RecoverNonces(); const fx = faulted();
  const plan = issuePlan(buildRecoveryPlan(fx), store, NOW);
  assert.equal(plan.unsaved, false);
  const { calls, actions } = mocks();
  const r = await gatedApply({ confirm: plan.confirm }, { input: fx, actions, ai: ai({ mode: "testing", auto_approve: true }), env, store, now: NOW, holder: () => null });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.auto_approved, true);
  assert.equal(r.auto_approved_kind, "recover_apply");
  const line = calls.log.find((l) => l.includes("auto-approved (testing)")) ?? "";
  assert.match(line, /^\[FMC-RECOVER\] recover_apply auto-approved \(testing\)/);
  assert.ok(line.includes(plan.plan_hash));
  assert.match(line, /Emlyn on 2026-11-28 12:54 EAT against Tool Research's recommendation/);
  const item = readItem(approvalId("recover_apply", plan), env);
  assert.equal(item?.by, "auto-approved (testing)");
  assert.equal(item?.command, "recover_apply");
});

test("RR-T05 force_unsaved needs a person even in testing auto-approve; an auto record is refused", async () => {
  const env = tmpEnv(); const store = new RecoverNonces(); const fx = faulted(true);
  const plan = issuePlan(buildRecoveryPlan(fx), store, NOW);
  assert.equal(plan.unsaved, true);
  const testing = ai({ mode: "testing", auto_approve: true });
  const m1 = mocks();
  const r1 = await gatedApply({ confirm: plan.confirm, force_unsaved: true }, { input: fx, actions: m1.actions, ai: testing, env, store, now: NOW, holder: () => null });
  assert.equal(r1.ok, false);
  assert.match(r1.message ?? "", /\[FMC-RECOVER-APPROVAL\].*recover_force_unsaved/);
  assert.equal(m1.calls.close, 0);
  assert.equal(readItem(approvalId("recover_apply", plan), env)?.by, "auto-approved (testing)", "recover_apply may be auto-approved; it is not enough");
  approve("recover_force_unsaved", plan, env, "auto-approved (testing)");
  const m2 = mocks();
  const r2 = await gatedApply({ confirm: plan.confirm, force_unsaved: true }, { input: fx, actions: m2.actions, ai: testing, env, store, now: NOW, holder: () => null });
  assert.equal(r2.ok, false);
  assert.match(r2.message ?? "", /recover_force_unsaved needs a person in every mode/);
  assert.equal(m2.calls.close, 0);
  assert.equal(store.check(plan.confirm, plan.plan_hash, NOW), null, "the nonce was not consumed");
  approve("recover_force_unsaved", plan, env, "Emlyn");
  const m3 = mocks();
  const r3 = await gatedApply({ confirm: plan.confirm, force_unsaved: true }, { input: fx, actions: m3.actions, ai: testing, env, store, now: NOW, holder: () => null });
  assert.equal(r3.ok, true, r3.message);
  assert.equal(r3.approvals?.recover_force_unsaved?.by, "Emlyn");
});

test("RR-T06 a saved document is not unsaved, whatever stale job rows say", () => {
  const plan = buildRecoveryPlan(input({
    instances: [inst(10, FRESH, 8080, false)],
    jobs: [{ pid: 10, state: "running", command: "fmc_model_edit", age_s: 3600 }, { port: 8080, state: "queued", command: "fmc_sheet_create", age_s: 3600 }],
  }));
  assert.equal(plan.instances[0].documents[0].unsaved, false);
  assert.equal(plan.instances[0].documents[0].unsaved_known, true);
  assert.equal(plan.unsaved, false);
  const unknown = buildRecoveryPlan(input({ instances: [inst(10)] }));
  assert.equal(unknown.instances[0].documents[0].unsaved_known, false);
  assert.match(unknown.instances[0].documents[0].risk, /not recorded/);
});

test("RR-T07 a single stale heartbeat is not hung", () => {
  const one = classifyInstance(inst(10, STALE), { now: NOW, heartbeatS: 90, processes: [revit(10)], portOpen: () => false, modalDialog: NO_DIALOG, samples: new Map() });
  assert.ok(!(one.health === "hung" && one.close));
  assert.equal(one.close, false);
  const live = classifyInstance(inst(10, STALE), { now: NOW, heartbeatS: 90, processes: [revit(10)], portOpen: () => true, modalDialog: NO_DIALOG, samples: new Map() });
  assert.equal(live.health, "healthy");
  assert.equal(live.close, false);
  assert.match(live.reasons.join(" "), /left alone/);
});

test("RR-T08 plan stays open: Stop AI, no lease, no approvals, and a token is still issued", () => {
  const env = tmpEnv(); const store = new RecoverNonces();
  const plan = issuePlan(buildRecoveryPlan(faulted()), store, NOW);
  assert.equal(plan.ok, true);
  assert.match(plan.confirm, /^[0-9a-f]{32}$/);
  assert.ok(plan.expires_at);
  assert.equal(readItem(approvalId("recover_apply", plan), env), null, "plan creates no approval");
  assert.equal(store.check(plan.confirm, plan.plan_hash, NOW), null);
});

test("RR-T09 Stop AI and a live lease held by another client refuse apply; a leftover lease on the crashed instance is adopted", async () => {
  const env = tmpEnv(); const store = new RecoverNonces(); const fx = faulted();
  const plan = issuePlan(buildRecoveryPlan(fx), store, NOW);
  approve("recover_apply", plan, env);
  const m1 = mocks();
  const stopped = await gatedApply({ confirm: plan.confirm }, { input: fx, actions: m1.actions, ai: ai({ stop: true }), env, store, now: NOW, holder: () => null });
  assert.equal(stopped.ok, false);
  assert.match(stopped.message ?? "", /Stop AI is on: every AI change is refused until it is switched off/);
  assert.equal(m1.calls.close, 0);
  const live: LeaseHolder = { lease: "L-other", client: "other-session", beat_age_ms: 2000, writes_in_flight: 0 };
  const m2 = mocks();
  const locked = await gatedApply({ confirm: plan.confirm }, { input: fx, actions: m2.actions, ai: ai(), env, store, now: NOW, client: "me", holder: (d) => (d === ARCH ? live : null) });
  assert.equal(locked.ok, false);
  assert.match(locked.message ?? "", /\[FMC-BATCH-LOCKED\] fmc_recover_revit_apply/);
  assert.equal(m2.calls.close, 0);
  assert.equal(store.check(plan.confirm, plan.plan_hash, NOW), null, "the nonce was not consumed");
  assert.equal(readItem(approvalId("recover_apply", plan), env)?.status, "approved");
  const m3 = mocks();
  const adopted = await gatedApply({ confirm: plan.confirm }, { input: fx, actions: m3.actions, ai: ai(), env, store, now: NOW, client: "me", holder: (d) => (d === ARCH ? { ...live, writes_in_flight: 1 } : null) });
  assert.equal(adopted.ok, true, adopted.message);
  assert.deepEqual(adopted.adopted_leases, ["L-other (Architecture)"]);
});

test("RR-T10 auto-approve outside testing mode is refused with no auto-approved line", async () => {
  const env = tmpEnv(); const store = new RecoverNonces(); const fx = faulted();
  const plan = issuePlan(buildRecoveryPlan(fx), store, NOW);
  const { calls, actions } = mocks();
  const r = await gatedApply({ confirm: plan.confirm }, { input: fx, actions, ai: ai({ mode: "strict", auto_approve: true }), env, store, now: NOW, holder: () => null });
  assert.equal(r.ok, false);
  assert.match(r.message ?? "", /\[FMC-RECOVER-APPROVAL\]/);
  assert.equal(calls.close, 0);
  assert.ok(!calls.log.some((l) => l.includes("auto-approved")));
  assert.equal(readItem(approvalId("recover_apply", plan), env)?.status, "pending", "a request waits in the pane");
  const full = await gatedApply({ confirm: plan.confirm }, { input: fx, actions, ai: ai({ access: "full" }), env, store, now: NOW, holder: () => null });
  assert.match(full.message ?? "", /\[FMC-RECOVER-APPROVAL\]/, "full access does not skip the approval");
});

test("RR-T11 hung needs two samples 30 s apart with several signals; a dialog or a live job holds it", () => {
  const facts = { heartbeatS: 90, processes: [revit(10, { responding: false })], portOpen: () => false, modalDialog: NO_DIALOG };
  const samples = new Map<number, { first: number }>();
  const first = classifyInstance(inst(10, STALE), { ...facts, now: NOW, samples });
  assert.equal(first.close, false);
  assert.equal(first.health, "suspected_hung");
  const early = classifyInstance(inst(10, STALE), { ...facts, now: NOW + 10_000, samples });
  assert.equal(early.close, false, "10 s is too soon");
  const second = classifyInstance(inst(10, STALE), { ...facts, now: NOW + 30_000, samples });
  assert.equal(second.health, "hung");
  assert.equal(second.close, true);
  assert.match(second.reasons.join(" | "), /not responding/);
  assert.match(second.reasons.join(" | "), /port is not accepting/);
  assert.match(second.reasons.join(" | "), /no modal dialog/);
  const dlg = new Map<number, { first: number }>();
  classifyInstance(inst(10, STALE), { ...facts, now: NOW, samples: dlg });
  const dialog = classifyInstance(inst(10, STALE), { ...facts, now: NOW + 30_000, samples: dlg, modalDialog: () => "Save changes?" });
  assert.equal(dialog.close, false);
  assert.match(dialog.reasons.join(" "), /dialog/);
  const jobs = new Map<number, { first: number }>();
  classifyInstance(inst(10, STALE), { ...facts, now: NOW, samples: jobs });
  const job = classifyInstance(inst(10, STALE), { ...facts, now: NOW + 30_000, samples: jobs, jobs: [{ pid: 10, state: "running", command: "fmc_model_edit", age_s: 5 }] });
  assert.equal(job.close, false);
  const staleJob = new Map<number, { first: number }>();
  classifyInstance(inst(10, STALE), { ...facts, now: NOW, samples: staleJob, jobs: [{ pid: 10, state: "running", age_s: 3600 }] });
  assert.equal(classifyInstance(inst(10, STALE), { ...facts, now: NOW + 30_000, samples: staleJob, jobs: [{ pid: 10, state: "running", age_s: 3600 }] }).close, true, "a stale job row is not live");
});

test("RR-T12 static: plan is not a write; apply is fmc_recover_revit_apply and calls Stop AI, the AI gate, the lease and the approvals", () => {
  assert.ok(READ_VIA_SEND_COMMAND.has("fmc_document_info"));
  assert.ok(!WRITE_COMMANDS.has("fmc_recover_revit"), "plan is not classified as a write");
  assert.ok(WRITE_COMMANDS.has("fmc_recover_revit_apply"), "apply has its own write name");
  assert.ok(NEVER.fmc_recover_revit_apply);
  const src = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
  const gate = src("../../src/fmc/recovergate.ts");
  const order = ["deps.ai?.stop", "store.check(", "applyRefusal(", "generalState(", "holderOf(", "checkRecoverApproval(\"recover_apply\"", "store.use(", "applyRecovery("].map((s) => gate.indexOf(s));
  assert.ok(order.every((i) => i > 0), `every gate is in the apply path: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, "Stop AI, nonce, basics, AI gate, lease, approvals, then spend and close");
  const tool = src("../../src/tools/fmc_recover_revit.ts");
  assert.ok(tool.includes("gatedApply(") && tool.includes("issuePlan("));
  assert.ok(!/applyRecovery\(/.test(tool), "the tool never calls the engine directly");
});