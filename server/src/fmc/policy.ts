/**
 * Formcraft guard rules for Revit file operations and model-changing tools.
 *
 * Pure functions (Node built-ins only) so they can be unit tested without Revit.
 * Rules come from the Formcraft Master Manual FMC-BIM-MAN-001 v2.2:
 *  - Part 4    container and family names
 *  - Part 7    containers move through CDE states by a gate, never by a tool (no writes to 02_Shared,
 *              03_Published, 04_Archive, 05_Incoming); live centrals never sit in a synced folder
 *  - Part 9.12 only the Family Librarian releases families: tools write to staging, never to 04_Families\<Role>
 *  - Part 17.2 dry run first, loud failure, logged, never touch approved work
 *  - Part 18   Claude does not model live projects: model-changing tools only run on library files
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonical, insideKey, sharedStateFolders } from "./jail.js";

const win = path.win32;

export interface GuardConfig {
  /** Folders a tool may write into. "*" matches one folder level, e.g. Z:\Projects\*\01_WIP */
  write_roots: string[];
  /** Folders templates (.rft / .rte) may be read from */
  template_roots: string[];
  /** Library and test folders: model-changing tools are allowed on documents saved here */
  library_roots: string[];
  /** Folder names no tool may write into, wherever they appear in a path */
  blocked_segments: string[];
  /** Refuse model-changing tools when the active document is a live project model */
  live_model_lock: boolean;
  /** Where the CSV log goes (Manual 17.2 rule 3) */
  reports_dir: string;
  /** Number of .000N backups Revit keeps on save */
  max_backups: number;
  /** Family builder: structured specs written by the kit (_build/build_family_specs.py) */
  specs_path: string;
  /** Family builder: the dictionary. Shared parameters are only ever taken from this file */
  shared_parameter_file: string;
  /** Family builder: folder holding the Revit family templates (.rft) named in the specs */
  family_template_dir: string;
  /** Family builder: new families are saved to <family_staging_root>\<Role>\ (must be inside write_roots) */
  family_staging_root: string;
  /** The kit's keynote file (Revit keynote table: code, description, parent), read by Setup › Families */
  keynote_file: string;
  /** The kit's rulebooks: one JSON file per book (rule schema v1), read by QA and Rules */
  rulebooks_dir: string;
  /** The kit's material database (FMC_Materials.json), read by Setup › Materials */
  materials_file: string;
  /** The kit's annotation standard (FMC_Annotation_Standard.json), read by Drawings › Annotate */
  annotation_standard_file: string;
  /** The kit's clash matrix (fmc-clash-matrix, docs/CLASH_MATRIX.md), read by fmc_navis; not in the kit yet (a kit change request) */
  clash_matrix_file: string;
  /**
   * F-046: an fmc_doc session idle for longer than this (hours) is stale: fmc_doc list and background say so, and
   * fmc_recipe cleanup closes it without saving (dry run first). Never a document in a Revit window or one the person opened.
   */
  session_idle_hours: number;
  /** Gate A's family file size limit, MB (default 2; the owner may raise it for a while, e.g. for LOD 400 twins). */
  family_max_mb?: number;
  /**
   * Original / live model roots. Write, save, sync, reload and relinquish are refused for any document under these
   * paths. A verification copy must sit outside them. Empty until the guard file names them: the named originals folders only, never a whole drive or kit root. An empty list matches nothing.
   * RV-6 (owner 28 Nov): empty or missing does not protect a whole tree, because the AI works in project folders under
   * D:\Fomcraft; the forbidden-project floor (FORBIDDEN_PROJECTS_FLOOR) still applies, and /health and the log warn.
   */
  protected_roots: string[];
  /** Extra projects never written, saved or synced. Added to FORBIDDEN_PROJECTS_FLOOR; it can never remove a floor name. */
  forbidden_projects?: string[];
  /**
   * Project-folder gate (Emlyn 28 Nov 2026, approvals 12:49 and 13:12 EAT): the kit and standards folders. Tools may
   * read, list and open inside them; writes there are always refused (kit staging included until a person names an
   * explicit write exception). Empty until the BIM Manager names them, so kit and standards paths outside the project
   * are refused by the jail (fmc/jail.ts) until then. Never supplied by a caller.
   */
  read_only_roots?: string[];
  /**
   * Folders a verification copy may be written to. Empty means any path that is not a protected root and not a CDE
   * gate folder. When set, open_copy's copy_to must be inside one of them.
   */
  copy_roots: string[];
  /**
   * Free physical memory, in MB, below which new batch leases and model-changing calls wait.
   * They resume above 1.5× this value (1536 when this is 1024). 0 turns the pause off.
   */
  ram_pause_free_mb?: number;
  /**
   * fmc_hw auto free: close spare views by itself when the memory pause is hard (a system action, FINAL fmc_hw section 4).
   * On by default; false turns it off for this PC.
   */
  hw_auto_free?: boolean;
  /** Longest send_code_to_revit script, in characters. Default 1_000_000. */
  script_max_chars?: number;
  /** Minutes of changes between syncs of a workshared model. Default 15. 0 turns the timer off. */
  sync_minutes?: number;
  /** Sync a workshared model when a batch releases successfully. Default true. */
  sync_on_batch_end?: boolean;
  /**
   * Document titles or paths that never sync. Matched with documentKey, so a title and that file's path are the same
   * document. Batch-end sync and the timed sync both skip these.
   */
  sync_exclude?: string[];
  /**
   * Titles or paths that never autosave. Combined with sync_exclude and protected_paths.
   * A listed title also covers its local (HEBERT HOSTELS covers HEBERT HOSTELS_USER).
   * The timer, the save after an AI command, and the batch-end save all skip these.
   */
  save_exclude?: string[];
  /**
   * Folder prefixes autosave must not write under. Matched like protected_roots (a path segment prefix).
   * Empty matches nothing. protected_roots is still checked as well.
   */
  protected_paths?: string[];
  /** Folder for see_view and other screenshots. Default %LOCALAPPDATA%\\Formcraft\\images. Never D: and never beside a model. */
  image_dir?: string;
  /**
   * Per-document allowlist. When set, only these titles or paths sync (again by documentKey).
   * ["Structure"] is "sync only Structure". Omit it to sync every workshared document that is not excluded.
   * A document on both lists is excluded.
   */
  sync_documents?: string[];
  /**
   * Titles or paths that must not be auto-synced. A person sets this after a damaged central.
   * Matched like sync_exclude. A recent corrupt-on-sync dialog flags the document as well.
   */
  damaged_documents?: string[];
  /**
   * Who may reserve the next batch slot. Matched against the MCP client name and the bot field.
   * Default is Hostel Building Bot. An empty list means nobody may reserve.
   */
  batch_schedulers?: string[];
  /**
   * Dialogs and failure warnings an AI job may answer. allow is substrings of the dialog id or text.
   * deny is extra text that must stay for a person. Delete, unjoin, overwrite, relinquish, save-as, upgrade,
   * license, sign-in, corrupt-model and sync are never answered, even if they are in allow. Omit allow for the
   * built-in short list (save reminder, duplicate types, duplicate mark).
   */
  dialogs?: { allow?: string[]; deny?: string[] };
  /**
   * Crash recovery. heartbeat_s is how long the plugin may stay silent before an instance is hung.
   * documents, when set, is the list to reopen (the five HEBERT HOSTELS models: architecture, structural,
   * electrical, plumbing, site). Empty means reopen whatever was open.
   */
  recovery?: {
    heartbeat_s?: number;
    documents?: Array<{ role?: string; title?: string; path: string; workshared?: boolean }>;
  };
}

