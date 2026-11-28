import { test } from "node:test";
import assert from "node:assert/strict";
import { paneApply, paneCorrection, paneLabel, paneReferences, PANE_BOT, PANE_DECISIONS_ID, PANE_RULEBOOK, runPaneApply, type ServiceSession, type ToolReply } from "./paneapply.js";

const ARGS = { path: "C:\\Kit\\05_Scripts\\Dynamo\\g.dyn", inputs: { a1: 3 }, document: "C:\\P\\01_WIP\\m.rvt", approval_id: "gap-1", plan_hash: "H1", graph_id: "05_scripts\\dynamo\\g.dyn", graph_sha256: "sha-g", allowlist_version: "v3" };

/** A scripted service: each tool:action returns the next scripted reply (or a default); every call is recorded. */
function mock(script: Record<string, Array<ToolReply | Error>> = {}): ServiceSession & { calls: Array<{ tool: string; args: Record<string, unknown> }>; closed: boolean } {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const defaults: Record<string, ToolReply> = {
    "fmc_batch:request": { isError: false, body: { ok: true, state: "queued", lease: "L1" } },
    "fmc_batch:wait": { isError: false, body: { ok: true, state: "granted", lease: "L1" } },
    "fmc_dynamo:plan": { isError: false, body: { action: "plan", plan_hash: "H1" } },
    "fmc_dynamo:run": { isError: false, body: { ok: true, ran: true } },
    "fmc_batch:release": { isError: false, body: { ok: true, released: true } },
    "fmc_batch:cancel": { isError: false, body: { ok: true, cancelled: true } },
    fmc_batch_undo: { isError: false, body: { deleted: [] } },
  };
  const session = {
    calls, closed: false,
    async call(tool: string, args: Record<string, unknown>): Promise<ToolReply> {
      calls.push({ tool, args });
      const key = typeof args.action === "string" ? `${tool}:${args.action}` : tool;
      const next = script[key]?.shift();
      if (next instanceof Error) throw next;
      return next ?? defaults[key] ?? { isError: true, body: { message: "unexpected " + key } };
    },
    async close() { session.closed = true; },
  };
  return session;
}
const order = (s: ReturnType<typeof mock>) => s.calls.map((c) => (typeof c.args.action === "string" ? `${c.tool}:${c.args.action}` : c.tool));

test("pane apply: one session, in order: request, wait, plan again, run with batch_lease + approval_id, release ok", async () => {
  const s = mock();
  const r = await paneApply(s, ARGS);
  assert.equal(r.ok, true);
  assert.deepEqual(order(s), ["fmc_batch:request", "fmc_batch:wait", "fmc_dynamo:plan", "fmc_dynamo:run", "fmc_batch:release"]);
  const [request, , plan, run, release] = s.calls;
  assert.equal(request.args.bot, PANE_BOT);
  assert.equal(request.args.label, paneLabel(ARGS.graph_id));
  assert.match(String(request.args.label), /^pane graph .+ by /);
  assert.equal(request.args.document, ARGS.document);
  const refs = paneReferences(ARGS);
  assert.deepEqual(refs, {
    kit: ["05_scripts\\dynamo\\g.dyn@sha-g"],
    standards: [PANE_DECISIONS_ID, "allowlist@v3"],
    rulebook: [...PANE_RULEBOOK],
    plan: ["H1"],
    approval: ["gap-1"],
  });
  assert.deepEqual(request.args.references, refs);
  for (const ids of Object.values(refs)) assert.ok(ids.length > 0 && ids.every((id) => id.length > 0));
  assert.ok(String(request.args.correction).length > 0);
  assert.deepEqual(plan.args, { action: "plan", path: ARGS.path, inputs: ARGS.inputs, mode: "apply", document: ARGS.document });
  assert.deepEqual(run.args, { action: "run", path: ARGS.path, inputs: ARGS.inputs, mode: "apply", document: ARGS.document, batch_lease: "L1", approval_id: "gap-1" });
  assert.equal(release.args.lease, "L1");
  assert.equal(release.args.outcome, "ok");
  assert.equal(JSON.stringify(s.calls).includes("requested_by"), false);
});

test("pane apply: a plan_hash that changed while waiting releases the lease, runs nothing and asks a person again", async () => {
  const s = mock({ "fmc_dynamo:plan": [{ isError: false, body: { plan_hash: "H2" } }] });
  const r = await paneApply(s, ARGS);
  assert.equal(r.ok, false);
  if (!r.ok) { assert.equal(r.code, "FMC-GRAPH-REAPPROVE"); assert.equal(r.plan_hash, "H2"); }
  assert.deepEqual(order(s), ["fmc_batch:request", "fmc_batch:wait", "fmc_dynamo:plan", "fmc_batch:release"]);
  assert.equal(s.calls.at(-1)!.args.outcome, "ok");
});

