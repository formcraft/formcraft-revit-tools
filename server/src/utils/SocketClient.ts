import * as net from "net";
import fs from "fs";
import path from "path";
import { appendJobEvent, jobFiles, jobResult, lastHeartbeatMs } from "../fmc/jobs.js";
import { WRITE_COMMANDS, callActivity, liveLockVerdict, loadConfig } from "../fmc/policy.js";
import { protectedRoots, writeGuard } from "../fmc/opencopy.js";
import { appendConflict, namedElementIds, splitCheckout, withoutIds, type CurrencyRow, type SkippedElement } from "../fmc/coordination.js";
import { batchLease, documentTarget, revitTarget } from "../fmc/target.js";
import { portRefusal, readInstances } from "../fmc/connect.js";
import { backoffMs, shouldRetryReset } from "../fmc/reconnect.js";
import { currentClient, documentDecision } from "../fmc/fairqueue.js";
import { admitBatchWrite, documentsMatch, leaseHeldDocuments } from "../fmc/batchline.js";
import { attachResolvedDocument, leaseCoversAny, preferUnstrippedDocument, resolveOpenDocument, type OpenDocRef } from "../fmc/docresolve.js";
import { captureCreated } from "../fmc/createdlog.js";
import { aiGate } from "../fmc/aigate.js";
import { retryWhileBusy } from "../fmc/busy.js";
import { DialogBlockingError, blockingForJob } from "../fmc/dialogrules.js";
import { wireNewLocal } from "../fmc/newlocal.js";
import { wireGrids } from "../fmc/grids.js";
import { jobBusyReason, leaseBusyReason } from "../fmc/busyreason.js";
import { admitWrite, memoryGate } from "../fmc/memory.js";
import { screenScript, scriptLimit } from "../fmc/scriptguard.js";
import { CACHED_READS, compactReply, fullReply, invalidateIfWrite, putCachedRead, takeCachedRead, wantsFull } from "../fmc/readcache.js";
import { stampAppliedDocument } from "../fmc/applieddoc.js";

export class RevitClientConnection {
  host: string;
  port: number;
  socket: net.Socket;
  isConnected: boolean = false;
  responseCallbacks: Map<string, (response: string) => void> = new Map();
  buffer: string = "";
  /** After a reset, a read asks for the port again so a restarted Revit is found from its instance file. */
  refreshPort: (() => Promise<number>) | null = null;

  constructor(host: string, port: number) {
    this.host = host;
    this.port = port;
    this.socket = new net.Socket();
    // owner 27 Oct: decode as text on the socket, so a character split across two chunks (é, –, ×) is not broken
    this.socket.setEncoding("utf8");
    this.setupSocketListeners();
  }

  private setupSocketListeners(): void {
    this.socket.on("connect", () => {
      this.isConnected = true;
    });

    this.socket.on("data", (data) => {
      // 将接收到的数据添加到缓冲区
      const dataString = typeof data === "string" ? data : data.toString();
      this.buffer += dataString;

      // 尝试解析完整的JSON响应
      this.processBuffer();
    });

    this.socket.on("close", () => {
      this.isConnected = false;
      // A probe that connects and then drops, with no JSON, ends the call here. Pending reads can be retried.
      this.failPending(this.resetMessage());
    });

    this.socket.on("error", (error: NodeJS.ErrnoException) => {
      this.isConnected = false;
      // ECONNRESET while a job is heartbeating is Revit not idle, not a half-closed listener.
      const reset = error?.code === "ECONNRESET";
      const message = reset ? this.resetMessage() : (error?.message || "The connection to Revit failed.");
      if (reset) console.error(message);
      else console.error("RevitClientConnection error:", error?.message || error);
      if (reset) this.failPending(message);
    });
  }

  /** ECONNRESET on this port. A heartbeating job is named; otherwise the listener really refused. */
  private resetMessage(): string {
    const owner = readInstances().find((instance) => instance.port === this.port);
    return portRefusal(this.port, "reset", owner).message;
  }