export const DEFAULT_CONFIG: GuardConfig = {
  write_roots: [], // nothing is writable until the BIM Manager names the folders
  template_roots: [],
  library_roots: [],
  blocked_segments: ["02_Shared", "03_Published", "04_Archive", "05_Incoming"],
  live_model_lock: true,
  reports_dir: "%USERPROFILE%\\FMC_Reports",
  max_backups: 3,
  specs_path: "Z:\\00_Standards\\03_Master_Data\\FMC_Family_Specs.json",
  shared_parameter_file: "Z:\\00_Standards\\01_Shared_Parameters\\FMC_SharedParameters.txt",
  family_template_dir: "C:\\ProgramData\\Autodesk\\RVT 2025\\Family Templates\\English",
  family_staging_root: "Z:\\00_Standards\\04_Families\\_Staging",
  keynote_file: "Z:\\00_Standards\\02_Keynotes\\FMC_Keynotes.txt",
  rulebooks_dir: "Z:\\00_Standards\\03_Master_Data\\FMC_Rulebook", // kit r4: the rulebooks live with the master data
  materials_file: "Z:\\00_Standards\\07_Materials\\FMC_Materials.json",
  annotation_standard_file: "Z:\\00_Standards\\03_Master_Data\\FMC_Annotation_Standard.json",
  clash_matrix_file: "Z:\\00_Standards\\08_Navisworks\\FMC_Clash_Matrix.json",
  session_idle_hours: 12,
  family_max_mb: 2,
  protected_roots: [],
  read_only_roots: [],
  copy_roots: [],
  ram_pause_free_mb: 1024,
  script_max_chars: 1_000_000,
  sync_minutes: 15,
  sync_on_batch_end: true,
  damaged_documents: [],
  batch_schedulers: ["Hostel Building Bot"],
  recovery: { heartbeat_s: 90, documents: [] },
};

