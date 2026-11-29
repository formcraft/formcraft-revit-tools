import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { withRevitConnection } from "../utils/ConnectionManager.js";
import { revitTarget } from "../fmc/target.js";
import { jobMaxMs } from "../utils/SocketClient.js";
import { GuardConfig, configPath, loadConfig } from "../fmc/policy.js";
import { imageDir } from "../fmc/images.js";
import { COMMAND_GROUPS, LEVELS, Level, NEVER, USER_LINE, aiVerdict, generalState, modelParts, projectCode, projectKey } from "../fmc/aiuse.js";
import { planEnableCopy } from "../fmc/opencopy.js";
import { formcraftDir, loadAiConfig, loadRulebook, loadState, readItem, readQueue, setResult, setStatus } from "../fmc/aiuse_io.js";
import { failures, readUsage, summariseUsage } from "../fmc/usage.js";
import { readSyncAutoLog, syncAutoInEffect } from "../fmc/syncauto.js";
import { syncSettings } from "../fmc/batchsync.js";
import { CENTRAL_APPROVAL, ISO_FOLDERS_APPROVAL } from "../fmc/centralguard.js";
import { runCentralFromPane } from "./fmc_central.js";
import { runFmcIsoFolders } from "./fmc_iso_folders.js";

const win = path.win32;

function reply(body: object, isError = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }], isError };
}

const inboxDir = () => win.join(formcraftDir(), "ai_inbox");
const inboxUnread = () => { try { return fs.readdirSync(inboxDir()).filter((f) => f.endsWith(".json")).filter((f) => !JSON.parse(fs.readFileSync(win.join(inboxDir(), f), "utf8")).read).length; } catch { return 0; } };

/** What people sent the AI from the pane (Send to AI): their note, the elements and the picture; unread first, then marked read. */
export function readInbox(dir = inboxDir()) {
  let items: Array<Record<string, any>> = [];
  try { items = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(win.join(dir, f), "utf8"))); } catch { /* empty */ }
  const unread = items.filter((i) => !i.read).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
  for (const i of unread.slice(0, 3)) {
    const png = win.join(dir, i.id + ".png");
    if (fs.existsSync(png)) content.push({ type: "image", data: fs.readFileSync(png).toString("base64"), mimeType: "image/png" });
    i.read = true;
    try { fs.writeFileSync(win.join(dir, i.id + ".json"), JSON.stringify(i, null, 2)); } catch { /* still shown */ }
  }
  content.unshift({ type: "text", text: JSON.stringify({ unread: unread.length, shown: unread.slice(0, 3).map(({ read, ...x }) => x),
    next: unread.length ? "The person's note says what's wrong; the ids are the elements they selected (red in the picture). Look closer with see_view ids, fix with modify_model, then say what you changed." : "Nothing new from the pane" }, null, 2) });
  return { content, isError: false };
}