  private failPending(message: string): void {
    for (const [id, callback] of this.responseCallbacks) {
      this.responseCallbacks.delete(id);
      callback(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }));
    }
  }

  /** Drop the dead socket and open another. A restarted Revit may be on the port its instance file names now. */
  private async reopen(): Promise<void> {
    try { this.socket.removeAllListeners(); this.socket.destroy(); } catch { /* already closed */ }
    if (this.refreshPort) {
      try { this.port = await this.refreshPort(); } catch { /* the instance file did not move; retry the same port */ }
    }
    this.socket = new net.Socket();
    this.socket.setEncoding("utf8");
    this.isConnected = false;
    this.buffer = "";
    this.responseCallbacks.clear();
    this.setupSocketListeners();
  }

  private processBuffer(): void {
    // owner 27 Oct, speed: a whole answer is one JSON object, so it ends with "}"; parsing the growing buffer after every
    // chunk made a big answer (a material report, a model check) cost the square of its size
    if (!/\}\s*$/.test(this.buffer.slice(-16))) return;
    try {
      // 尝试解析JSON
      const response = JSON.parse(this.buffer);
      // 如果成功解析，处理响应并清空缓冲区
      this.handleResponse(this.buffer);
      this.buffer = "";
    } catch (e) {
      // 如果解析失败，可能是因为数据不完整，继续等待更多数据
    }
  }

  public connect(): boolean {
    if (this.isConnected) {
      return true;
    }

    try {
      this.socket.connect(this.port, this.host);
      return true;
    } catch (error) {
      console.error("Failed to connect:", error);
      return false;
    }
  }

  public disconnect(): void {
    this.socket.end();
    this.isConnected = false;
  }

  private generateRequestId(): string {
    return Date.now().toString() + Math.random().toString().substring(2, 8);
  }

  private handleResponse(responseData: string): void {
    try {
      const response = JSON.parse(responseData);
      // 从响应中获取ID
      const requestId = response.id || "default";

      const callback = this.responseCallbacks.get(requestId);
      if (callback) {
        callback(responseData);
        this.responseCallbacks.delete(requestId);
      }
    } catch (error) {
      console.error("Error parsing response:", error);
    }
  }

  /**
   * Sends a command to Revit. Model-changing commands first pass the Formcraft live-model lock
   * (server/src/fmc/policy.ts): they are refused when the active document is a live project model.
   * The lock fails closed: if the active document cannot be read, the command is not sent.
   */
  private openDocRefs(): OpenDocRef[] {
    const open = readInstances().find((instance) => instance.port === this.port);
    return (open?.documents ?? []).map((doc) => ({
      title: doc.title ?? "",
      path: doc.path ?? "",
      family: doc.family === true,
    }));
  }

  /** Exact title or path. A given document that is not open is refused here, before Revit can fall back to the active one. */
  private decideDocument(command: string, params: any) {
    const explicit = params && typeof params.document === "string" ? params.document : undefined;
    const named = preferUnstrippedDocument(documentTarget.getStore(), explicit);
    const str = (key: string) => (params && typeof params[key] === "string" ? params[key] as string : undefined);
    return documentDecision(command, this.openDocRefs(), named, { kind: str("kind"), template: str("template"), file: str("file") });
  }

  public async sendCommand(command: string, params: any = {}, timeoutMs: number = 120000, long?: LongJobOptions): Promise<any> {
    if (command === "send_code_to_revit" || command === "fmc_new_local" || command === "fmc_grids_from_link" || command === "fmc_connect_fixture") {
      const code = params && typeof params.code === "string" ? params.code : "";
      const problem = screenScript(code, scriptLimit(), { allowFullScan: params?.allow_full_scan === true });
      if (problem) throw new Error(problem.message);
    }
    if (!WRITE_COMMANDS.has(command)) return this.sendRaw(command, params, timeoutMs, long);
    const decision = this.decideDocument(command, params);
    if (!decision.ok) throw new Error(decision.message);
    const aimed = decision.document
      ? (decision.document.path || decision.document.title)
      : (params && typeof params.document === "string" && params.document.trim()
        ? params.document.trim()
        : documentTarget.getStore());
    const lease = batchLease.getStore();
    if (lease && decision.document) {
      const held = leaseHeldDocuments(lease);
      if (held.length && !leaseCoversAny(held, decision.document, documentsMatch)) {
        const names = held.join(", ");
        throw new Error(`[FMC-BATCH-LOCKED] Lease ${lease} is for ${names}, not ${decision.document.title || decision.document.path}. Refusing to write a different document. busy_reason: ${leaseBusyReason("the lease holder", names)}.`);
      }
    }
    // fmc_new_local keeps the batch lease on the caller's document title. The Revit `document` on that call is an open
    // file (or, for the lock read, the local's full path), which is not the lease key once the local is closed.
    const leaseKey = params && typeof params._lease_document === "string" && params._lease_document.trim()
      ? params._lease_document.trim()
      : aimed;
    // The lease check is the same write list as a reset retry: reads never take a lease.
    const admission = admitBatchWrite(command, leaseKey, batchLease.getStore(), currentClient());
    try {
      await admitWrite(memoryGate, command, params, Math.min(120_000, Math.max(0, timeoutMs)));
      const screened = await this.screenOwnership(command, params, aimed);
      if (screened.stopped) return { ok: false, applied: false, skipped: screened.skipped };
      const result = await this.sendLocked(command, screened.params, timeoutMs, long);
      try { captureCreated(screened.params, result, process.env, lease ?? ""); } catch { /* the created-id log never blocks the write */ }
      if (screened.skipped.length && result && typeof result === "object") {
        const prior = Array.isArray((result as { skipped?: unknown }).skipped) ? (result as { skipped: unknown[] }).skipped : [];
        return { ...(result as Record<string, unknown>), skipped: [...prior, ...screened.skipped] };
      }
      return result;
    } finally {
      admission.finish();
    }
  }

  /** Drop elements another user owns, or that are not current. An older add-in has no currency command: the write still goes. */
  private async screenOwnership(command: string, params: any, aimed: string | undefined): Promise<{ params: any; skipped: SkippedElement[]; stopped: boolean }> {
    if (command === "fmc_revit_file" || command === "fmc_undo" || command === "fmc_new_local" || command === "fmc_elem_currency" || command === "fmc_hw_free" || command === "fmc_hw_host") {
      return { params, skipped: [], stopped: false };
    }
    const ids = [...new Set(namedElementIds(params))];
    const document = params && typeof params.document === "string" && params.document.trim() ? params.document.trim() : aimed;
    if (!ids.length || !document) return { params, skipped: [], stopped: false };
    let rows: CurrencyRow[] = [];
    try {
      const report = await this.sendRaw("fmc_elem_currency", { document, ids }, 20000) as { elements?: CurrencyRow[] };
      rows = report?.elements ?? [];
    } catch {
      return { params, skipped: [], stopped: false };
    }
    const split = splitCheckout(ids, rows);
    for (const row of split.skipped) {
      appendConflict({
        at: new Date().toISOString(), document, code: row.code,
        kind: row.code === "FMC-ELEM-NOT-CURRENT" ? "not_current" : "owned_by_other",
        detail: `${row.id} ${row.owner}`.trim(),
      });
    }
    if (split.kept.length === 0) return { params, skipped: split.skipped, stopped: true };
    return { params: withoutIds(params, split.skipped), skipped: split.skipped, stopped: false };
  }

  /** Live-model lock, then the socket. The batch lease was already checked. */
  private async sendLocked(command: string, params: any = {}, timeoutMs: number = 120000, long?: LongJobOptions): Promise<any> {
    // Owner 26 Oct: two chats share this server; with two Revits open a change must name its Revit, so neither
    // chat can edit the other's model
    const open = readInstances();
    if (open.length > 1 && !revitTarget.getStore())
      throw new Error(`${open.length} Revits are open: name the Revit this change is for with revit (its model's name, e.g. ` +
        `${JSON.stringify(open.flatMap((i: any) => i.documents ?? []).map((d: any) => d?.title ?? d).filter(Boolean)[0] ?? "the model")}) on every call.`);
    const aimed = params && typeof params.document === "string" && params.document.trim()
      ? params.document.trim()
      : documentTarget.getStore();
    // fmc_new_local names a file that exists at this moment. CreateNewLocal uses the open host: the local was just moved aside.
    const lockKey = params && typeof params._lock_document === "string" && params._lock_document.trim()
      ? params._lock_document.trim()
      : aimed;
    const { config } = loadConfig();
    let active: { title?: string; path?: string } | undefined;
    const run = async () => {
      // The gate saw fmc_new_local (the local being replaced). The add-in has no such command: the fixed script
      // goes through send_code_to_revit, bound to the other open document so the transaction group is not on the local.
      if (command === "fmc_new_local") {
        const wire = wireNewLocal(params ?? {});
        return stampAppliedDocument(await this.sendRaw(wire.command, wire.params, timeoutMs, long), active, params);
      }
      if (command === "fmc_grids_from_link") {
        const wire = wireGrids(params ?? {});
        return stampAppliedDocument(await this.sendRaw(wire.command, wire.params, timeoutMs, long), active, params);
      }
      // fmc_hw_host is gate-only: the lease, lock and AI gate passed; fmc_hw then writes the PC setting itself.
      if (command === "fmc_hw_host") {
        return { gated: true, document: params?.document ?? null, sent_to_revit: false };
      }
      // B4: the gate saw fmc_connect_fixture; the add-in command is send_code_to_revit with the fixed script.
      if (command === "fmc_connect_fixture") {
        return stampAppliedDocument(await this.sendRaw("send_code_to_revit", params ?? {}, timeoutMs, long), active, params);
      }
      // The gate saw fmc_hw_free; the add-in command is fmc_hw with action free.
      if (command === "fmc_hw_free") {
        return stampAppliedDocument(await this.sendRaw("fmc_hw", { ...(params ?? {}), action: "free" }, timeoutMs, long), active, params);
      }
      return stampAppliedDocument(await this.sendRaw(command, params, timeoutMs, long), active, params);
    };
    if (config.live_model_lock) {
      let info: any;
      // The lock checks the document the change names, not whichever model is on screen.
      try {
        info = await this.sendRaw("fmc_document_info", lockKey ? { document: lockKey } : {});
      } catch (error) {
        throw new Error(
          "FMC live-model lock: could not read the document" + (lockKey ? ` (${lockKey})` : "") + ", so the command was not sent. " +
            "Is the Formcraft command set (fmc_document_info) installed? " +
            (error instanceof Error ? error.message : String(error))
        );
      }
      active = info?.active;
      const guard = writeGuard(info?.active, command, params, config);
      if (!guard.ok) throw new Error(guard.reasons.join(" "));
      const verdict = liveLockVerdict(info?.active, config);
      if (!verdict.ok) {
        // The lock's one new case: the AI-assisted modeller, Off unless the kit rulebook and the BIM Manager allow it.
        const gate = await aiGate(command, params, info?.active, config, (c, p) => this.sendRaw(c, p, 60000));
        // A person sees one plain line (USER_LINE), never the lock's wording; fmc_ai status has the detail.
        if (!gate.ok || !gate.run) throw new Error(gate.user ?? [...verdict.reasons, gate.reason].filter(Boolean).join(" "));
        return gate.run(run);
      }
    } else {
      try {
        const info = await this.sendRaw("fmc_document_info", lockKey ? { document: lockKey } : {});
        active = info?.active;
      } catch { /* the write still runs; the reply names the file only when the document could be read */ }
    }
    return run();
  }

  /**
   * F-064 long-job route for one call: no fixed cap while Revit works on it. The call waits as long as Revit's heartbeats
   * for its job (FMC_Jobs_Revit.jsonl, one a minute) are fresh, up to `ceilingMs` overall; it fails with a clear message
   * when the heartbeats stop (Revit closed or crashed) or the ceiling passes. If the socket answer is lost but Revit wrote
   * the job's result to the late-results file itself, that result is the answer. With the MCP answer limit on, the call
   * still answers "still running" with its job id (JobStillRunning) like any other.
   * Note: Revit's heartbeat comes from a timer, so it says "the job is waiting or running", not that Revit's API thread
   * is free; a Revit held by another command keeps heartbeating, and the ceiling ends that wait.
   */
  public sendLong(command: string, params: any = {}, opts: LongJobOptions): Promise<any> {
    return this.sendRaw(command, params, opts.ceilingMs, opts);
  }

  public async sendRaw(command: string, params: any = {}, timeoutMs: number = 120000, long?: LongJobOptions): Promise<any> {
    const explicit = params && typeof params.document === "string" ? params.document : undefined;
    const named = preferUnstrippedDocument(documentTarget.getStore(), explicit);
    const open = readInstances().find((instance) => instance.port === this.port);
    const decision = this.decideDocument(command, params);
    if (!decision.ok) throw new Error(decision.message);
    if (decision.pin && decision.document && params && typeof params === "object" && !Array.isArray(params)) {
      const pin = decision.document.path || decision.document.title;
      if (pin) params = { ...params, document: pin };
    }
    // F-072: an earlier command that outlived its wait still holds Revit, and the add-in says so at once
    // ([FMC-BRIDGE-BUSY]): wait and send again while that job's heartbeats are fresh, up to this call's own limit (the
    // answer limit, when the MCP server's is on), instead of failing
    const soft = softTimeoutMs();
    const doc = decision.document?.path || decision.document?.title || named || "active";
    if (CACHED_READS[command]) {
      const hit = takeCachedRead(command, params, doc);
      if (hit !== undefined) return attachResolvedDocument(wantsFull(params) ? fullReply(command, hit) : compactReply(hit), decision.document);
    }
    const pid = open?.pid;
    const run = () => retryWhileBusy(() => this.sendOnce(command, params, timeoutMs, long),
      {
        command, ceilingMs: soft > 0 ? Math.min(soft, timeoutMs) : timeoutMs, heartbeatMs: (job) => lastHeartbeatMs(job),
        blocking: (job) => {
          const hit = blockingForJob(job, process.env, pid);
          return hit ? new DialogBlockingError(hit.dialog_id, hit.message, job) : null;
        },
      });
    const finish = (value: unknown) => {
      if (CACHED_READS[command]) putCachedRead(command, params, doc, value);
      invalidateIfWrite(command, named);
      const body = CACHED_READS[command] && !wantsFull(params) ? compactReply(value) : fullReply(command, value);
      return attachResolvedDocument(body, decision.document);
    };
    try {
      return finish(await run());
    } catch (error) {
      // One more try for a read. A write is not repeated: it may already have changed the model.
      if (!shouldRetryReset(command, error, 0)) throw error;
      await new Promise((resolve) => setTimeout(resolve, backoffMs(0)));
      await this.reopen();
      return finish(await run());
    }
  }

  private instancePid(): number | undefined {
    return readInstances().find((instance) => instance.port === this.port)?.pid;
  }

  private sendOnce(command: string, params: any = {}, timeoutMs: number = 120000, long?: LongJobOptions): Promise<any> {
    // The call's document target goes with every command (the live-model lock's document check included), unless the
    // command names its own document.
    const document = documentTarget.getStore();
    if (params && typeof params === "object" && !Array.isArray(params)) {
      if ("_lease_document" in params || "_lock_document" in params) {
        const rest = { ...params };
        delete rest._lease_document;
        delete rest._lock_document;
        params = rest;
      }
      const extra: Record<string, unknown> = {};
      if (document && !("document" in params)) extra.document = document;
      if (!("_protected_roots" in params)) {
        try {
          const roots = protectedRoots(loadConfig().config);
          if (roots.length) extra._protected_roots = roots;
        } catch { /* a missing guard still refuses writes */ }
      }
      if (Object.keys(extra).length) params = { ...params, ...extra };
    }
    // The AI activity strip: what this call does, for the ribbon's colour while it runs (policy.ts callActivity).
    if (params && typeof params === "object" && !Array.isArray(params)) params = { ...params, _fmcActivity: callActivity(command, params) };
    return new Promise((resolve, reject) => {
      try {
        if (!this.isConnected) {
          this.connect();
        }

        // 生成请求ID
        const requestId = this.generateRequestId();

        // 创建符合JSON-RPC标准的请求对象
        const commandObj = {
          jsonrpc: "2.0",
          method: command,
          params: params,
          id: requestId,
        };

        // 存储回调函数
        this.responseCallbacks.set(requestId, (responseData) => {
          try {
            const response = JSON.parse(responseData);
            if (response.error) {
              reject(
                new Error(response.error.message || "Unknown error from Revit")
              );
            } else {
              resolve(response.result);
            }
          } catch (error) {
            if (error instanceof Error) {
              reject(new Error(`Failed to parse response: ${error.message}`));
            } else {
              reject(new Error(`Failed to parse response: ${String(error)}`));
            }
          }
        });

        // 发送命令
        const commandString = JSON.stringify(commandObj);
        this.socket.write(commandString);

        // F-022/F-030: answer before the client's own 60 s cutoff. Every call is a job (its id is the request id); one
        // that passes the answer limit replies "still running" with its job id, keeps waiting in the background, and its
        // final answer goes to the late-results file with the job id, for fmc_job status / result.
        const soft = softTimeoutMs();
        const started = new Date().toISOString();
        let settled = false;
        let stillRunning = false;
        const finish = this.responseCallbacks.get(requestId)!;
        this.responseCallbacks.set(requestId, (data) => {
          if (settled) { logLateResult(command, requestId, data); this.responseCallbacks.delete(requestId); return; }
          settled = true;
          finish(data);
        });
        if (soft > 0 && soft < timeoutMs) {
          setTimeout(() => {
            if (settled || !this.responseCallbacks.has(requestId)) return;
            const blocked = blockingForJob(requestId, process.env, this.instancePid());
            settled = true;
            stillRunning = true;
            // sendOnce's requested document: params.document (filled from the target store above) or the store itself.
            const requested = (params && typeof params.document === "string" && params.document.trim())
              || (typeof document === "string" && document.trim())
              || "";
            const jobDoc = requested && requested !== "active" ? requested : "";
            appendJobEvent({ job: requestId, event: "running", command, port: this.port, started, ...(jobDoc ? { document: jobDoc } : {}) });
            if (blocked) reject(new DialogBlockingError(blocked.dialog_id, blocked.message, requestId));
            else reject(new JobStillRunning(requestId, command, Math.round(soft / 1000)));
          }, soft);
        }

        // 设置超时: no answer at all. A job that already answered "still running" waits up to FMC_JOB_MAX_MS for its result.
        const hard = (after: number, extended: boolean) => {
          const t = setTimeout(() => {
            if (!this.responseCallbacks.has(requestId)) return;
            const max = jobMaxMs();
            if (stillRunning && !extended && max > timeoutMs) { hard(max - timeoutMs, true); return; }
            // F-064: no fixed cap: while Revit's heartbeats for this job are fresh, keep waiting (Revit keeps the answer anyway)
            if (stillRunning && Date.now() - lastHeartbeatMs(requestId) < HEARTBEAT_FRESH_MS) { hard(HEARTBEAT_FRESH_MS, true); return; }
            this.responseCallbacks.delete(requestId);
            if (!settled) { settled = true; reject(new Error(`[FMC-BRIDGE-TIMEOUT] Revit didn't answer ${command} in ${Math.round(timeoutMs / 1000)} s (job ${requestId}).`)); }
            else appendJobEvent({ job: requestId, event: "gave_up", command, after_s: Math.round((Date.now() - Date.parse(started)) / 1000) });
          }, after);
          if (extended) t.unref?.();
        };
        if (long) {
          // F-064: the long-job route: Revit's heartbeats decide, not a fixed time
          const stale = long.staleMs ?? HEARTBEAT_FRESH_MS;
          const poll = Math.max(1, long.pollMs ?? 15000);
          const t0 = Date.now();
          const fail = (message: string) => {
            if (settled || !this.responseCallbacks.has(requestId)) return;
            settled = true;
            this.responseCallbacks.delete(requestId);
            appendJobEvent({ job: requestId, event: "gave_up", command, after_s: Math.round((Date.now() - t0) / 1000) });
            reject(new Error(message));
          };
          const check = () => {
            // answered, or answered "still running" (the MCP limit): Revit keeps the late answer as for any job
            if (settled || !this.responseCallbacks.has(requestId)) return;
            // Revit keeps a long job's answer itself: if the socket lost it, take it from there
            const kept = jobResult(requestId);
            if (kept.found && kept.result && typeof kept.result === "object") {
              this.responseCallbacks.get(requestId)?.(JSON.stringify({ ...(kept.result as object), id: requestId }));
              return;
            }
            const now = Date.now();
            const hb = lastHeartbeatMs(requestId);
            const blocked = blockingForJob(requestId, process.env, this.instancePid());
            if (blocked) return fail(new DialogBlockingError(blocked.dialog_id, blocked.message, requestId).message);
            if (now - t0 >= long.ceilingMs)
              return fail(`[FMC-BRIDGE-CEILING] ${command} didn't finish in ${long.ceilingMs >= 60000 ? `${Math.round(long.ceilingMs / 60000)} min` : `${Math.round(long.ceilingMs / 1000)} s`} (job ${requestId}, ` +
                (hb ? `last heartbeat ${Math.round((now - hb) / 1000)} s ago` : "no heartbeat from Revit") +
                `): Revit is still busy (another command holding it?) or blocked by a dialog. fmc_job status ${requestId} follows it.`);
            if (now - Math.max(hb, t0) >= stale)
              return fail(`[FMC-BRIDGE-NO-HEARTBEAT] ${command}: Revit stopped sending heartbeats for job ${requestId} ` +
                (hb ? `(last one ${Math.round((now - hb) / 1000)} s ago)` : `(none in ${Math.round((now - t0) / 1000)} s)`) +
                ": Revit may have closed or crashed, or its add-in is too old to send them.");
            setTimeout(check, Math.min(poll, Math.max(1, long.ceilingMs - (now - t0))));
          };
          setTimeout(check, Math.min(poll, long.ceilingMs));
        } else hard(timeoutMs, false);
      } catch (error) {
        reject(error);
      }
    });
  }
}