/** Tools that change the model. They are refused on live project models. */
export const WRITE_COMMANDS = new Set<string>([
  "fmc_recover_revit_apply",
  "create_point_based_element", "create_line_based_element", "create_surface_based_element",
  "create_level", "create_grid", "create_room", "create_dimensions", "create_structural_framing_system",
  "operate_element", "delete_element", "color_splash", "tag_walls", "tag_rooms", "send_code_to_revit",
  "fmc_load_test_families", "fmc_material_assign", "fmc_material_purge", "fmc_sheet_create", "fmc_sheet_rename",
  "fmc_link_add", "fmc_link_pin", "fmc_reload_link", "fmc_link_unload", "fmc_link_publish", "fmc_coord_apply", "fmc_workset_create", "fmc_review_cloud", "fmc_brief_apply", "fmc_fea_write",
  // Line diagrams (owner, 15 Oct): the tool draws only in new documents, _Staging and _ChainTests; in a live project a
  // person presses Generate in the pane.
  "fmc_diagram_draw",
  // LD5: the register sheets the diagrams go on (created or updated, the drawn views placed); same rule as the draw.
  "fmc_diagram_sheet",
  // Casework (CW2): units placed, and shop-drawing views, sheets and the cut-list schedule; the dry runs roll back.
  "fmc_casework_place", "fmc_casework_pack",
  // Ceilings (CL2, CL4): placing, replacing and the RCP sheet and set-out drawing; same rule as the line diagrams.
  "fmc_ceiling_place", "fmc_ceiling_edit", "fmc_ceiling_sheet",
  // schedule sets made or updated (F60)
  "fmc_schedules_apply",
  // The recipe tree's room builds (T1) and Mark & Review's applied fixes (R6)
  "fmc_room_build", "fmc_element_apply",
  // modify_model (owner 26 Oct): the AI edits like a person, every batch approved
  "fmc_model_edit",
  // fmc_replace: a structural replacement preview. It runs only on an open_copy document and always rolls back.
  "fmc_replace",
  // A Dynamo graph. Preview rolls the transaction group back. Apply keeps it. Inspect does not use this command.
  "fmc_dynamo",
  // run_revit_command (owner 26 Oct): a built-in Revit command, which may act on the selection
  "fmc_post_command",
  // new_family (owner 26 Oct): a family file made from a template and opened
  "fmc_family_new",
  // revit_file (owner 26 Oct): save, export, link, import, sync
  "fmc_revit_file",
  // undo_ai_batch (owner 27 Oct): Revit's Undo of the AI's own batches, never a person's work
  "fmc_undo",
  // Circuits (KISIC 4.4): devices grouped into circuits on a board, the kit's distribution system set; the dry run rolls back
  "fmc_circuits_create",
  // Systems flow tracer corrections. Reads stay on fmc_trace. This command is the one transaction.
  "fmc_trace_apply",
  // A fresh workshared local. The server sends a fixed script; the add-in command is still send_code_to_revit.
  "fmc_new_local",
  // Grids copied from a loaded link. The server sends a fixed script; the add-in command is still send_code_to_revit.
  "fmc_grids_from_link",
  // B4: pipe-to-fixture connect. The server sends a fixed script; the add-in command is still send_code_to_revit.
  "fmc_connect_fixture",
  // Phases and revisions. Reads stay on fmc_phase. This command is the one transaction.
  "fmc_phase_apply",
  // Joins and the envelope pressure test. Reads stay on fmc_joins. This command is the one transaction.
  "fmc_joins_apply",
  // Power and lighting circuits. Reads stay on fmc_circuits. This command is the one transaction.
  "fmc_circuits_apply",
  // Electrical and plumbing drafting diagrams. Reads stay on fmc_elec_diagrams and fmc_plumb_diagrams.
  "fmc_elec_diagrams_apply",
  "fmc_plumb_diagrams_apply",
  // Conduit fittings, the size table and type fittings. Reads stay on fmc_conduit. One subtransaction per fitting.
  "fmc_conduit_apply",
  // Pipes or ducts and their fittings from a route. One transaction, one subtransaction per piece and per fitting.
  "fmc_mep_route_apply",
  // True north: crop, scope box or a sheet north arrow. One transaction. Never SetProjectPosition.
  "fmc_north_apply",
  // Legend views: duplicate a seed view or copy a seed component. One transaction. No text notes.
  "fmc_legend_apply",
  "fmc_legend_chain",
  // Kit typical details copied into a drafting view. One transaction. The kit file is not saved.
  "fmc_details_apply",
  // A parameter or label on the family loaded in the project, or a project binding. The kit family file is not saved.
  "fmc_family_params_apply",
  // Keynote placement: copy a linked seed into each plan and retarget the host. One transaction.
  "fmc_keynote_place_apply",
  // Sheet pair, arrange and park. One transaction. The register compare stays a read.
  "fmc_sheets_layout_apply",
  // Drawing register: one transaction that filters PARKED sheets out of a sheet list.
  "fmc_register_apply",
  // Delete elements a recorded batch created, after sync. One transaction. Never another user's elements.
  "fmc_batch_undo_apply",
  // View templates, filters and room colour fills. One transaction.
  "fmc_viewstyle_apply",
  // Dimension strings. One transaction, one subtransaction per string.
  "fmc_dims_apply",
  // Door, window and room tags. One transaction, one subtransaction per tag.
  "fmc_tags_apply",
  // One keynote legend placed on each sheet. One transaction.
  "fmc_keynote_legend_apply",
  // Open or close a document. List stays on fmc_docs. The last document is never closed.
  "fmc_docs_apply",
  // fmc_file close_local with save=true: saves the local file, then closes it. Never syncs. close_local without save and
  // open_local are session commands (fmc_close_local, fmc_open_local), not model writes.
  "fmc_close_local_apply",
  // Close spare documents or purge unused elements. Status stays on fmc_memory.
  "fmc_memory_apply",
  // fmc_hw free closes views in an open document. The add-in command is fmc_hw (action free); the gate sees fmc_hw_free.
  "fmc_hw_free",
  // fmc_hw gpu_prefer and offload with a Revit model open: a gate-only write (lease, live-model lock, AI gate) on the
  // named document. It sends nothing to Revit; the registry or Revit.ini write follows in fmc_hw. fmc_hw itself stays a read.
  "fmc_hw_host",
  // GAP-18 fmc_print_sets: creates or replaces view and sheet sets from the register. One transaction; never deletes a set.
  "fmc_print_sets_apply",
  // fmc_extstore (GAP-19): FMC_ExtStore records stamped on elements, one transaction, under a batch lease. Reads stay on fmc_extstore_read.
  "fmc_extstore_write",
  // fmc_schedule_data (GAP-06): edited marks, comments and key-schedule values, one transaction. Reads stay on fmc_schedule_data_read.
  "fmc_schedule_data_apply",
  // fmc_wipe (GAP-02): deletes model clutter in one transaction under a batch lease
  "fmc_wipe_apply",
  // Copy type, instance parameters and view overrides between same-category elements. One transaction. Reads stay on fmc_match.
  "fmc_match_apply",
  // Bind kit shared parameters, copy values between parameters, fill values from a CSV. One transaction. Reads stay on fmc_params.
  "fmc_params_apply",
  // Sun and shadow study views: 3D views with sun settings. One transaction. Never changes the site location.
  "fmc_sun_apply",
  // Analysis display: the display style and the view's style setting in one transaction, then transient AVF results.
  "fmc_avf_apply",
  // A toposolid from survey points. One transaction. The dry run is server-side and sends nothing to this command.
  "fmc_survey_apply",
  // Autodesk Docs: Document.SaveAsCloudModel after a dry run and a named approver. Never syncs or publishes.
  "fmc_cloud_save_as",
  // GAP-13: copy templates, filters, legends, revisions or sheets into the target. One transaction, target only.
  "fmc_transfer_apply",
  // View audit fixes: templates, controlled parameters, detail level, discipline, crop, scope box. One transaction; nothing deleted.
  "fmc_view_audit_apply",
  // gbXML export beside the open .rvt (GAP-23): writes one new file and may open a transaction group that is always
  // rolled back. Never saves. The envelope, analytical and check reads stay on fmc_energy.
  "fmc_energy_export",
  // Door, window, room, sheet, view and grid numbers by rule. One transaction, all or nothing. The read stays on fmc_numbering.
  "fmc_numbering_apply",
  // fmc_central Revit writes: save-as-central and the rule-13 self-test sync. Person-only; the AI gate refuses them even with access=full.
  "fmc_central_build", "fmc_central_promote", "fmc_central_selftest",
]);

