/**
 * Apply a graph from the pane (Check > Graphs, D6, Builder 7) with a batch_lease (INTERFACES-builder6.md v1.3 section 12.5).
 *
 * A CLI apply is always refused (FMC-BATCH-LOCKED): leases live in the one shared MCP service, and a write must come from
 * the same client session that holds the lease. So the pane CLI command graph_pane_apply opens ONE client session to the
 * service and, in this order:
 *   0. (before this) the pane planned through the CLI, a person asked (graph_request) and approved (graph_approve). The
 *      approval comes BEFORE the lease, so no lease is held while a person decides.
 *   1. fmc_batch request {document, label "pane graph <graph_id> by <OS user>", bot "pane" (both set here, never from the caller),
 *      references as paneReferences} and fmc_batch wait until granted. A retry after failure always sends a correction note.
 *   2. fmc_dynamo plan again (same path, inputs, mode apply). A changed plan_hash means the model moved while waiting:
 *      release the lease (nothing written) and return FMC-GRAPH-REAPPROVE, so the pane asks a person again.
 *   3. fmc_dynamo run mode apply with batch_lease and approval_id (the run gate claims the single-use approval).
 *   4. finally: fmc_batch release outcome ok; or, after a failed or thrown run, fmc_batch_undo (apply) then release failed.
 *      A request that was never granted is cancelled.
 * The session is an interface so tests mock it; the real one (connectService) reads the service token inside this process
 * only, never logs, prints or returns it.
 */
import fs from "node:fs";
import { paneUser } from "./approvals.js";
import { readAllowlist } from "./allowlist.js";

export interface ToolReply { isError: boolean; body: Record<string, unknown> }
export interface ServiceSession {
  call(tool: string, args: Record<string, unknown>): Promise<ToolReply>;
  close(): Promise<void>;
}

export interface PaneApplyArgs {
  path: string;
  inputs: Record<string, unknown>;
  document: string;
  approval_id: string;
  /** The plan_hash the person approved. */
  plan_hash: string;
  graph_id: string;
  /** Graph sha256 from the plan summary (kit reference is graph_id@sha256). */
  graph_sha256: string;
  /** Allowlist version for standards (default: readAllowlist). */
  allowlist_version?: string;
  /** Optional reason on a retry; when omitted a unique note is made from this plan and approval. */
  correction?: string;
  /** fmc_batch wait rounds of up to 60 s each before giving up (default 10). */
  wait_rounds?: number;
  /** Ignored: bot is always "pane". */
  bot?: string;
  /** Ignored: the label is "pane graph <graph_id> by <OS user>". */
  label?: string;
}

export type PaneApplyResult =
  | { ok: true; lease: string; plan_hash: string; run: Record<string, unknown>; released: Record<string, unknown> | null; steps: string[] }
  | { ok: false; code: string; message: string; plan_hash?: string; lease?: string; released?: Record<string, unknown> | null; undo?: Record<string, unknown> | null; steps: string[] };

const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** Required lease categories stay stable for the same graph and decisions; plan and approval change per run (FMC-BATCH-SAMEFIX). */
export const PANE_BOT = "pane";
export const PANE_RULEBOOK = ["D6", "R-7"] as const;
export const PANE_DECISIONS_ID = "decisions:D1-D14@2026-11-28";

export function paneLabel(graphId: string, env: NodeJS.ProcessEnv = process.env): string {
  return `pane graph ${graphId || "graph"} by ${paneUser(env) || "person"}`;
}

export function paneCorrection(args: Pick<PaneApplyArgs, "plan_hash" | "approval_id" | "correction">): string {
  const given = (args.correction ?? "").trim();
  if (given) return given;
  return `reapproved after plan_hash moved; plan ${args.plan_hash} approval ${args.approval_id}`;
}

export function paneReferences(args: Pick<PaneApplyArgs, "graph_id" | "graph_sha256" | "plan_hash" | "approval_id" | "allowlist_version">, env: NodeJS.ProcessEnv = process.env): Record<string, string[]> {
  const version = (args.allowlist_version ?? "").trim() || readAllowlist(env).version;
  return {
    kit: [`${args.graph_id || "graph"}@${args.graph_sha256}`],
    standards: [PANE_DECISIONS_ID, `allowlist@${version}`],
    rulebook: [...PANE_RULEBOOK],
    plan: [args.plan_hash],
    approval: [args.approval_id],
  };
}

function errorOf(reply: ToolReply, fallback: string): { code: string; message: string } {
  const code = text(reply.body.code) || fallback;
  const message = text(reply.body.message) || text(reply.body.error) || `[${code}]`;
  return { code, message };
}