let softTimeoutOn = false;
/** The MCP (stdio) server turns this on: its clients cut a call at about 60 s. The pane's CLI waits longer and leaves it off. */
export function enableSoftTimeout() { softTimeoutOn = true; }

/** Soft timeout (ms) before a tool replies "still queued"; FMC_SOFT_TIMEOUT_MS overrides, 0 turns it off. */
export function softTimeoutMs(): number {
  if (!softTimeoutOn) return 0;
  const v = Number(process.env.FMC_SOFT_TIMEOUT_MS);
  return Number.isFinite(v) && v >= 0 ? v : 50000;
}

/** The long-job route (sendLong): the overall ceiling, how old Revit's last heartbeat may be (default 3 min), how often to look. */
export interface LongJobOptions { ceilingMs: number; staleMs?: number; pollMs?: number }

/** A heartbeat younger than this (ms) means the job is still alive in Revit (Revit writes one a minute). */
export const HEARTBEAT_FRESH_MS = 3 * 60 * 1000;

/** How long a job that answered "still running" is waited for before heartbeats decide (ms): FMC_JOB_MAX_MS, default 35 min. */
export function jobMaxMs(): number {
  const v = Number(process.env.FMC_JOB_MAX_MS);
  return Number.isFinite(v) && v > 0 ? v : 35 * 60 * 1000;
}