/**
 * Commands some tools send through sendCommand that only read. Every command a tool sends through sendCommand must be
 * in WRITE_COMMANDS or here (a test checks the server's source), so a new write can't slip past the live-model lock.
 */
export const READ_VIA_SEND_COMMAND = new Set<string>([
  "ai_element_filter", "analyze_model_statistics", "export_room_data", "get_available_family_types", "get_current_view_elements", "fmc_diagram_scan", "get_current_view_info", "get_material_quantities",
  "get_selected_elements", "say_hello", "fmc_mep_facts", "fmc_element_geometry", "fmc_design_options", "fmc_list_commands", "fmc_view_image", "fmc_model_check", "fmc_select_by", "fmc_undo_status", "fmc_material_report",
  // render_in_blender: a 3D view as FBX into the WIP render folder the server checked; the model is not changed
  "fmc_scene_export",
  // the structure's facts from the architecture model (owner 27 Oct)
  "fmc_struct_facts",
  // LD5 Gate D: the drafting views holding items fmc_diagram drew, with their source keys (read-only)
  "fmc_diagram_drawn",
  // batch auto-save reads the document before it decides whether the existing auto-save may run
  "fmc_document_info",
  // fmc_review print: one sheet's PDF through the queue (busy rules); the model is not changed (RW-11)
  "fmc_issue_export",
  // checkout status and central currency. Read-only. Never requests ownership.
  "fmc_elem_currency",
  // Phases, filters, revisions and the compact element rows fmc_phase summarises. No transaction.
  "fmc_phase",
  // Join audit, hosting, room closure and the envelope sample. No transaction.
  "fmc_joins",
  // True north, survey point, view orientation and grid angles. No transaction.
  "fmc_north",
  // Areas, rooms, floors by level, footprint and property-line outlines, named areas and Parking elements, for fmc_area_check. No transaction, nothing created.
  "fmc_area_check",
  // MEP connectivity and system audit (Builder 19). No transaction.
  "fmc_mep_audit",
  // Why elements are or are not visible in a view: reads view settings and element facts only. No transaction, nothing hidden or changed.
  "fmc_visibility",
  // Legend views and legend components. No transaction.
  "fmc_legend_views",
  // The open project a detail will be placed in. No copy.
  "fmc_details",
  // Parameters on a family already loaded in the project. The family file is closed without saving.
  "fmc_family_params",
  // Clear headroom. No transaction.
  "fmc_headroom",
  // The source and target elements, their type, instance parameters and view overrides. No transaction.
  "fmc_match",
  // Project parameter bindings and parameter values on elements. No transaction.
  "fmc_params",
  // Stair, ramp and railing facts for the compliance check. No transaction.
  "fmc_stairs_check",
  // BS 8666 bar bending schedule facts, cover settings and bar centre lines. No transaction.
  "fmc_rebar_schedule",
  // Envelope U-values, SHGC, areas and directions, and the energy analytical model report. No transaction, no energy model.
  "fmc_energy",
  // Keynote tags, hosts and plan views. No transaction.
  "fmc_keynote_place",
  // Sheet outlines, view sizes and sheet parameters. No transaction.
  "fmc_sheets_layout",
  // Sheet list fields and filters. No transaction.
  "fmc_register_read",
  // Whether created ids still exist, are editable, and match a fingerprint. No transaction.
  "fmc_batch_undo_read",
  // Existing templates, filters and room names. No transaction.
  "fmc_viewstyle",
  // Grids, exterior walls, interior partitions, openings and rooms in one view. No transaction.
  "fmc_dims",
  // Electrical and plumbing diagram graphs. No transaction.
  "fmc_elec_diagrams",
  "fmc_plumb_diagrams",
  // Floor plans on issued sheets, with linked doors and room tags. No transaction.
  "fmc_tags",
  // Base point, grid and level names, views and instances for the grid, level, dimension and placement dry runs. No transaction.
  "fmc_datum_read",
  // Sheets, title-block legend zone and an existing keynote legend. No transaction.
  "fmc_keynote_legend",
  // Every Revit warning with failure id, level, workset and owner. No transaction, nothing deleted.
  "fmc_warnings",
  // GAP-18 fmc_print_sets: sheets and the view and sheet sets in the model. No transaction.
  "fmc_print_sets_read",
  // GAP-26 fmc_groups: types and instances (unused, nesting, text, mirrored facts). No transaction.
  "fmc_groups_audit",
  // COBie-style asset register: facility, spaces, types, components and systems. No transaction; nothing is written.
  "fmc_assets_read",
  // fmc_exports (GAP-04): exports files, the model is not changed (IFC export is rolled back)
  "fmc_exports_run",
  // Point cloud against model: element meshes in metres and linked point clouds. No transaction.
  "fmc_pointcloud_read",
  // Site location, 3D views and existing sun studies. No transaction.
  "fmc_sun",
  // Graphical views, their analysis results and the analysis display styles. No transaction.
  "fmc_avf",
  // Toposolid types, levels, existing toposolids and the internal-to-shared matrix. No transaction.
  "fmc_survey",
  // The change ledger: start and stop register a read-only updater and an event hook, never a model change. No transaction.
  "fmc_watch",
  // Autodesk Docs cloud model facts and GUIDs to a cloud path. No transaction, nothing opened, no file system access.
  "fmc_cloud_facts",
  "fmc_cloud_path",
  // GAP-13: templates, filters, legends, revisions and sheets in two open documents. No transaction.
  "fmc_transfer_read",
  // GAP-14: imported and linked CAD, CAD in families, import line styles and raster images. No transaction; families closed unsaved.
  "fmc_cad_audit",
  // GAP-24: material volumes and areas by material, category and type. No transaction.
  "fmc_carbon",
  // Views, templates (non-controlled parameters), filters, sheets, view range, crop, scope box and link overrides. No transaction.
  "fmc_view_audit_read",
  // F19 change record: the session journal, the document version and elements changed since one. No transaction, no save, no sync.
  "fmc_change_feed_read",
  // Duct and piping systems, system types and routing preferences (read only, never written). No transaction.
  "fmc_mep_systems",
  // The pipe or duct types with their routing rules (read only), system types and levels for a route. No transaction.
  "fmc_mep_route",
  // Doors, windows, rooms, sheets, viewports and grids with their current numbers. No transaction.
  "fmc_numbering",
]);

