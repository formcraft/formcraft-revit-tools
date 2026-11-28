/**
 * CLI for scripts/fmc-recover-revit.ps1. The MCP HTTP server does not have to be running.
 * Usage: node build/fmc/recover-cli.js plan
 *        node build/fmc/recover-cli.js apply   (refused: apply needs the server's single-use token and a person's approval)
 */
import { pathToFileURL } from "node:url";
import { instancesFolder } from "./connect.js";
import { buildRecoveryPlan } from "./recover.js";
import { liveActions, liveInput } from "./recover-live.js";

async function main() {
  const action = process.argv[2] === "apply" ? "apply" : "plan";
  const input = await liveInput(instancesFolder());
  const plan = buildRecoveryPlan(input);
  if (action === "plan") {
    process.stdout.write(JSON.stringify(plan, null, 2) + "\n");
    return;
  }
  liveActions.log("[FMC-RECOVER] CLI apply refused: apply runs only through fmc_recover_revit in the MCP server.");
  process.stdout.write(JSON.stringify({ ok: false, action: "apply", message: "[FMC-RECOVER] apply runs only through fmc_recover_revit in the MCP server, where the single-use confirm token and a person's recover_apply approval are checked. Nothing was closed." }, null, 2) + "\n");
  process.exitCode = 2;
}

function isMain(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try { return import.meta.url === pathToFileURL(arg).href; } catch { return false; }
}
if (isMain()) void main();