export const FMC_AI_DESCRIPTION =
  "The AI-assisted modeller (Manual Part 18 change request, docs/AI_ASSISTED_MODELLER.md). status: whether AI may " +
    "change the model, and why: the firm and project switch, the involvement band, each operation group's level " +
    "(Off, Suggest, Fix with approval, Auto in WIP), the limits and today's use. queue: batches waiting for the " +
    "author's approval. stop: Stop AI, refusing every AI change until a person resumes it in the pane. Approving a " +
    "batch, resuming and changing the settings are done by a person in the pane, never through this tool. The General " +
    "AI switch (On, Off, Stopped) is the one setting users see: status says its state for the open model's project. " +
    "An approved batch runs from the pane when the person approves it: check queue (status, result) before sending a " +
    "batch again. usage: facts about every tool call by build (calls, median time, failures), for your own experience " +
    "report; write that report yourself, from what you experienced: this tool gives facts, not the report. " +
    "inbox (owner 26 Oct): what the person sent you from the pane (Send to AI): a picture of their view with the " +
    "elements they selected in red, the ids and their note; status says inbox_unread. " +
    "wait (owner 26 Oct): after a batch is queued for approval, call wait with its id instead of ending your turn; it " +
    "holds until the person approves or rejects (no tokens are spent while it holds). If it says still waiting, call it " +
    "again. When it says done, go straight on with the next batch of your plan: don't end your turn while work remains " +
    "and the switch is On. With access full (status says), every tool is yours like a person's, each batch approved: " +
    "never tell the person to do something themselves when a tool can do it; where no tool covers it and allow_code is " +
    "on, propose a send_code_to_revit batch (the person sees the code before approving); otherwise say which tool is " +
    "missing so it can be built. " +
    "enable_copy turns the General AI switch On for one verification-copy path only. It does not turn on the project " +
    "switch, so a live model that shares the copy's project code stays Off. protected_roots is required. Stop AI still wins. " +
    "status also shows sync_auto_approve: whether a direct sync can run on its own (testing, auto_approve and " +
    "auto_approve_sync), and the recent lines from FMC_SyncAutoApprove.jsonl. " +
    "policy: the effective approve, save and sync policy (batch-end, the managed timer and a direct sync). " +
    "It does not write fmc_guard.json. When auto_approve_sync is in effect, an AI sync is listed in Approvals as auto-approved (sync). " +
    "Relinquish of other people's elements is never automatic.";

export const FMC_AI_SHAPE = {
  action: z.enum(["status", "queue", "stop", "usage", "wait", "inbox", "failures", "enable_copy", "policy"]),
  document: z.string().optional().describe("enable_copy: the copy's full .rvt path, or its title when that copy is open"),
  protected_roots: z.array(z.string()).optional().describe("enable_copy: the named originals folder in protected_roots. Required."),
  live_paths: z.array(z.string()).optional().describe("enable_copy: full paths of the live originals. Refused."),
  id: z.string().optional().describe("wait: the batch id from the queue message; queue: one batch, in full"),
  status: z.string().optional().describe("queue: pending, approved, used, rejected, done, failed or running"),
  limit: z.number().int().min(1).max(200).optional().describe("queue: how many (default 20, newest first)"),
  timeout_s: z.number().int().min(1).max(55).optional().default(50).describe("wait: how long to hold, at most 55 s; call again while it says waiting"),
  since: z.string().optional().describe("usage: from this time (ISO); default: everything recorded"),
};

export type FmcAiArgs = z.infer<z.ZodObject<typeof FMC_AI_SHAPE>>;

/**
 * What an AI may approve, save and sync, from the guard that is already loaded.
 * Does not write fmc_guard.json. Defaults stay as shipped: auto_approve_sync is off unless the file says otherwise.
 */
export function effectivePolicy(config: GuardConfig, ai = loadAiConfig(config)) {
  const sync = syncSettings(config);
  const inEffect = syncAutoInEffect(ai);
  const saveMinutes = ai?.auto_save_minutes ?? (ai?.mode === "testing" ? 10 : 0);
  return {
    approve: ai?.mode === "testing" && ai.auto_approve === true ? "auto" : "manual",
    save: {
      auto_save_minutes: saveMinutes,
      workshared: "never",
      save_exclude: "never",
      protected_paths: "never",
    },
    sync: {
      auto_approve_sync: ai?.auto_approve_sync === true,
      in_effect: inEffect,
      approval_label: "auto-approved (sync)",
      batch_end: sync.onBatchEnd,
      timer_minutes: sync.minutes,
      direct: inEffect ? "auto" : "manual",
      managed: inEffect ? "auto" : "follows sync_minutes and sync_on_batch_end without an Approvals row",
    },
    relinquish_others: "never",
    mode: ai?.mode ?? "strict",
    stop: ai?.stop === true,
    ai_on: ai?.on === true && ai?.stop !== true,
  };
}