/**
 * What an AI call does, for the AI activity strip on Revit's ribbon (owner, 15 Oct). Sent with every call as
 * _fmcActivity; the add-in removes it before the command runs (plugin/Core/SocketService.cs).
 * "dryrun": the call asks for a dry run (dry_run true). "change": a model-changing command, or any call that turns a dry
 * run off (dry_run false). "read": everything else. "person": a person's own click in the pane (callActivity).
 */
export type AiActivity = "change" | "dryrun" | "read" | "person";

export function activityOf(command: string, params: unknown): AiActivity {
  const dryRun = params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>).dry_run : undefined;
  if (dryRun === true) return "dryrun";
  if (dryRun === false || WRITE_COMMANDS.has(command)) return "change";
  return "read";
}

/**
 * The tag a call carries. The pane runs this server's CLI for a person's own clicks (plugin/Fmc/ServerCli.cs sets
 * FMC_CALLER=pane), and those are "person": the strip shows AI work only. Ask Claude runs without it, so it shows.
 */
export function callActivity(command: string, params: unknown, env: NodeJS.ProcessEnv = process.env): AiActivity {
  return env.FMC_CALLER === "pane" ? "person" : activityOf(command, params);
}

/** Commands that read or steer the Formcraft pane only. They never change the model, so they work on live models. */
export const PANE_COMMANDS = new Set<string>(["fmc_ui"]);