test("pane apply: a failed run is undone, then released failed (finally); a thrown run too", async () => {
  const failed = mock({ "fmc_dynamo:run": [{ isError: true, body: { code: "FMC-GRAPH-APPROVAL-USED", message: "[FMC-GRAPH-APPROVAL-USED] used" } }] });
  const r = await paneApply(failed, ARGS);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "FMC-GRAPH-APPROVAL-USED");
  assert.deepEqual(order(failed), ["fmc_batch:request", "fmc_batch:wait", "fmc_dynamo:plan", "fmc_dynamo:run", "fmc_batch_undo", "fmc_batch:release"]);
  const undo = failed.calls[4].args;
  assert.deepEqual([undo.batch_id, undo.dry_run, undo.confirm, undo.batch_lease], ["L1", false, true, "L1"]);
  assert.equal(failed.calls[5].args.outcome, "failed");

  const thrown = mock({ "fmc_dynamo:run": [new Error("socket closed")] });
  const t = await paneApply(thrown, ARGS);
  assert.equal(t.ok, false);
  assert.deepEqual(order(thrown).slice(-2), ["fmc_batch_undo", "fmc_batch:release"]);
  assert.equal(thrown.calls.at(-1)!.args.outcome, "failed");
});

test("pane apply: a lease never granted is cancelled, nothing plans or runs; a refused request holds nothing", async () => {
  const s = mock({ "fmc_batch:wait": [{ isError: false, body: { state: "queued" } }, { isError: false, body: { state: "queued" } }] });
  const r = await paneApply(s, { ...ARGS, wait_rounds: 2 });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "FMC-BATCH-WAIT");
  assert.deepEqual(order(s), ["fmc_batch:request", "fmc_batch:wait", "fmc_batch:wait", "fmc_batch:cancel"]);

  const refused = mock({ "fmc_batch:request": [{ isError: true, body: { code: "FMC-BATCH-BAD", message: "[FMC-BATCH-BAD] references" } }] });
  const q = await paneApply(refused, ARGS);
  assert.equal(q.ok, false);
  assert.deepEqual(order(refused), ["fmc_batch:request"]);
});

test("pane apply: an exception before the run releases ok without undo; missing approval refuses before any call; session always closes", async () => {
  const s = mock({ "fmc_dynamo:plan": [new Error("timeout")] });
  const r = await paneApply(s, ARGS);
  assert.equal(r.ok, false);
  assert.deepEqual(order(s), ["fmc_batch:request", "fmc_batch:wait", "fmc_dynamo:plan", "fmc_batch:release"]);
  assert.equal(s.calls.at(-1)!.args.outcome, "ok");

  const none = mock();
  const n = await runPaneApply({ ...ARGS, approval_id: "" }, async () => none);
  assert.equal(n.ok, false);
  if (!n.ok) assert.equal(n.code, "FMC-GRAPH-FORM-ARGS");
  assert.equal(none.calls.length, 0);
  assert.equal(none.closed, true);

  const off = await runPaneApply(ARGS, async () => { throw new Error("[FMC-SERVICE-OFF] not running"); });
  assert.equal(off.ok, false);
  if (!off.ok) assert.equal(off.code, "FMC-SERVICE-OFF");
});

test("pane apply: kit, standards and rulebook stay stable across a retry; correction is present; bot and label are not overridable", async () => {
  const first = mock({ "fmc_dynamo:run": [{ isError: true, body: { code: "FMC-GRAPH-RUN", message: "failed" } }] });
  await paneApply(first, { ...ARGS, bot: "attacker", label: "forged" });
  const req1 = first.calls[0].args;
  assert.equal(req1.bot, PANE_BOT);
  assert.equal(req1.label, paneLabel(ARGS.graph_id));
  assert.notEqual(req1.label, "forged");
  assert.ok(String(req1.correction).length > 0);

  const retry = mock({ "fmc_dynamo:plan": [{ isError: false, body: { plan_hash: "H2" } }] });
  const note = "reapproved after plan_hash moved";
  const r = await paneApply(retry, { ...ARGS, approval_id: "gap-2", plan_hash: "H2", bot: "other", label: "nope", correction: note });
  assert.equal(r.ok, true);
  const req2 = retry.calls[0].args;
  assert.equal(req2.bot, PANE_BOT);
  assert.equal(req2.label, paneLabel(ARGS.graph_id));
  assert.equal(req2.correction, note);
  const a = req1.references as Record<string, string[]>;
  const b = req2.references as Record<string, string[]>;
  assert.deepEqual(a.rulebook, ["D6", "R-7"]);
  assert.deepEqual(b.rulebook, a.rulebook);
  assert.deepEqual(a.kit, b.kit);
  assert.deepEqual(a.standards, b.standards);
  assert.notDeepEqual(a.plan, b.plan);
  assert.notDeepEqual(a.approval, b.approval);
  assert.notEqual(String(req1.correction), String(req2.correction));
  // Auto note, when the caller leaves correction empty, still names the new plan and approval.
  assert.match(paneCorrection({ plan_hash: "H2", approval_id: "gap-2" }), /H2/);
  assert.match(paneCorrection({ plan_hash: "H2", approval_id: "gap-2" }), /gap-2/);
});