/** The policy for the document a call works on, one line per group. */
export function policySummary(config: GuardConfig, active: any) {
  const { book, file, section, problems } = loadRulebook(config);
  const ai = loadAiConfig(config);
  const state = loadState();
  const groups = book ? Object.entries(book.groups).map(([id, g]) => {
    const command = Object.entries(COMMAND_GROUPS).find(([, gr]) => gr === id)?.[0];
    const v = command && active ? aiVerdict({ command, doc: active, elements: 1, approved: true }, config, book, ai, state) : null;
    return { group: id, name: g.name, auto_allowed: g.auto_allowed, level: ai?.levels[id] ?? "Suggest",
      tools: Object.entries(COMMAND_GROUPS).filter(([, gr]) => gr === id).map(([c]) => c),
      allowed_now: v?.ok ?? false, why: v ? (v.ok ? "allowed" : v.reasons[0]) : command ? "no document" : "no tool in this group yet" };
  }) : [];
  const { project, role } = active?.title ? modelParts(active.title) : { project: "", role: "" };
  const p = ai?.projects?.[project] ?? {};
  const state3 = active?.title ? generalState(ai, active.title, active.path ?? "") : ai?.stop ? "Stopped" : "Off";
  // Testing mode keys a non-compliant model by its project folder or file name; strict mode needs the FMC project code.
  const key = active?.title ? projectKey(active.title, active.path ?? "", ai?.mode) : "";
  return {
    // The one setting users see (owner 26 Oct): the plain state and line for the open model's project.
    general: {
      state: state3, project: key || null, mode: ai?.mode ?? "strict", access: ai?.access ?? "general", allow_code: ai?.allow_code ?? false, inbox_unread: inboxUnread(), auto_approve: ai?.mode === "testing" && ai?.auto_approve === true,
      auto_approve_sync: ai?.auto_approve_sync === true, sync_auto_approve: ai?.mode === "testing" && ai?.auto_approve === true && ai?.auto_approve_sync === true,
      compliant: !active?.title || !!projectCode(active.title), section: ai ? "present" : "missing (the AI switch creates it)",
      rulebook_general: !!book?.general, covers: book?.general?.groups ?? [],
      line: state3 === "On" ? "AI is on for this project: every change waits for your approval." : state3 === "Stopped" ? USER_LINE.stopped
        : active?.title && !key ? USER_LINE.notCompliant : USER_LINE.off,
    },
    on: !!ai && !!book && !ai.stop && (p.on ?? ai.on), stop: ai?.stop ?? false,
    rulebook: book ? file : null, rulebook_read: file ? `${win.basename(file)}${section ? ` (${section})` : " (no AI-modeller section)"}` : null,
    rulebook_problems: problems,
    guard_section: ai ? "present" : "missing: AI-assisted modelling is Off",
    model: active?.title ?? null, project, role,
    involvement: p.involvement ?? ai?.involvement ?? book?.default_involvement ?? 0,
    limits: book?.limits ?? null, today: state.models[(active?.path ?? "").toLowerCase()] ?? null,
    sync_auto_approve: {
      enabled: ai?.auto_approve_sync === true,
      in_effect: ai?.mode === "testing" && ai?.auto_approve === true && ai?.auto_approve_sync === true,
      recent: readSyncAutoLog(process.env, 10),
    },
    groups, never: NEVER,
  };
}