/**
 * Commands that change only Revit's UI selection or camera (build plan item 32, FILTER_TOOL_SPEC.md 6): no transaction,
 * nothing in the undo list, so no lease and no AI gate. The tool refuses them while another bot holds the document's
 * lease (Emlyn 28 Nov, decision 3), and the add-in needs the active document and caps them.
 */
export const UI_COMMANDS = new Set<string>(["fmc_select_by_show"]);

export const ROLE_CODES = ["A", "S", "C", "E", "M", "P", "Q", "Z", "I", "L", "LP", "FP", "G", "W", "K", "Y"];
export const TYPE_CODES = ["M3", "M2", "DR", "SH", "SP", "RP", "IE", "PP", "RI", "CM", "CR", "MR", "BQ", "CA", "MI", "VS", "CO", "SU"];

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.FMC_GUARD_CONFIG) return env.FMC_GUARD_CONFIG;
  const appData = env.APPDATA || win.join(os.homedir(), "AppData", "Roaming");
  return win.join(appData, "Formcraft", "fmc_guard.json");
}

type Loaded = { config: GuardConfig; source: string; problem?: string };
const configCache = new Map<string, { stamp: string; loaded: Loaded }>();

/**
 * The guard config. Read from disk only when the file changed (owner 27 Oct, speed: it was read and parsed on every
 * call, from 47 places): the file's size and change times are checked each time, so an edit is seen on the next call.
 * Each caller gets its own copy. A missing or broken file is never cached, so it keeps failing closed.
 */
export function loadConfig(file: string = configPath(), reader?: (p: string) => string): Loaded {
  if (reader) return readConfig(file, reader);
  let stamp: string;
  try { const s = fs.statSync(file); stamp = `${s.size}:${s.mtimeMs}:${s.ctimeMs}`; } catch { return readConfig(file, (p) => fs.readFileSync(p, "utf8")); }
  const hit = configCache.get(file);
  if (hit && hit.stamp === stamp) return structuredClone(hit.loaded);
  const loaded = readConfig(file, (p) => fs.readFileSync(p, "utf8"));
  if (loaded.source === file) configCache.set(file, { stamp, loaded: structuredClone(loaded) }); else configCache.delete(file);
  return loaded;
}

function readConfig(file: string, reader: (p: string) => string): Loaded {
  let raw: string;
  try {
    raw = reader(file);
  } catch {
    return { config: { ...DEFAULT_CONFIG }, source: "defaults", problem: `No guard config at ${file}: every write is refused until it exists` };
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    return { config: { ...DEFAULT_CONFIG, ...parsed }, source: file };
  } catch (e) {
    // A broken config must never widen access: fall back to the deny-all defaults.
    return { config: { ...DEFAULT_CONFIG }, source: "defaults", problem: `Guard config ${file} is not valid JSON: every write is refused` };
  }
}

export function expandEnv(p: string, env: NodeJS.ProcessEnv = process.env): string {
  return p.replace(/%([^%]+)%/g, (m, name) => env[name] ?? env[name.toUpperCase()] ?? m);
}

function norm(p: string): string {
  return win.normalize(expandEnv(p)).replace(/[\\/]+$/, "");
}

function segments(p: string): string[] {
  return norm(p).toLowerCase().split("\\").filter(Boolean);
}


/** Projects no tool writes, saves or syncs, wherever they sit. Config forbidden_projects adds to it, never replaces it. */
export const FORBIDDEN_PROJECTS_FLOOR: readonly string[] = ["A-0001", "HEBERT HOSTELS"];

/** Upper case, every run of space, _, -, . and ~ becomes one space: HEBERT_HOSTELS, hebert-hostels and "Hebert  Hostels" match. */
export function normaliseProjectText(text: string): string {
  return text.toUpperCase().replace(/[\s_\-.~]+/g, " ").trim();
}

/** The floor plus the guard file's forbidden_projects. */
export function forbiddenProjects(cfg?: Partial<GuardConfig> | null): string[] {
  const extra = Array.isArray(cfg?.forbidden_projects)
    ? cfg!.forbidden_projects.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  return [...new Set([...FORBIDDEN_PROJECTS_FLOOR, ...extra.map((x) => x.trim())])];
}

function realPathOf(file: string): string {
  try { return /^[a-zA-Z]:[\\/]|^\\\\/.test(file) && fs.existsSync(file) ? fs.realpathSync.native(file) : ""; } catch { return ""; }
}