export async function paneApply(session: ServiceSession, args: PaneApplyArgs): Promise<PaneApplyResult> {
  const steps: string[] = [];
  const call = async (tool: string, a: Record<string, unknown>): Promise<ToolReply> => {
    steps.push(text(a.action) ? `${tool}:${text(a.action)}` : tool);
    return session.call(tool, a);
  };
  for (const [key, value] of [["path", args.path], ["document", args.document], ["approval_id", args.approval_id], ["plan_hash", args.plan_hash]] as const) {
    if (!value.trim()) return { ok: false, code: "FMC-GRAPH-FORM-ARGS", message: `[FMC-GRAPH-FORM-ARGS] graph_pane_apply needs ${key}.`, steps };
  }
  const references = paneReferences(args);
  const requested = await call("fmc_batch", {
    action: "request", document: args.document, label: paneLabel(args.graph_id), bot: PANE_BOT, references,
    correction: paneCorrection(args),
  });
  const lease = text(requested.body.lease);
  if (requested.isError || !lease) return { ok: false, ...errorOf(requested, "FMC-BATCH-REFUSED"), steps };

  let granted = text(requested.body.state) === "granted";
  let running = false;
  let outcome: "ok" | "failed" = "ok";
  let failure = "";
  let undo: Record<string, unknown> | null = null;
  let result: PaneApplyResult | null = null;
  try {
    for (let round = 0; !granted && round < (args.wait_rounds ?? 10); round++) {
      const waited = await call("fmc_batch", { action: "wait", lease, timeout_s: 60 });
      if (waited.isError) { result = { ok: false, ...errorOf(waited, "FMC-BATCH-WAIT"), lease, steps }; break; }
      granted = text(waited.body.state) === "granted";
    }
    if (!result && !granted) result = { ok: false, code: "FMC-BATCH-WAIT", message: "[FMC-BATCH-WAIT] The lease was not granted in time. Nothing ran; try again later.", lease, steps };
    if (!result) {
      const replanned = await call("fmc_dynamo", { action: "plan", path: args.path, inputs: args.inputs, mode: "apply", document: args.document });
      const hash = text(replanned.body.plan_hash);
      if (replanned.isError || !hash) {
        result = { ok: false, ...errorOf(replanned, "FMC-GRAPH-PLAN"), lease, steps };
      } else if (hash !== args.plan_hash) {
        result = { ok: false, code: "FMC-GRAPH-REAPPROVE", message: "[FMC-GRAPH-REAPPROVE] The model changed while waiting for the lease, so the plan changed. Nothing ran. Ask a person to approve the new plan.", plan_hash: hash, lease, steps };
      } else {
        running = true;
        const run = await call("fmc_dynamo", { action: "run", path: args.path, inputs: args.inputs, mode: "apply", document: args.document, batch_lease: lease, approval_id: args.approval_id });
        if (run.isError || run.body.refused === true || run.body.ok === false) {
          outcome = "failed";
          const e = errorOf(run, "FMC-GRAPH-RUN");
          failure = e.message;
          result = { ok: false, ...e, lease, steps };
        } else {
          result = { ok: true, lease, plan_hash: hash, run: run.body, released: null, steps };
        }
      }
    }
  } catch (error) {
    // Only a run that started can have written: then undo and release failed. Before it, nothing changed.
    if (running) outcome = "failed";
    failure = error instanceof Error ? error.message : String(error);
    result = { ok: false, code: "FMC-GRAPH-RUN", message: `[FMC-GRAPH-RUN] ${failure}`, lease, steps };
  } finally {
    let released: Record<string, unknown> | null = null;
    try {
      if (!granted) {
        released = (await call("fmc_batch", { action: "cancel", lease })).body;
      } else {
        if (outcome === "failed") {
          try {
            undo = (await call("fmc_batch_undo", { batch_id: lease, document: args.document, dry_run: false, confirm: true, batch_lease: lease, references })).body;
          } catch (error) { undo = { ok: false, error: error instanceof Error ? error.message : String(error) }; }
        }
        released = (await call("fmc_batch", { action: "release", lease, outcome, summary: `pane graph ${args.graph_id}`, ...(failure ? { error: failure.slice(0, 1000) } : {}) })).body;
      }
    } catch (error) {
      released = { ok: false, error: `release failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (result) {
      result.released = released;
      if (!result.ok) result.undo = undo;
    }
  }
  return result!;
}

/**
 * The real session: one MCP client over the service's HTTP endpoint (the stdio shim's transport). The bearer token is
 * read from the token file inside this process only; it is never logged, printed, returned or put in an error.
 */
export async function connectService(opts: { url?: string; port?: number; tokenFile?: string } = {}): Promise<ServiceSession> {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { httpPort, tokenPath } = await import("../httpservice.js");
  let token = "";
  try { token = fs.readFileSync(opts.tokenFile ?? tokenPath(), "utf8").replace(/^\uFEFF/, "").trim(); } catch { token = ""; }
  if (!token) throw new Error("[FMC-SERVICE-OFF] The Formcraft service is not running (no service token). Start it, then try again.");
  const url = opts.url ?? `http://127.0.0.1:${opts.port ?? httpPort()}/mcp`;
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  token = "";
  const client = new Client({ name: "formcraft-pane-graph", version: "1" });
  try { await client.connect(transport); } catch { throw new Error(`[FMC-SERVICE-OFF] Can't reach the Formcraft service at ${url}.`); }
  return {
    async call(tool, args) {
      const reply = await client.callTool({ name: tool, arguments: args }) as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
      const raw = reply.content?.find((c) => c.type === "text")?.text ?? "{}";
      let body: Record<string, unknown>;
      try { const parsed = JSON.parse(raw); body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { value: parsed }; } catch { body = { message: raw }; }
      return { isError: reply.isError === true, body };
    },
    async close() { await client.close(); },
  };
}

/** graph_pane_apply: connect, apply, always close. */
export async function runPaneApply(args: PaneApplyArgs, connect: () => Promise<ServiceSession> = () => connectService()): Promise<PaneApplyResult> {
  let session: ServiceSession;
  try { session = await connect(); } catch (error) {
    return { ok: false, code: "FMC-SERVICE-OFF", message: error instanceof Error ? error.message : String(error), steps: [] };
  }
  try { return await paneApply(session, args); } finally { await session.close().catch(() => undefined); }
}