/** Turns the General AI switch on for one copy path. The project-wide switch is left as it is. */
export async function enableCopy(args: FmcAiArgs, config: GuardConfig): Promise<Record<string, unknown>> {
  let file = (args.document ?? "").trim();
  if (!file || !win.extname(file)) {
    try {
      const info = await withRevitConnection((c) => c.sendRaw("fmc_document_info", file ? { document: file } : {}, 30000));
      const found = info?.active?.path;
      if (typeof found === "string" && found) file = found;
    } catch (e) {
      return { refused: true, reasons: [`Could not resolve the copy in Revit: ${e instanceof Error ? e.message : String(e)}`] };
    }
  }
  const plan = planEnableCopy(file, config, args.protected_roots ?? [], args.live_paths ?? []);
  if (!plan.ok) return { refused: true, reasons: plan.reasons };
  const guardFile = configPath();
  let raw: Record<string, unknown> = {};
  try { raw = JSON.parse(fs.readFileSync(guardFile, "utf8").replace(/^\uFEFF/, "")); }
  catch { return { refused: true, reasons: [`Can't read ${guardFile}: the AI switch needs the guard file`] }; }
  const cur = raw.ai_modeller && typeof raw.ai_modeller === "object" ? raw.ai_modeller as Record<string, unknown> : { on: false, stop: false, levels: {}, projects: {} };
  const copies = (cur.copies && typeof cur.copies === "object" ? cur.copies : {}) as Record<string, unknown>;
  copies[plan.path] = { general: true };
  cur.copies = copies;
  cur.changed = { at: new Date().toISOString(), what: `General AI switch On for verification copy ${plan.path} only` };
  raw.ai_modeller = cur;
  fs.writeFileSync(guardFile, JSON.stringify(raw, null, 2));
  return {
    enabled: true, path: plan.path, project_switch: "unchanged", copies_only: true,
    line: "AI is on for this copy only. The project switch is unchanged, so a live model that shares its project code stays off. Stop AI still wins. modify_model dry_run rolls back; other writes on the copy stay refused.",
  };
}

export async function runFmcAi(args: FmcAiArgs) {
  const { config } = loadConfig();
  try {
    if (args.action === "stop") {
      fs.mkdirSync(formcraftDir(), { recursive: true });
      fs.writeFileSync(win.join(formcraftDir(), "ai_stop"), new Date().toISOString());
      return reply({ stopped: true, next: "Every AI change is refused until a person resumes it in the pane (Admin › AI involvement)" });
    }
    if (args.action === "queue") {
      // Ogala report: 160,000 characters; now filtered and slim (params only for one id)
      const all = readQueue().filter((q) => (!args.id || q.id === args.id) && (!args.status || q.status === args.status || q.result === args.status));
      const items = withEstimates(all.slice(0, args.limit ?? 20)).map((q: any) => {
        if (args.id) return q;
        const { params, ...rest } = q;
        return { ...rest, detail: typeof rest.detail === "string" && rest.detail.length > 400 ? rest.detail.slice(0, 400) + "…" : rest.detail };
      });
      return reply({ total: all.length, shown: items.length, queue: items });
    }
    if (args.action === "usage") return reply(summariseUsage(readUsage(), args.since));
    if (args.action === "wait") return reply(await waitFor(String(args.id ?? ""), args.timeout_s ?? 50));
    if (args.action === "inbox") return readInbox();
    if (args.action === "failures") return reply(failures(readUsage(), args.since));
    if (args.action === "enable_copy") return reply(await enableCopy(args, config));
    if (args.action === "policy") return reply({ tool: "fmc_ai", action: "policy", ...effectivePolicy(config) });
    const doc = await activeDocument((ms) => withRevitConnection((c) => c.sendRaw("fmc_document_info", {}, ms)));
    return reply({ ...policySummary(config, doc.active), document_source: doc.source });
  } catch (error) {
    return reply({ error: error instanceof Error ? error.message : String(error) }, true);
  }
}

/**
 * The open document for status (owner 26 Oct: status took 30 s, and after a restart said "no document" and Off). A short
 * ask, a few tries while Revit is still opening the model, then the last document seen (kept on every good answer).
 */
export async function activeDocument(ask: (timeoutMs: number) => Promise<any>, tries = 4, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
  file = win.join(formcraftDir(), "last_document.json")): Promise<{ active: any; source: string }> {
  for (let i = 0; i < tries; i++) {
    try {
      const active = (await ask(6000))?.active ?? null;
      if (active?.title) {
        try { fs.writeFileSync(file, JSON.stringify({ active, at: new Date().toISOString() })); } catch { /* status still answers */ }
        return { active, source: "revit" };
      }
    } catch { /* Revit busy or starting */ }
    if (i + 1 < tries) await sleep(2000);
  }
  try {
    const last = JSON.parse(fs.readFileSync(file, "utf8"));
    if (last?.active?.title) return { active: last.active, source: `last seen ${last.at}: Revit didn't answer now (busy or still opening the model)` };
  } catch { /* none kept */ }
  return { active: null, source: "none: no model is open in Revit, or Revit didn't answer" };
}