/**
 * The forbidden project a title or path names, or null. Each path segment (folder, file name) and the title is
 * normalised. A name is a hit at the start of a segment (A-0001, A-0001-Legacy, A-00012, HEBERT HOSTELS_USER). A name
 * without digits (HEBERT HOSTELS) is also a hit at any word start inside a segment. A code with digits is not matched
 * inside a segment, because ISO 19650 model names carry role-number fields such as ...-M3-A-0001. An existing path is
 * also checked by its real path (junction, subst drive, 8.3 name).
 */
export function forbiddenProject(text: string | undefined | null, cfg?: Partial<GuardConfig> | null): string | null {
  const raw = (text ?? "").trim();
  if (!raw) return null;
  const names = forbiddenProjects(cfg).map((n) => ({ name: n, norm: normaliseProjectText(n), code: /\d/.test(n) }));
  const candidates = [raw, realPathOf(raw)].filter(Boolean);
  for (const candidate of candidates) {
    for (const seg of candidate.split(/[\\/]+/)) {
      const s = normaliseProjectText(seg.replace(/\.(rvt|rfa|rte|rft)$/i, ""));
      if (!s) continue;
      for (const n of names) {
        if (!n.norm) continue;
        if (s.startsWith(n.norm)) return n.name;
        if (!n.code && (" " + s).includes(" " + n.norm)) return n.name;
      }
    }
  }
  return null;
}

/** True when target is root itself or inside root. "*" in root matches exactly one folder. */
export function isInside(target: string, root: string): boolean {
  const t = segments(target);
  const r = segments(root);
  if (r.length === 0 || t.length < r.length) return false;
  return r.every((seg, i) => seg === "*" || seg === t[i]);
}

export interface Verdict { ok: boolean; reasons: string[] }

/**
 * Project family (decision D4, 12 Oct 2026): [Project]_[Role]_[CategoryToken]_[Description].rfa, e.g.
 * F26001_E_ElecFixture_SocketDouble.rfa. The project code follows Manual 4.1 (2-6 characters A-Z/0-9) and is never
 * "FMC", which marks library families. Returns null for any other name.
 */
export function projectFamily(base: string): { project: string; role: string } | null {
  const m = /^([A-Z0-9]{2,6})_([A-Z]{1,2})_[A-Za-z0-9]+(_[A-Za-z0-9]+)+\.rfa$/.exec(base);
  if (!m || m[1] === "FMC") return null;
  return { project: m[1], role: m[2] };
}

export function nameProblems(file: string): string[] {
  const base = win.basename(file);
  const ext = win.extname(base).toLowerCase();
  const out: string[] = [];
  if (norm(file).length >= 200) out.push(`Full path is ${norm(file).length} characters; Manual 4.1 keeps it under 200`);
  if (ext === ".rfa") {
    const project = projectFamily(base);
    if (project) {
      if (!ROLE_CODES.includes(project.role)) out.push(`Role code ${project.role} in ${base} is not in Manual 4.3`);
    } else if (!/^FMC_[A-Za-z0-9]+(_[A-Za-z0-9]+)+\.rfa$/.test(base)) {
      out.push(`Family file ${base} follows neither FMC_[Role]_[CategoryToken]_[Description].rfa (library, Manual 4.6) ` +
        "nor [Project]_[Role]_[CategoryToken]_[Description].rfa (project family, decision D4)");
    }
  } else if (ext === ".rte") {
    if (!/^FMC_(Base|[A-Z]{1,2})_Template_v\d+\.\d+\.rte$/.test(base))
      out.push(`Template ${base} does not follow FMC_<Role>_Template_v<version>.rte (Manual 9.10)`);
  } else if (ext === ".rvt") {
    const chainTest = /^FMC_ChainTest_[A-Z]{1,2}\.rvt$/.test(base);
    const m = /^([A-Z0-9]{2,6})-([A-Z0-9]{3,6})-([A-Z0-9]{2})-([A-Z0-9]{2})-([A-Z0-9]{2})-([A-Z]{1,2})-(\d{4})\.rvt$/.exec(base);
    if (!chainTest) {
      if (!m) out.push(`Model ${base} is not a container name [Project]-[Originator]-[Volume]-[Level]-[Type]-[Role]-[Number].rvt (Manual 4.1)`);
      else {
        if (!TYPE_CODES.includes(m[5])) out.push(`Type code ${m[5]} is not in Manual 4.2`);
        if (!ROLE_CODES.includes(m[6])) out.push(`Role code ${m[6]} is not in Manual 4.3`);
      }
    }
  } else {
    out.push(`Extension ${ext || "(none)"} is not .rvt, .rte or .rfa`);
  }
  return out;
}