/**
 * A call that passed the answer limit: still running in Revit, not failed (F-030). Tools show this message; the
 * job id is what fmc_job status / result / cancel take.
 */
export class JobStillRunning extends Error {
  readonly code = "FMC-JOB-RUNNING";
  constructor(readonly job: string, readonly command: string, readonly seconds: number) {
    super(
      `[FMC-JOB-RUNNING] ${command} is still running in Revit after ${seconds} s (not failed). Job ${job}. ` +
        `Don't send it again: ask fmc_job status ${job}, then fmc_job result ${job} once it has finished ` +
        `(fmc_job cancel ${job} asks Revit to stop it at its next check). The answer is also kept in ${lateResultsPath()}. ` +
        `busy_reason: ${jobBusyReason(command, seconds)}.`);
    this.name = "JobStillRunning";
  }
}

export function lateResultsPath(): string {
  return jobFiles().late;
}

/** A result that arrived after the tool had already replied: kept with its job id, one JSON line each, never dropped. */
export function logLateResult(command: string, id: string, data: string) {
  try {
    let result: unknown = data;
    try { result = JSON.parse(data); } catch { /* keep the raw text */ }
    fs.mkdirSync(path.dirname(lateResultsPath()), { recursive: true });
    fs.appendFileSync(lateResultsPath(), JSON.stringify({ at: new Date().toISOString(), command, id, job: id, result }) + "\n");
  } catch {
    // logging must never block the work
  }
}