/**
 * Holds until a queued batch is decided (owner 26 Oct: the AI stayed idle after approvals). Approve runs the batch from
 * the pane, so "done" means the change is in the model and the AI should continue with its plan.
 */
export async function waitFor(id: string, timeoutS: number, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now()) {
  if (!id) return { error: "Give the batch id (from the queue message)" };
  const until = now() + Math.max(1, Math.min(55, timeoutS)) * 1000;
  const started = now();
  for (;;) {
    const item = readItem(id);
    if (!item) return { error: `No batch ${id} in the queue` };
    const waited_s = Math.round((now() - started) / 1000);
    if (item.status === "rejected") return { id, status: "rejected", waited_s, next: "The person rejected it: ask what to change, or move on to the next batch of your plan." };
    if (item.result === "done") return { id, status: "done", detail: item.detail, waited_s, next: "Done in the model: go straight on with the next batch of your plan." };
    if (item.result === "failed") return { id, status: "failed", detail: item.detail, waited_s, next: "Approved, but it didn't run: fix the cause and queue it again, or tell the person why." };
    if (item.result === "running") return { id, status: "running", detail: item.detail, waited_s, next: "Revit is still placing it: check fmc_job status with the job id in detail, then go on." };
    if (item.command === "send_code_to_revit" && item.status === "approved")
      return { id, status: "approved", waited_s, next: "Approved once: send the same send_code_to_revit call again now (same code, reason, document and batch_lease). It runs once." };
    if (item.command === "send_code_to_revit" && item.status === "used" && !item.result)
      return { id, status: "used", waited_s, next: "This approval has been used. Queue a new call if more code is needed." };
    if (now() >= until) return { id, status: item.status === "approved" ? "running" : "waiting", waited_s, next: "Still waiting: call wait again (no tokens are spent while it holds)." };
    await sleep(1000);
  }
}

/** Owner 26 Oct: each waiting batch gets an estimate from past runs of the same command (median time per element). */
export function withEstimates<T extends { command: string; elements: number }>(items: T[]): Array<T & { estimate_s?: number }> {
  const lines = readUsage().filter((l) => l.ok);
  return items.map((it) => {
    const past = lines.filter((l) => l.tool === it.command || l.action === it.command).map((l) => l.ms);
    if (!past.length) return it;
    const s = [...past].sort((a, b) => a - b)[Math.floor(past.length / 2)];
    return { ...it, estimate_s: Math.max(1, Math.round((s / 1000) * Math.max(1, it.elements / 10))) };
  });
}

export function registerFmcAiTool(server: McpServer) {
  server.tool("fmc_ai", FMC_AI_DESCRIPTION, FMC_AI_SHAPE, (args) => runFmcAi(args));
}

/**
 * The pane's own commands (CLI only, never MCP tools): a person approves or rejects a batch, resumes after Stop AI,
 * and the BIM Manager sets the switch, involvement and levels. `by` is the Windows user the pane runs as.
 */