/** May a tool write (save, save as, create, archive) at this path? */
export function checkWritePath(target: string, cfg: GuardConfig, opts: { checkName?: boolean } = {}): Verdict {
  const reasons: string[] = [];
  if (!win.isAbsolute(expandEnv(target))) reasons.push(`Path must be absolute: ${target}`);
  const segs = segments(target);
  const blocked = cfg.blocked_segments.map((s) => s.toLowerCase()).filter((s) => segs.includes(s));
  if (blocked.length) reasons.push(`Writing into ${blocked.join(", ")} is a CDE gate with a named approver, not a tool action (Manual 7.5)`);
  // Project-folder gate: checkWritePath must not stay a second, weaker write path. read_only_roots (kit, standards)
  // and Formcraft's shared state are never written by a tool, whatever write_roots says. Canonical compare (realpath).
  const gate = gateWriteRefusal(target, cfg);
  if (gate) reasons.push(gate);
  if (!cfg.write_roots.some((r) => isInside(target, r))) {
    reasons.push(cfg.write_roots.length
      ? `Not inside an allowed write folder: ${cfg.write_roots.join("; ")}`
      : "No write folders are configured (write_roots is empty in fmc_guard.json)");
  }
  if (opts.checkName !== false) {
    reasons.push(...nameProblems(target));
    // D4: project families live in the project's WIP (01_WIP\<Role>\Families), never in the kit library.
    if (projectFamily(win.basename(target))) {
      if (cfg.library_roots.some((r) => isInside(target, r)))
        reasons.push("A project family does not go into the kit library; save it in the project's 01_WIP\\<Role>\\Families (decision D4)");
      else if (!segs.includes("01_wip"))
        reasons.push("A project family is saved in the project's 01_WIP\\<Role>\\Families (decision D4)");
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/** The read-only-root or shared-state refusal for a write, or "" (fail closed: a path that can't be resolved is refused). */
export function gateWriteRefusal(target: string, cfg: Partial<GuardConfig>, env: NodeJS.ProcessEnv = process.env): string {
  const c = canonical(target, undefined, env);
  if (!c.ok) return `[FMC-JAIL-BADPATH] ${c.problem}: ${target}`;
  const under = (roots: string[]) => roots.find((r) => { const rc = canonical(r, undefined, env); return rc.ok && insideKey(c.key, rc.key); });
  const shared = under(sharedStateFolders(env));
  if (shared) return `[FMC-JAIL-SHARED] ${c.path} is Formcraft shared state (${shared}): the AI may read it, never change it`;
  const ro = under(Array.isArray(cfg.read_only_roots) ? cfg.read_only_roots.filter((r) => typeof r === "string" && r.trim()) : []);
  if (ro) return `[FMC-JAIL-READONLY] ${c.path} is under read_only_roots (${ro}): writes there are always refused`;
  return "";
}

export function checkTemplatePath(template: string, cfg: GuardConfig): Verdict {
  const reasons: string[] = [];
  const ext = win.extname(template).toLowerCase();
  if (ext !== ".rft" && ext !== ".rte") reasons.push(`Template must be .rft or .rte, got ${ext || "(none)"}`);
  if (!cfg.template_roots.some((r) => isInside(template, r))) {
    reasons.push(cfg.template_roots.length
      ? `Template is not inside an allowed template folder: ${cfg.template_roots.join("; ")}`
      : "No template folders are configured (template_roots is empty in fmc_guard.json)");
  }
  return { ok: reasons.length === 0, reasons };
}

export interface DocInfo {
  title: string;
  path: string;
  isFamily: boolean;
  isWorkshared: boolean;
  isActive?: boolean;
  isDetached?: boolean;
  isLinked?: boolean;
  /** A verification copy or a link: real writes are refused. A modify_model dry run may still roll back on a copy. */
  readOnly?: boolean;
  isLocal?: boolean | null;
}

/** Live-model lock: may a model-changing tool run on the active document? */
export function liveLockVerdict(active: DocInfo | null | undefined, cfg: GuardConfig): Verdict {
  if (!cfg.live_model_lock) return { ok: true, reasons: [] };
  if (!active) return { ok: false, reasons: ["No active document in Revit"] };
  if (active.isFamily) return { ok: true, reasons: [] };
  if (!active.path) return { ok: true, reasons: [] }; // new, unsaved document created by a tool
  if (cfg.library_roots.some((r) => isInside(active.path, r)) && !active.isWorkshared) return { ok: true, reasons: [] };
  return {
    ok: false,
    reasons: [`Live-model lock: ${active.title} is a project model outside the library folders. ` +
      "Model-changing tools run only on families, new unsaved documents and files in library_roots " +
      "(Manual Part 18: modelling on live projects is done by assessed modellers). Read-only tools still work."],
  };
}

/** Where archive() moves a file: <folder>\_Archive\<yyyyMMdd-HHmmss>_<name>, plus its .000N backups. */
export function archivePlan(file: string, siblings: string[], now: Date = new Date()): { moves: Array<[string, string]> } {
  const dir = win.dirname(norm(file));
  const base = win.basename(file);
  const ext = win.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const dest = win.join(dir, "_Archive");
  const backup = new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.\\d{4}${ext.replace(".", "\\.")}$`, "i");
  const names = [base, ...siblings.filter((s) => backup.test(s))];
  return { moves: names.map((n) => [win.join(dir, n), win.join(dest, `${stamp}_${n}`)] as [string, string]) };
}

export function csvLine(fields: Array<string | number | boolean>): string {
  return fields.map((f) => {
    const s = String(f);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(",") + "\r\n";
}