export async function paneAi(command: string, input: Record<string, unknown>, by: string) {
  const id = String(input.id ?? "");
  switch (command) {
    case "ai_approve": {
      // Owner 26 Oct: Approve runs the batch now, through the same gate (approval, limits, Stop AI); no AI needed.
      const item = readItem(id);
      if (!setStatus(id, "approved", by) || !item) return { error: `No batch ${id} in the queue` };
      // send_code_to_revit (permission first, owner 28 Nov): approving does not run the code from the pane. The AI sends
      // the same call again under its own batch lease, and it runs once (fmc/codegate.ts).
      if (item.command === "send_code_to_revit")
        return { approved: true, ran: false, result: "approved", message: `Approved once: ${item.summary} in ${item.model}. The AI sends it again with its batch lease; it runs once.` };
      try {
        // Central / ISO-folder approvals: the pane runs the tool as a person. Save-as-central is never sent by the AI,
        // and sendCommand would go to Revit instead of the MCP tool.
        const paneEnv = { ...process.env, FMC_CALLER: "pane" };
        const asText = (answer: { content?: Array<{ text?: string }>; isError?: boolean }) =>
          answer?.content?.[0]?.text ?? JSON.stringify(answer ?? {});
        if (item.command === CENTRAL_APPROVAL || item.command === "fmc_central_queue_remove") {
          const answer = await runCentralFromPane(item.params, { viaMcp: false, env: paneEnv });
          const text = asText(answer);
          const failed = !!answer.isError;
          setResult(id, failed ? "failed" : "done", text);
          return { approved: true, ran: !failed, result: failed ? "failed" : "done",
            message: failed ? `Approved, but it didn't run: ${text}` : `Approved and done from the pane: ${item.summary}.` };
        }
        if (item.command === ISO_FOLDERS_APPROVAL) {
          const raw = (item.params && typeof item.params === "object" ? item.params as Record<string, unknown> : {});
          const args = { ...((raw.args && typeof raw.args === "object" ? raw.args : raw) as any), dry_run: false };
          const answer = await runFmcIsoFolders(args, { viaMcp: false, env: paneEnv });
          const text = asText(answer);
          const failed = !!answer.isError;
          setResult(id, failed ? "failed" : "done", text);
          return { approved: true, ran: !failed, result: failed ? "failed" : "done",
            message: failed ? `Approved, but it didn't run: ${text}` : `Approved and done from the pane: ${item.summary}.` };
        }
        // The long-job route (owner 26 Oct): a batch Revit is still placing is waited for on its heartbeats, not 10 s.
        // Owner 26 Oct: with two Revits open the batch runs in the Revit that has its model (the pane names none)
        const answer = await revitTarget.run(item.model || undefined, () =>
          withRevitConnection((c) => c.sendCommand(item.command, item.params ?? {}, jobMaxMs(), { ceilingMs: jobMaxMs() })));
        // The AI asked for the new element ids from wait (owner 26 Oct): Revit's answer, kept short.
        setResult(id, "done", `${item.summary} · ${item.model} · ${JSON.stringify(answer ?? {}).slice(0, 4000)}`);
        return { approved: true, ran: true, result: "done", message: `Approved and done: ${item.summary} (${item.elements} elements) in ${item.model}.` };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Still running in Revit is not a failure: the answer lands in the late-results file (fmc_job result).
        if ((e as any)?.code === "FMC-JOB-RUNNING") {
          setResult(id, "running", msg);
          return { approved: true, ran: true, result: "running", message: `Approved; Revit is still placing it: ${item.summary}. Check fmc_job status for the result.` };
        }
        setResult(id, "failed", msg);
        return { approved: true, ran: false, result: "failed", message: `Approved, but it didn't run: ${msg}` };
      }
    }
    case "ai_reject": return setStatus(id, "rejected", by) ?? { error: `No batch ${id} in the queue` };
    case "ai_send": {
      // Owner 26 Oct: the person shows the AI a problem: the active view with their selection in red, the ids and a note
      // the Revit the person pressed Send in (the pane passes its process id)
      const facts = await revitTarget.run(input.revit ? String(input.revit) : undefined, () =>
        withRevitConnection((c) => c.sendCommand("fmc_view_image", { selection: true, mode: "view", size: 1400, image_dir: imageDir(loadConfig().config) })));
      const item = { id: Date.now().toString(36), at: new Date().toISOString(), by, note: String(input.note ?? ""), view: facts?.view ?? "", ids: facts?.ids ?? [], read: false };
      fs.mkdirSync(inboxDir(), { recursive: true });
      if (facts?.file && fs.existsSync(facts.file)) fs.copyFileSync(facts.file, win.join(inboxDir(), item.id + ".png"));
      fs.writeFileSync(win.join(inboxDir(), item.id + ".json"), JSON.stringify(item, null, 2));
      return { sent: item.id, ids: item.ids.length, message: `Sent to AI: ${item.view}${item.ids.length ? `, ${item.ids.length} selected elements` : ""}. In the Claude chat, ask it to check its inbox (fmc_ai inbox).` };
    }
    case "ai_resume": {
      try { fs.unlinkSync(win.join(formcraftDir(), "ai_stop")); } catch { /* wasn't stopped */ }
      return { resumed: true, by };
    }
    case "ai_general": {
      // The General AI switch (owner 26 Oct): any user, per project. Creates the ai_modeller section with safe defaults
      // (everything off) the first time it is used. Stop AI still overrides it; admins keep Advanced (ai_config).
      if (typeof input.on !== "boolean") return { error: "Give on: true or false" };
      const project = typeof input.project === "string" && input.project ? input.project
        : typeof input.document === "string" ? projectCode(input.document) : "";
      if (!project) return { error: USER_LINE.notCompliant };
      const file = configPath();
      let raw: any = {};
      try { raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { return { error: `Can't read ${file}: the AI switch needs the guard file` }; }
      const created = !(raw.ai_modeller && typeof raw.ai_modeller === "object");
      const cur = created ? { on: false, stop: false, levels: {}, projects: {} } : raw.ai_modeller;
      cur.projects ??= {};
      cur.projects[project] = { ...(cur.projects[project] ?? {}), general: input.on };
      cur.changed = { by, at: new Date().toISOString(), what: `General AI switch ${input.on ? "On" : "Off"} for ${project}` };
      raw.ai_modeller = cur;
      fs.writeFileSync(file, JSON.stringify(raw, null, 2));
      const stopped = fs.existsSync(win.join(formcraftDir(), "ai_stop")) || cur.stop === true;
      return { saved: true, created_section: created, project, state: stopped ? "Stopped" : input.on ? "On" : "Off",
        line: stopped ? USER_LINE.stopped : input.on ? "AI is on for this project: every change waits for your approval." : USER_LINE.off };
    }
    case "ai_config": {
      // The BIM Manager's settings into fmc_guard.json's ai_modeller section; everything else in the file is kept.
      const file = configPath();
      let raw: any = {};
      try { raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")); } catch { return { error: `Can't read ${file}: AI settings need the guard file` }; }
      const cur = raw.ai_modeller && typeof raw.ai_modeller === "object" ? raw.ai_modeller : { on: false, levels: {}, projects: {} };
      if (typeof input.on === "boolean") cur.on = input.on;
      if (typeof input.involvement === "number") cur.involvement = Math.max(0, Math.min(100, Math.round(input.involvement)));
      if (input.levels && typeof input.levels === "object")
        for (const [g, l] of Object.entries(input.levels as Record<string, unknown>)) if (LEVELS.includes(l as Level)) (cur.levels ??= {})[g] = l;
      if (typeof input.stop === "boolean") cur.stop = input.stop;
      if (input.access === "full" || input.access === "general") cur.access = input.access;
      if (typeof input.allow_code === "boolean") cur.allow_code = input.allow_code;
      if (typeof input.auto_approve === "boolean") cur.auto_approve = input.auto_approve;
      // Testing mode (owner 11 Nov 2026): the pane's Testing mode button. It switches auto-approve, auto-save and the
      // batch line's sync on together; strict turns all three off. Only a person in the pane reaches this command.
      if (input.mode !== undefined && input.mode !== "testing" && input.mode !== "strict") return { error: "mode is testing or strict" };
      const modeChanged = (input.mode === "testing" || input.mode === "strict") && cur.mode !== input.mode;
      if (input.mode === "testing" || input.mode === "strict") cur.mode = input.mode;
      cur.changed = { by, at: new Date().toISOString(), ...(modeChanged ? { what: `Testing mode ${cur.mode === "testing" ? "On" : "Off"}` } : {}) };
      raw.ai_modeller = cur;
      fs.writeFileSync(file, JSON.stringify(raw, null, 2));
      return { saved: true, ai_modeller: cur };
    }
  }
  return { error: `Unknown command ${command}` };
}
