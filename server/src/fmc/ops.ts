/**
 * fmc_doc ops (docs/PLAN_B1_ENGINE.md, B1b): the fixed vocabulary a builder sends, validated before Revit sees it.
 * Every op names what it makes, so a batch is idempotent: Revit answers create, update or skip per op. Sizes are mm.
 * Shared parameters come only from the kit's dictionary, by GUID (rule 7). The only delete is delete_template_element:
 * elements the family template ships, matched by kind, category, subcategory or name (never an id), never one an op
 * made, in the background family document being built. Files are never deleted.
 */
import { BUILTIN_PARAMS, OPENING_PARAMS, geometryProblems, isOpeningTemplate } from "./opsgeom.js";
import path from "node:path";
import { z } from "zod";
import { isInside } from "./policy.js";
import { SpParam } from "./specs.js";
import { MaterialDb } from "./materials.js";
import { graphicsProblems } from "./familygraphics.js";
import { CurveNode, arcPoints, outlineProblems, segmentsMeet, smoothOps } from "./curves.js";
import { expandLanguage, languageProblems, withLineWeights } from "./recipelang.js";
import { B15_OPS, b15Problems } from "./ops_b15.js";

const mm = z.number().finite();
// Fixed-length arrays, not z.tuple: a tuple becomes JSON Schema "items": [a, b], which the Claude API rejects
// ("items must be object,boolean"), and the whole tool drops out of the client. schemas.test.ts checks every tool.
const point = z.array(mm).length(2).describe("[x, y] in mm");
/** An outline node (owner 26 Oct, fmc/curves.ts): [x, y] a straight line to it, { to, through } a 3-point arc, { to, spline } a smooth curve. */
const node = z.union([point, z.object({ to: point, through: point.optional().describe("a point on the arc"),
  spline: z.array(point).min(1).optional().describe("points the smooth curve passes through on its way to `to`") })]);
const smoothing = {
  smooth: z.boolean().optional().describe("smooth a traced outline: corners kept, the stretches between them as splines (default: outlines of 24 points or more)"),
  smooth_tolerance_mm: z.number().positive().optional().describe("how far the smoothed curve may leave the traced points (default 0.5 mm)"),
};
const point3 = z.array(mm).length(3).describe("[x, y, z] in mm");
const VIEWS = ["plan", "front", "right"] as const;
/** Views a 2D op may draw in: annotation is the one view of an annotation, tag or title block family. */
const VIEWS_2D = ["plan", "front", "right", "annotation"] as const;
// A point as the crossing of two named reference planes: an end drawn there is locked to both, so it follows them.
const planeEnd = z.object({ planes: z.array(z.string().min(1)).length(2)
  .describe("two reference planes that cross in the view (in plan: a left/right plane and a front/back plane); {k} is the leaf number in a repeat") });
const end = z.union([point, planeEnd]);
const visibility = {
  coarse: z.boolean().optional(), medium: z.boolean().optional(), fine: z.boolean().optional(),
};
/** Model elements also have view visibility (as set_visibility on a solid): plan/RCP, front/back, left/right. */
const modelVisibility = { ...visibility, plan_rcp: z.boolean().optional(), front_back: z.boolean().optional(), left_right: z.boolean().optional() };
// A corner of a parametric sweep path: where two named reference planes (or a level, such as Ref. Level) cross in the
// path plane view. Two names, an array with .length(2), never z.tuple (see point).
const corner = z.array(z.string().min(1)).length(2).describe("[plane, plane]: where two named reference planes (or a level) cross");
const segmentOffset = z.union([mm, z.string().min(1)])
  .describe("mm, or a Length parameter's name (\"-Name\" for the other way): the segment sits this far off the plane it runs along");
const sweptBlendShape = {
  name: z.string().min(1),
  path: z.array(point3).length(2).describe("[[x, y, z], [x, y, z]] mm: a straight path from the bottom profile to the top one"),
  bottom: z.array(node).min(3).describe("closed profile [u, v] in mm at the path's start, square to it (u across, v up; v along +y for a vertical path)"),
  top: z.array(node).min(3).describe("closed profile [u, v] in mm at the path's end"),
  subcategory: z.string().optional(),
};
const regionShape = {
  name: z.string().min(1),
  view: z.enum(["plan", "front", "right", "annotation"]).default("plan"),
  points: z.array(node).min(3).describe("closed outline in the view's plane, mm (lines and 3-point arcs; spline nodes are drawn as straight segments)"),
};
const sweepShape = {
  name: z.string().min(1),
  path: z.array(point).min(2).optional().describe("a fixed polyline in mm in the path plane: it never follows a parameter (use path_planes)"),
  path_planes: z.array(corner).min(2).optional().describe(
    "the parametric path: corners in order, each the crossing of two named planes, e.g. [[\"Left\",\"Sill\"],[\"Left\",\"Head\"]," +
    "[\"Right\",\"Head\"],[\"Right\",\"Sill\"]]. Neighbouring corners share exactly one plane (the segment runs along it); each " +
    "segment is locked to its plane and each open end to its other plane, so the sweep follows them. A lock Revit can't make fails the op"),
  path_offsets: z.array(segmentOffset).optional().describe(
    "path_planes: one per segment (corners - 1). Positive is +x (plan: +x or +y) across a segment that runs along a vertical " +
    "plane, and up (plan: +y or +x) off one that runs along a horizontal plane; a mm offset is a locked dimension, a parameter a labelled one"),
  path_host: z.string().min(1).optional().describe(
    "path_planes: a reference plane parallel to the path plane that hosts the path sketch, so the sweep follows it (e.g. Frame Ext); otherwise the path sits at `at`"),
  path_plane: z.enum(VIEWS).default("plan").describe("plan: [x, y] at height `at`; front: [x, z] at y = `at`; right: [y, z] at x = `at`"),
  at: mm.default(0),
  profile: z.array(node).min(2).optional().describe("a closed profile in mm, local to the start of the path (x across, y up); nodes may be arcs or splines"),
  ...smoothing,
  profile_family: z.string().optional().describe("or a loaded profile family (FMC_Profile_*), loaded earlier with load_family"),
  profile_type: z.string().optional(),
  subcategory: z.string().optional(),
};

export const DATA_TYPES = ["Length", "Number", "Integer", "YesNo", "Text", "Material", "Area", "Volume", "Angle",
  "Voltage", "ApparentPower", "NumberOfPoles", "PipeSize", "Flow", "LoadClassification"] as const;
/** Part Type values a recipe may set (Revit's PartType, spaces as Revit's dialog shows them); the panel ones make a board. */
export const PART_TYPES = ["Normal", "Panelboard", "Switchboard", "Other Panel", "Transformer", "Equipment Switch", "Junction Box", "Switch"] as const;
export const PANEL_PART_TYPES: readonly string[] = ["Panelboard", "Switchboard", "Other Panel"];

export const CONNECTOR_PARAMS = ["Diameter", "Radius", "Width", "Height", "Voltage", "Number of Poles", "Apparent Load", "Power Factor",
  "Load Classification", "Pipe Flow", "Duct Flow"] as const;
export const GROUPS = ["Dimensions", "Constraints", "Data", "Text", "Materials", "IdentityData", "Graphics", "Electrical", "ElectricalLoads",
  "Mechanical", "Plumbing", "General"] as const;
export const REFERENCES = ["NotAReference", "WeakReference", "StrongReference", "Left", "CenterLeftRight", "Right", "Front", "CenterFrontBack",
  "Back", "Bottom", "CenterElevation", "Top"] as const;

/** QS03: a host plane, or a host plane and which of the component's references sits on it. */
const NESTED_REFS = ["Left", "CenterLeftRight", "Right", "Front", "CenterFrontBack", "Back", "Bottom", "CenterElevation", "Top"] as const;
const lockTo = z.union([z.string().min(1), z.object({ plane: z.string().min(1), ref: z.enum(NESTED_REFS),
  at: z.number().optional().describe("where that reference sits in the component, mm from its origin along its own axis (default 0)") })]);
export const lockPlane = (l: string | { plane: string } | undefined) => (typeof l === "string" ? l : l?.plane);

export const OP = z.discriminatedUnion("op", [
  ...B15_OPS, // B15: fmc_fam_dim, fmc_fam_visibility, fmc_fam_material, fmc_fam_category (ops_b15.ts)
  z.object({ op: z.literal("set_category"), name: z.string().min(1).describe("Revit category name, e.g. Generic Models, or OST_ name") }),
  z.object({ op: z.literal("set_family_params"), name: z.literal("family"), work_plane_based: z.boolean().optional(),
    always_vertical: z.boolean().optional(), shared: z.boolean().optional(), room_calculation_point: z.boolean().optional(),
    part_type: z.enum(PART_TYPES).optional().describe("Family Category and Parameters › Part Type (FAMILY_CONTENT_PART_TYPE). A board is Panelboard, " +
      "Switchboard or Other Panel: only then does Revit give it a Distribution System and accept it as a circuit's panel (STD-002 5.2)") }),
  z.object({ op: z.literal("add_ref_plane"), name: z.string().min(1), from: point, to: point,
    view: z.string().optional().describe("the view to draw in (default: Ref. Level). In plan, from/to are [x, y]; in an elevation (e.g. Front), [across, up], so level planes such as Head or Sill can be drawn"),
    is_reference: z.enum(REFERENCES).optional() }),
  z.object({ op: z.literal("add_family_param"), name: z.string().min(1), type: z.enum(DATA_TYPES), instance: z.boolean().default(false),
    group: z.enum(GROUPS).default("Dimensions") }),
  z.object({ op: z.literal("add_shared_param"), name: z.string().min(1), guid: z.string().min(1), instance: z.boolean().default(false),
    group: z.enum(GROUPS).default("Data") }),
  z.object({ op: z.literal("set_formula"), name: z.string().min(1).describe("the parameter"), formula: z.string() }),
  z.object({ op: z.literal("add_type"), name: z.string().min(1) }),
  z.object({ op: z.literal("set_type_value"), name: z.string().min(1).describe("<type>/<parameter>"), type: z.string().min(1),
    param: z.string().min(1), value: z.union([z.number(), z.string(), z.boolean()]).describe("Length and pipe size in mm, Angle in degrees, Voltage in V, apparent power in VA, flow in L/s") }),
  z.object({ op: z.literal("add_dimension"), name: z.string().min(1).describe("identity: usually the label, e.g. Width"),
    between: z.array(z.string().min(1)).length(2).describe("two reference planes by name"),
    view: z.string().optional(), label: z.string().optional().describe("a family parameter that drives the dimension"),
    offset: mm.default(300).describe("where the dimension line sits, mm from the first plane") }),
  z.object({ op: z.literal("extrusion"), name: z.string().min(1),
    rect: z.array(z.string().min(1)).length(4).optional().describe("left, right, front, back reference planes; each side is locked to its plane"),
    points: z.array(node).min(2).optional().describe("or a closed outline in mm (not locked); nodes may be arcs { to, through } or splines { to, spline }"),
    outline_planes: z.array(corner).min(3).optional().describe(
      "G011: or a closed outline whose corners are crossings of named planes, in order, e.g. [[\"Left\",\"Front\"],[\"Right\",\"Front\"],[\"Right\",\"Back\"]," +
      "[\"Notch\",\"Back\"],[\"Notch\",\"Mid\"],[\"Left\",\"Mid\"]]. The loop closes back to the first corner; neighbouring corners share exactly one " +
      "plane and each edge is locked to it, so an L, U or T outline follows its planes like rect does. A lock Revit can't make fails the op"),
    ...smoothing,
    start: mm.default(0), end: mm.default(1000), start_plane: z.string().optional().describe("a plane or level the bottom goes onto and is locked to (the start moves onto it first, F-064)"),
    end_plane: z.string().optional().describe("a level reference plane, or a level such as Upper Ref. Level, the top goes onto and is locked to (the end moves onto it first)"),
    view: z.string().optional(),
    sketch: z.enum(["plan", "front", "right"]).optional().describe("plan (default): points [x, y], depth up; front: [x, z], depth toward the viewer (-y); right: [y, z], depth along +x (F-059)") }),
  z.object({ op: z.literal("void_extrusion"), name: z.string().min(1),
    rect: z.array(z.string().min(1)).length(4).optional().describe("left, right, front, back reference planes; each side is locked to its plane"),
    points: z.array(node).min(2).optional().describe("or a closed outline in mm (not locked); nodes may be arcs { to, through } or splines { to, spline }"),
    outline_planes: z.array(corner).min(3).optional().describe(
      "G011: or a closed outline whose corners are crossings of named planes, in order, e.g. [[\"Left\",\"Front\"],[\"Right\",\"Front\"],[\"Right\",\"Back\"]," +
      "[\"Notch\",\"Back\"],[\"Notch\",\"Mid\"],[\"Left\",\"Mid\"]]. The loop closes back to the first corner; neighbouring corners share exactly one " +
      "plane and each edge is locked to it, so an L, U or T outline follows its planes like rect does. A lock Revit can't make fails the op"),
    ...smoothing,
    start: mm.default(0), end: mm.default(1000), start_plane: z.string().optional().describe("a plane or level the bottom goes onto and is locked to"),
    end_plane: z.string().optional().describe("a level reference plane, or a level, the top goes onto and is locked to"),
    view: z.string().optional(),
    sketch: z.enum(["plan", "front", "right"]).optional().describe("plan (default): points [x, y], depth up; front: [x, z], depth toward the viewer (-y); right: [y, z], depth along +x (F-059)") }),
  z.object({ op: z.literal("set_material_param"), name: z.string().min(1).describe("the solid"), param: z.string().min(1) }),
  z.object({ op: z.literal("add_connector"), name: z.string().min(1), domain: z.enum(["electrical", "pipe", "duct"]),
    system: z.string().min(1).describe("e.g. Domestic Cold Water, PowerUnBalanced, SupplyAir"), solid: z.string().min(1),
    side: z.enum(["left", "right", "front", "back", "top", "bottom"]).default("top"),
    flow: z.enum(["In", "Out", "Bidirectional"]).optional(), diameter: mm.positive().optional(), width: mm.positive().optional(), height: mm.positive().optional(),
    load_classification: z.string().min(1).optional().describe("electrical: the connector's Load Classification by name (one of the kit's Electrical_Settings " +
      "classes, e.g. Other for a board; made in the family by name if missing). The name only: demand factors stay the engineer's (rule 5)") }),
  z.object({ op: z.literal("link_connector_param"), name: z.string().min(1).describe("<connector>/<connector parameter>"),
    connector: z.string().min(1), connector_param: z.enum(CONNECTOR_PARAMS), param: z.string().min(1) }),
  z.object({ op: z.literal("set_visibility"), name: z.string().min(1).describe("the solid"), coarse: z.boolean().optional(), medium: z.boolean().optional(),
    fine: z.boolean().optional(), plan_rcp: z.boolean().optional(), front_back: z.boolean().optional(), left_right: z.boolean().optional() }),  // LOD 400 pack (Family Authoring Standard 1-3): object subcategories, swept/revolved/blended solids, symbolic lines,
  // face locks, equal dimensions, nested families.
  z.object({ op: z.literal("add_subcategory"), name: z.string().min(1).describe("e.g. Frame, Panel, Glass, Plan Swing, Elevation Swing, Clearance"),
    line_weight_projection: z.number().int().min(1).max(16).optional(), line_weight_cut: z.number().int().min(1).max(16).optional(),
    color: z.array(z.number().int().min(0).max(255)).length(3).optional().describe("[r, g, b] line colour: black or dark grey (FAM-044); the finish colour goes on the material"),
    material: z.string().optional().describe("an FMC_ material already in the family"),
    line_pattern: z.string().optional().describe("projection line pattern by name, e.g. Dash or Hidden (Solid for none); the closest pattern the family has is used, and a family with none like it keeps solid lines with a note"),
    keep_graphics: z.boolean().optional().describe("a deliberate exception to FAM-044's line colours and pens") }),
  z.object({ op: z.literal("set_subcategory"), name: z.string().min(1).describe("the solid or line set, by op name"),
    subcategory: z.string().min(1) }),
  z.object({ op: z.literal("sweep"), ...sweepShape }),
  z.object({ op: z.literal("void_sweep"), ...sweepShape }),
  z.object({ op: z.literal("revolution"), name: z.string().min(1),
    profile: z.array(node).min(2).optional().describe("closed profile as [r, z] in mm: distance from the axis, height; nodes may be arcs or splines (fixed: use profile_planes to follow parameters)"),
    profile_planes: z.array(corner).min(3).optional().describe(
      "G011: or the profile as a closed loop of plane crossings in the revolution's sketch plane (axis z: the front plane through the axis; " +
      "axis y and x: the level plane at the axis), e.g. [[\"Axis\",\"Knob Base\"],[\"Knob Radius\",\"Knob Base\"],[\"Knob Radius\",\"Knob Top\"],[\"Axis\",\"Knob Top\"]]. " +
      "Each edge is locked to the plane its corners share, so a radius plane labelled with a parameter makes the curved part follow the type (L001-F20)"),
    axis_planes: z.array(z.string().min(1)).length(2).optional().describe(
      "G011: the two named planes whose crossing the axis runs along, so the axis follows them: axis z [left/right plane, front/back plane]; " +
      "axis y [left/right plane, level plane]; axis x [front/back plane, level plane]. The sketch is hosted on the second plane and the axis line is locked to the first"),
    ...smoothing,
    axis_at: point.default([0, 0]).describe("axis z: [x, y] in plan; axis y: [x, z]; axis x: [y, z] (mm); with axis_planes, where the planes cross now"),
    axis: z.enum(["z", "y", "x"]).optional().describe("z (default, vertical); y: faces the viewer, profile [r, depth toward -y]; x: profile [r, depth along +x] (knobs, ports, nozzles, LEDs)"),
    start_deg: z.number().default(0), end_deg: z.number().default(360), subcategory: z.string().optional() }),
  z.object({ op: z.literal("blend"), name: z.string().min(1),
    base: z.array(node).min(2).describe("closed base outline in plan, mm (arcs and splines allowed)"), top: z.array(node).min(2).describe("closed top outline in plan, mm"),
    ...smoothing,
    start: mm.default(0), end: mm.default(1000), subcategory: z.string().optional() }),
  // FE-02 (fmc_fam_form): a swept blend, solid or void: a straight path from one profile to another (Revit NewSweptBlend).
  z.object({ op: z.literal("swept_blend"), ...sweptBlendShape }),
  z.object({ op: z.literal("void_swept_blend"), ...sweptBlendShape }),
  // FE-03 (fmc_fam_2d): filled and masking regions, view-specific, in the view's plane (Revit FilledRegion).
  z.object({ op: z.literal("filled_region"), ...regionShape,
    region_type: z.string().optional().describe("a FilledRegionType in the family by name (default: the first one)") }),
  z.object({ op: z.literal("masking_region"), ...regionShape }),
  // FE-03 / FE-05: detail lines in one view (annotation, tag and title block families draw with these).
  z.object({ op: z.literal("detail_lines"), name: z.string().min(1).describe("one name for the set"),
    view: z.enum(VIEWS_2D).default("plan"), points: z.array(point).min(2).describe("a polyline in the view's plane, mm"),
    closed: z.boolean().optional().describe("join the last point to the first"),
    line_style: z.string().optional().describe("a line style (subcategory of Lines) by name") }),
  // FE-05: a text note in an annotation, tag or title block family (Revit TextNote).
  z.object({ op: z.literal("text_note"), name: z.string().min(1), view: z.enum(VIEWS_2D).default("annotation"),
    text: z.string().min(1).max(500), at: point.describe("the text's origin, mm in the view's plane"),
    text_type: z.string().optional().describe("a TextNoteType by name (default: the family's default)") }),
  // FE-03 (fmc_fam_2d, builder16): model lines and model text in a family, with detail-level and view visibility
  // (Revit FamilyElementVisibility, Model). They show in every view the flags allow, unlike detail lines and regions.
  z.object({ op: z.literal("model_lines"), name: z.string().min(1).describe("one name for the set"),
    plane: z.enum(VIEWS).default("plan").describe("plan: [x, y] at height `at`; front: [x, z] at y = `at`; right: [y, z] at x = `at`"),
    at: mm.default(0), points: z.array(point).min(2).describe("a polyline in the plane, mm (fixed: it doesn't follow parameters)"),
    closed: z.boolean().optional().describe("join the last point to the first"),
    subcategory: z.string().min(1).optional().describe("a subcategory of the family category (add_subcategory makes it; FAM-044 pens and colours)"),
    ...modelVisibility }),
  z.object({ op: z.literal("model_text"), name: z.string().min(1), text: z.string().min(1).max(200),
    plane: z.enum(VIEWS).default("front"), at: mm.default(0), point: point.optional().describe("the text's origin in the plane, mm (default [0, 0])"),
    depth_mm: z.number().positive().max(1000).default(10), align: z.enum(["left", "center", "right"]).default("left"),
    type_name: z.string().optional().describe("a model text type by name (default: the first one)"),
    subcategory: z.string().min(1).optional(), ...modelVisibility }),
  // FE-04 (fmc_fam_light): the light source of a lighting fixture family (Revit LightFamily), from the kit hand script
  // docs/handoff/kisic_gap_scripts/revit/16_family_light_source.cs.
  z.object({ op: z.literal("light_source"), name: z.string().min(1).describe("identity, e.g. Light source"),
    shape: z.enum(["point", "line", "rectangle", "circle"]).default("point"),
    distribution: z.enum(["spherical", "hemispherical", "spot"]).default("hemispherical"),
    lumens: z.number().positive().optional().describe("initial flux for every type, lm"),
    lumens_by_type: z.record(z.number().positive()).optional().describe("type name (or its start) → lm; wins over lumens"),
    kelvin: z.number().min(1800).max(20000).default(3000).describe("initial colour temperature, K (Revit takes 1800 to 20000)"),
    beam_deg: z.number().min(1).max(179).optional().describe("spot: beam angle"), field_deg: z.number().min(1).max(179).optional().describe("spot: field angle"),
    source_z_mm: z.number().optional().describe("where the source sits, mm above the family origin") }),
  z.object({ op: z.literal("symbolic_lines"), name: z.string().min(1).describe("one name for the set, e.g. Swing plan"),
    view: z.enum(VIEWS).default("plan").describe("plan lines show in plan views; front in front/back elevations; right in side elevations"),
    at: mm.default(0),
    points: z.array(point).min(2).optional().describe("a polyline in the view's plane, mm (fixed: it doesn't follow parameters)"),
    lines: z.array(z.object({ from: end, to: end })).min(1).optional()
      .describe("parametric lines: each end is [x, y] in mm or {planes: [a, b]}; an end on planes is locked to them and a line whose ends share a plane is locked to it, so plan swings and fold symbols follow Width and the leaf planes"),
    arc: z.object({ center: end, radius: mm.positive().describe("mm, as drawn"),
      radius_param: z.string().optional().describe("a Length parameter that drives the radius (a radial dimension labelled with it), e.g. Leaf Width"),
      start_deg: z.number(), end_deg: z.number() }).optional()
      .describe("or an arc, e.g. a door swing; its center can be {planes: [a, b]} (locked there)"),
    show_if: z.string().optional().describe("a Yes/No formula: the lines show only when it is true, e.g. Leaf Count > 1"),
    repeat: z.object({ count_param: z.string().min(1).describe("an Integer parameter, e.g. Leaf Count"),
      max: z.number().int().min(2).max(12).describe("how many sets are drawn; the ones above the count are hidden") }).optional()
      .describe("per-leaf repeats: the set is drawn for k = 1..max with {k} in plane names replaced by k, and set k shows when count_param > k - 1"),
    subcategory: z.string().min(1).describe("Plan Swing, Elevation Swing, Hidden Lines…"), ...visibility }),
  z.object({ op: z.literal("name_template_plane"), name: z.string().min(1).describe("the name to give it"),
    axis: z.enum(["x", "y", "z"]).describe("the axis the plane is square to: x for a plane across Left/Right, z for a level plane"),
    at_mm: z.number().describe("where it is along that axis, mm"), tolerance_mm: z.number().positive().optional() }),
  z.object({ op: z.literal("skeleton"), name: z.string().min(1),
    width: z.object({ param: z.string().min(1), mm: z.number().positive() }), depth: z.object({ param: z.string().min(1), mm: z.number().positive() }),
    height: z.object({ param: z.string().min(1), mm: z.number().positive() }),
    mounting: z.object({ param: z.string().min(1), mm: z.number().min(0) }).optional().describe("an instance height of the bottom above the base"),
    base: z.string().optional().describe("the level plane height starts from (default Ref. Level)"),
    planes: z.object({ left: z.string(), right: z.string(), front: z.string(), back: z.string(), bottom: z.string(), top: z.string() }).partial().optional(),
    type: z.string().optional().describe("the type the default size goes to") }),
  z.object({ op: z.literal("lock_face"), name: z.string().min(1).describe("<solid>/<plane>"), solid: z.string().min(1), plane: z.string().min(1),
    view: z.enum(VIEWS).default("plan").describe("plan for vertical planes, front for level planes") }),
  z.object({ op: z.literal("add_eq_dimension"), name: z.string().min(1), planes: z.array(z.string().min(1)).min(3)
    .describe("three or more reference planes in order, e.g. Left, Center (Left/Right), Right"),
    view: z.string().optional(), offset: mm.default(600) }),
  z.object({ op: z.literal("load_family"), name: z.string().min(1).describe("the family name once loaded"),
    path: z.string().min(1).describe("an .rfa relative to the kit's family staging root (e.g. _Profiles\\FMC_Profile_Architrave_Contemporary.rfa), " +
      "found there, in 04_Families or a library root on this PC; an absolute path must be inside those roots"),
    shared: z.boolean().optional().describe("true for a shared nested family (handles, hinges, locks) that schedules on its own: the load checks the family is shared") }),
  z.object({ op: z.literal("place_nested"), name: z.string().min(1), family: z.string().min(1), type: z.string().min(1),
    at: point3.default([0, 0, 0]), rotate_deg: z.number().default(0),
    params: z.record(z.string()).default({}).describe("nested instance parameter → this family's parameter (associated)"),
    // QS03: a component rides the host's planes. Its own Center (Left/Right), Center (Front/Back) and bottom (a plane
    // marked Bottom in the component) are moved onto these host planes and locked, so it moves with the host's sizes.
    lock: z.object({ x: lockTo.optional().describe("host plane for the component's Center (Left/Right), or { plane, ref: Left | Right }"),
      y: lockTo.optional().describe("host plane for its Center (Front/Back), or { plane, ref: Front | Back }"),
      z: lockTo.optional().describe("host plane or level for its Bottom, or { plane, ref: CenterElevation | Top }") }).optional() }),
  // Profiles, switches and kit materials (FAM-040): profile families drawn as data, a Yes/No parameter that shows or
  // hides a solid, and materials made from the kit's library with their textures.
  z.object({ op: z.literal("profile_lines"), name: z.string().min(1).describe("one name for the loop"),
    start: point.describe("[x, y] in mm in the profile family's Ref. Level plan: x across, y up"),
    segments: z.array(z.object({ to: point, through: point.optional().describe("a point on the arc: the segment is a 3-point arc") }))
      .min(1).describe("each segment runs from the previous point to `to`; the last `to` must equal start (a closed loop)"),
    subcategory: z.string().optional() }),
  z.object({ op: z.literal("import_part"), name: z.string().min(1).describe("the new form's name (set_subcategory etc. use it)"),
    file: z.string().min(1).describe("a closed-solid .3dm under a _Rhino staging folder (fmc_rhino export_parts)"),
    size_mm: z.array(z.number()).length(3).optional().describe("the part's size Rhino reported: Revit refuses a part that arrives another size (units)"),
    material: z.string().optional().describe("F-068: the source solid's kit material, set on the form itself (already added with add_material)") }),
  z.object({ op: z.literal("set_visible_param"), name: z.string().min(1).describe("<solid>/Visible"), solid: z.string().min(1),
    param: z.string().min(1).describe("a Yes/No family parameter, e.g. one with a formula such as FMC_Design_Movement = 7") }),
  z.object({ op: z.literal("add_material"), name: z.string().min(1).describe("an FMC_ material in the kit's 07_Materials\\FMC_Materials.json"),
    param: z.string().optional().describe("a Material family parameter whose value becomes this material in every type") }),
  // Recipe ops from the Ogala field review (run 9): arrays tied to a count, template clean-up, the default size first.
  z.object({ op: z.literal("array"), name: z.string().min(1).describe("the array, e.g. Louvre blades"),
    solid: z.string().min(1).describe("the solid to repeat (by op name); it is member 1"),
    direction: z.enum(["x", "y", "z"]).describe("x across, y front/back, z up"),
    count_param: z.string().min(1).describe("an Integer family parameter: how many show"),
    mode: z.enum(["copies", "linear"]).default("copies")
      .describe("copies (default, reliable): max - 1 copies at spacing_mm named \"<solid> #k\", member k shows when count_param > k - 1; linear: Revit's LinearArray with its count labelled count_param (to be confirmed in Revit)"),
    max: z.number().int().min(2).max(50).default(12).describe("copies: how many members are made (the most the count can show)"),
    spacing_mm: mm.optional().describe("the step between members in mm (negative goes the other way)"),
    spacing_param: z.string().optional().describe("linear only: a Length parameter that drives the step"),
    between: z.array(z.string().min(1)).length(2).optional()
      .describe("linear only: [first, last] reference planes; the members spread between them (the solid lies on the first)") }),
  z.object({ op: z.literal("delete_template_element"), name: z.string().min(1).describe("what goes, e.g. Template frame"),
    kind: z.enum(["solid", "void", "symbolic_line", "model_line", "detail_line", "nested_family", "opening", "any"]).default("any"),
    category: z.string().optional().describe("the element's category, e.g. Doors or OST_Doors"),
    subcategory: z.string().optional().describe("e.g. Frame/Mullion, Panel, Plan Swing, Elevation Swing"),
    element_name: z.string().optional().describe("the element's name in Revit (Extrusion, a nested family's name)"),
    max: z.number().int().min(1).max(50).default(10).describe("refuse when more than this match") }),
  z.object({ op: z.literal("set_default_size"), name: z.string().min(1).describe("identity, e.g. Default size"),
    type: z.string().optional().describe("the type to make current (made when missing); default: the template's current type"),
    values: z.record(mm.positive()).describe("Length parameter → mm, e.g. { \"Width\": 900, \"Height\": 2100 }") }),
  // N064 (fmc/recipelang.ts): the recipe-language ops the generator recipe (6 Nov repair) is written in.
  z.object({ op: z.literal("set_line_weight"), name: z.string().min(1).describe("the subcategory (made earlier or in the file)"),
    projection: z.number().int().min(1).max(16).optional().describe("projection pen; FAM-044: outlines and the Coarse envelope 3, detail edges 2, clearance and hidden 1"),
    cut: z.number().int().min(1).max(16).optional().describe("cut pen; FAM-044: 4 (1 for clearance and hidden)"),
    color: z.array(z.number().int().min(0).max(255)).length(3).optional().describe("[r, g, b] line colour: black or dark grey (FAM-044)"),
    keep_graphics: z.boolean().optional().describe("a deliberate exception to FAM-044") }),
  z.object({ op: z.literal("envelope"), name: z.string().min(1).describe("the box's name, e.g. Coarse Envelope"),
    rect: z.array(z.string().min(1)).length(4).describe("left, right, front, back reference planes"),
    start: mm.default(0), end: mm.default(1000), start_plane: z.string().optional(), end_plane: z.string().optional(),
    subcategory: z.string().optional().describe("default Coarse Envelope"),
    tolerance_mm: z.number().min(0).default(15).describe("how far a body part may reach past the box (rails, handles)") }),
  z.object({ op: z.literal("visibility_tier"), name: z.string().min(1).describe("identity, e.g. Body tier"),
    solids: z.array(z.string().min(1)).min(1),
    tier: z.enum(["envelope", "clearance", "body", "medium", "fine", "all"]).optional()
      .describe("envelope: Coarse only; clearance: Coarse and Medium; body: Medium and Fine; medium: Medium only (under twins); fine: Fine only; all"),
    coarse: z.boolean().optional(), medium: z.boolean().optional(), fine: z.boolean().optional() }),
  // Owner, 17 Oct: the product picture as Revit's built-in Type Image (Type Properties, schedules, legends).
  z.object({ op: z.literal("set_type_image"), name: z.string().min(1).describe("identity, e.g. Type image"),
    path: z.string().min(1).describe("a .png or .jpg in the kit's families folder, e.g. 04_Families\\_Staging\\<Role>\\_Images\\<family>.png"),
    type: z.string().optional().describe("one type; default: every type") }),
  // Family editor tools (fmc_fam_param, fmc_fam_type, fmc_fam_ref; Plugin Bot 28 Nov, Emlyn 13:35 EAT): lifecycle ops on a
  // family already built. param_remove, type_delete and plane_delete are person-gated (FAM_DELETE_OPS): a dry run gives
  // the plan and a confirm token; the real run waits for a person's approval in the pane (fmc/famedit.ts).
  z.object({ op: z.literal("param_rename"), name: z.string().min(1).describe("the family parameter's current name"),
    new_name: z.string().min(1).describe("its new name (a kit shared parameter can't be renamed: its name comes from the dictionary)") }),
  z.object({ op: z.literal("param_regroup"), name: z.string().min(1), group: z.enum(GROUPS).describe("the Properties group it shows under") }),
  z.object({ op: z.literal("param_set_reporting"), name: z.string().min(1), on: z.boolean().describe("true: a reporting parameter (reads a dimension); false: a driving one") }),
  z.object({ op: z.literal("param_set_formula"), name: z.string().min(1).describe("the parameter"),
    formula: z.string().nullable().describe("the formula, or null (or \"\") to clear it") }),
  z.object({ op: z.literal("param_remove"), name: z.string().min(1).describe("the family parameter to remove (person-gated)") }),
  z.object({ op: z.literal("type_rename"), name: z.string().min(1).describe("the type's current name"), new_name: z.string().min(1) }),
  z.object({ op: z.literal("type_flex_matrix"), name: z.string().default("flex matrix"),
    params: z.array(z.string().min(1)).min(1).max(8).describe("the parameters to flex in every type"),
    ranges: z.record(z.object({ low: z.number(), high: z.number(), steps: z.number().int().min(2).max(6).default(3) }))
      .describe("per parameter: low and high (Length in mm, Angle in degrees, numbers as they are) and how many values from low to high (default 3)"),
    types: z.array(z.string().min(1)).optional().describe("only these types (default: every type)") }),
  z.object({ op: z.literal("type_delete"), name: z.string().min(1).describe("the type to delete (person-gated; never the last type)") }),
  z.object({ op: z.literal("plane_rename"), name: z.string().default("").describe("the plane's name, or leave out and give id"),
    id: z.number().int().positive().optional().describe("the plane's element id (fmc_fam_ref list shows it)"), new_name: z.string().min(1) }),
  z.object({ op: z.literal("plane_move"), name: z.string().default(""), id: z.number().int().positive().optional(),
    offset_mm: z.number().finite().describe("how far to move it along its own normal, mm (minus for the other way)") }),
  z.object({ op: z.literal("plane_delete"), name: z.string().default(""), id: z.number().int().positive().optional()
    .describe("the plane to delete (person-gated): never Center (Left/Right), Center (Front/Back) or a plane that defines the origin") }),
]);

/** The ops that delete something from the family: a dry run shows the plan and a token; only a person's approval runs them. */
export const FAM_DELETE_OPS: ReadonlySet<string> = new Set(["param_remove", "type_delete", "plane_delete"]);
/** The template planes that hold the family's origin: never renamed, moved or deleted by a tool. */
export const ORIGIN_PLANES: readonly string[] = ["Center (Left/Right)", "Center (Front/Back)", "Ref. Level"];
/** A plane op's identity: its name, or #id. */
export const planeKey = (o: { name?: string; id?: number }) => (o.name ?? "").trim() || (o.id !== undefined ? `#${o.id}` : "");
export type Op = z.infer<typeof OP>;
export const OPS = z.array(OP).min(1).max(500);

type SkeletonOp = Extract<Op, { op: "skeleton" }>;

/**
 * F-062 #3: a skeleton op becomes the ops it stands for: Width, Depth and Height parameters, the default size first
 * (F-026), Left/Right and Front/Back planes with labelled dimensions and an equality about the centre planes, a Top
 * plane (and a Bottom one at an instance mounting height), each labelled. Every other op passes through.
 */
export function expandSkeletons<T extends { op: string }>(ops: T[]): T[] {
  // and every outline cleaned, a traced one smoothed (fmc/curves.ts), before it's checked or built
  // and the recipe-language ops (envelope, visibility_tier) as the ops they stand for (N064, fmc/recipelang.ts)
  return smoothOps(expandLanguage(ops.flatMap((o) => (o.op === "skeleton" ? (skeletonOps(o as unknown as SkeletonOp) as unknown as T[]) : [o]))));
}

function skeletonOps(s: SkeletonOp): Array<Record<string, unknown>> {
  const n = { left: "Left", right: "Right", front: "Front", back: "Back", bottom: "Bottom", top: "Top", ...(s.planes ?? {}) };
  const base = s.base ?? "Ref. Level";
  const w = s.width.mm / 2, d = s.depth.mm / 2, m = s.mounting?.mm ?? 0, h = s.height.mm;
  const far = 3000;
  const out: Array<Record<string, unknown>> = [];
  for (const p of [s.width, s.depth, s.height]) out.push({ op: "add_family_param", name: p.param, type: "Length", instance: false, group: "Dimensions" });
  if (s.mounting) out.push({ op: "add_family_param", name: s.mounting.param, type: "Length", instance: true, group: "Dimensions" });
  out.push({ op: "set_default_size", name: `${s.name} size`, values: { [s.width.param]: s.width.mm, [s.depth.param]: s.depth.mm, [s.height.param]: s.height.mm },
    ...(s.type ? { type: s.type } : {}) });
  out.push({ op: "add_ref_plane", name: n.left, from: [-w, -far], to: [-w, far] }, { op: "add_ref_plane", name: n.right, from: [w, -far], to: [w, far] },
    { op: "add_ref_plane", name: n.front, from: [-far, -d], to: [far, -d] }, { op: "add_ref_plane", name: n.back, from: [-far, d], to: [far, d] });
  out.push({ op: "add_dimension", name: s.width.param, between: [n.left, n.right], label: s.width.param, offset: 300 },
    { op: "add_eq_dimension", name: `${s.name} EQ width`, planes: [n.left, "Center (Left/Right)", n.right], offset: 600 },
    { op: "add_dimension", name: s.depth.param, between: [n.front, n.back], label: s.depth.param, offset: 300 },
    { op: "add_eq_dimension", name: `${s.name} EQ depth`, planes: [n.front, "Center (Front/Back)", n.back], offset: 600 });
  let bottom = base;
  if (s.mounting) {
    out.push({ op: "add_ref_plane", name: n.bottom, from: [-far, m], to: [far, m], view: "Front" },
      { op: "add_dimension", name: s.mounting.param, between: [base, n.bottom], label: s.mounting.param, view: "Front", offset: 300 });
    bottom = n.bottom;
  }
  out.push({ op: "add_ref_plane", name: n.top, from: [-far, m + h], to: [far, m + h], view: "Front" },
    { op: "add_dimension", name: s.height.param, between: [bottom, n.top], label: s.height.param, view: "Front", offset: 300 });
  return out;
}

// ---- profile loops ----------------------------------------------------------------------------------------------------

type P2 = [number, number];
const TOL = 0.01; // mm: closer than this is the same point
const dist = (a: P2, b: P2) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const cross = (o: P2, a: P2, b: P2) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

/**
 * A profile loop Revit accepts: closed (the last point is the start, within 0.01 mm), no zero-length segment, no arc
 * whose three points are in a line, no crossing or touching of itself, and some area. Arcs are checked as 16 short
 * pieces, which is close enough to catch a loop that crosses itself.
 */
export function profileLoopProblems(start: number[], segments: Array<{ to: number[]; through?: number[] }>): string[] {
  const p: string[] = [];
  const flat: P2[] = [[start[0], start[1]]];
  let from: P2 = [start[0], start[1]];
  segments.forEach((s, k) => {
    const to: P2 = [s.to[0], s.to[1]];
    if (dist(from, to) < TOL) p.push(`segment ${k + 1} has no length`);
    if (s.through) {
      const m: P2 = [s.through[0], s.through[1]];
      const pts = dist(from, m) < TOL || dist(m, to) < TOL ? null : arcPoints(from, m, to);
      if (!pts) p.push(`segment ${k + 1}: the arc's through point is on its ends or in line with them (use a line, or move the point)`);
      else flat.push(...pts);
    } else flat.push(to);
    from = to;
  });
  if (dist(from, [start[0], start[1]]) >= TOL) {
    p.push(`the loop isn't closed: it ends at [${from.join(", ")}], not at the start [${start.join(", ")}]`);
    return p;
  }
  if (p.length) return p;
  flat.pop(); // the last point is the start again
  const n = flat.length;
  for (let i = 0; i < n && p.length === 0; i++)
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // neighbours across the start
      if (segmentsMeet(flat[i], flat[(i + 1) % n], flat[j], flat[(j + 1) % n])) { p.push("the loop crosses or touches itself"); break; }
    }
  if (p.length) return p;
  let area = 0;
  for (let i = 0; i < n; i++) { const a = flat[i], b = flat[(i + 1) % n]; area += a[0] * b[1] - b[0] * a[1]; }
  if (n < 3 || Math.abs(area) / 2 < 1e-6) p.push("the loop encloses no area");
  return p;
}

// ---- parametric sweep paths -------------------------------------------------------------------------------------------

type SweepOp = Extract<Op, { op: "sweep" | "void_sweep" }>;

/**
 * path_planes: neighbouring corners share exactly one plane (the one the segment runs along), a corner names two
 * different planes, path_offsets has one entry per segment, two segments in a row along the same plane keep the same
 * offset, and a parameter offset is a Length parameter.
 */
export function pathPlaneProblems(o: SweepOp, params: Set<string>, paramTypes: Map<string, string>): string[] {
  const p: string[] = [];
  const c = o.path_planes ?? [];
  const label = (k: number) => `[${c[k].join(", ")}]`;
  c.forEach((pair, k) => { if (pair[0] === pair[1]) p.push(`corner ${k + 1} ${label(k)} names one plane twice`); });
  const along = runningPlanes(c);
  along.forEach((pl, k) => {
    if (pl === null) p.push(`segment ${k + 1} from ${label(k)} to ${label(k + 1)} doesn't run along one plane: neighbouring corners share exactly one plane`);
  });
  const offs = o.path_offsets;
  if (offs) {
    if (offs.length !== c.length - 1) p.push(`path_offsets has ${offs.length} entries for ${c.length - 1} segments (one per segment)`);
    offs.forEach((x, k) => {
      if (typeof x !== "string") return;
      const name = x.replace(/^-/, "").trim();
      if (!params.has(name)) p.push(`segment ${k + 1}'s offset parameter "${name}" isn't added earlier in this batch (it may exist in the file: then it's fine)`);
      else if (paramTypes.has(name) && paramTypes.get(name) !== "Length") p.push(`segment ${k + 1}'s offset "${name}" is ${paramTypes.get(name)}: an offset takes a Length parameter`);
    });
    for (let k = 1; k < along.length; k++)
      if (along[k] !== null && along[k] === along[k - 1] && String(offs[k] ?? 0) !== String(offs[k - 1] ?? 0))
        p.push(`segments ${k} and ${k + 1} both run along ${along[k]} with different offsets: they can't meet`);
  }
  return p;
}

/**
 * G011: a closed loop of plane crossings (extrusion outline_planes, revolution profile_planes). The loop closes back to
 * the first corner (a repeat of it at the end is allowed). Each corner names two different planes; neighbouring corners,
 * the last and first included, share exactly one plane (the edge runs along it); two edges in a row along the same
 * plane are one edge; and a loop needs three edges or more. Returns the problems and the plane each edge runs along.
 */
export function planeLoopProblems(corners: string[][]): { problems: string[]; along: Array<string | null> } {
  const p: string[] = [];
  let c = corners;
  if (c.length > 1 && new Set(c[0]).size === 2 && c[0].every((x) => c[c.length - 1].includes(x)) && c[c.length - 1].every((x) => c[0].includes(x))) c = c.slice(0, -1);
  const label = (k: number) => `[${c[k].join(", ")}]`;
  c.forEach((pair, k) => { if (pair[0] === pair[1]) p.push(`corner ${k + 1} ${label(k)} names one plane twice`); });
  const along = runningPlanes([...c, c[0]]);
  if (c.length < 3) p.push(`a closed loop needs three corners or more (found ${c.length})`);
  along.forEach((pl, k) => {
    const next = (k + 1) % c.length;
    if (pl === null) p.push(`edge ${k + 1} from ${label(k)} to ${label(next)} doesn't run along one plane: neighbouring corners share exactly one plane`);
  });
  for (let k = 0; k < along.length; k++) {
    const next = (k + 1) % along.length;
    if (along[k] !== null && along[k] === along[next] && along.length > 1) p.push(`edges ${k + 1} and ${next + 1} both run along ${along[k]}: drop corner ${next + 1} ${label(next)} (it sits in the middle of one edge)`);
  }
  return { problems: p, along };
}

/** The plane each segment of a path_planes path runs along (the one plane its two corners share), or null. */
export function runningPlanes(corners: string[][]): Array<string | null> {
  const out: Array<string | null> = [];
  for (let k = 0; k + 1 < corners.length; k++) {
    const shared = corners[k].filter((x) => corners[k + 1].includes(x));
    out.push(shared.length === 1 ? shared[0] : null);
  }
  return out;
}

const isAbsolutePath = (p: string) => /^[A-Za-z]:\\/.test(p) || p.startsWith("\\");
const relativeHint = (file: string) => {
  const parts = file.split("\\").filter(Boolean);
  const i = parts.findIndex((s) => /^_Profiles$/i.test(s));
  return i >= 0 ? parts.slice(i).join("\\") : parts[parts.length - 1];
};

/**
 * A load_family path as Revit gets it: a relative path is joined to the first root that holds the file (the family
 * staging root, then 04_Families, then the library roots), or to the staging root when none does (Revit then says
 * "No file …" naming the full path). An absolute path is passed on as it is.
 */
export function resolveFamilyPath(file: string, roots: string[], exists: (f: string) => boolean): { path: string; found: boolean; root: string } {
  const f = file.replace(/\//g, "\\");
  if (isAbsolutePath(f) || !roots.length) return { path: f, found: exists(f), root: "" };
  for (const r of roots) {
    const full = path.win32.join(r, f);
    if (exists(full)) return { path: full, found: true, root: r };
  }
  return { path: path.win32.join(roots[0], f), found: false, root: roots[0] };
}

/** Every load_family op with its path resolved; notes for the ones not found on this PC. */
export function resolveFamilyPaths<T extends { op: string; name: string }>(ops: T[], roots: string[], exists: (f: string) => boolean): { ops: T[]; notes: string[] } {
  const notes: string[] = [];
  const out = ops.map((o) => {
    const given = (o as { path?: unknown }).path;
    if (o.op !== "load_family" || typeof given !== "string" || !given) return o;
    const r = resolveFamilyPath(given, roots, exists);
    if (!r.found) notes.push(`load_family ${o.name}: ${r.path} isn't on this PC${isAbsolutePath(given.replace(/\//g, "\\")) ? "" : ` (looked in ${roots.join(", ")})`}: build the profile first`);
    return r.path === given ? o : { ...o, path: r.path };
  });
  return { ops: out, notes };
}

/** The family roots a relative load_family path is read against, in order: staging root, 04_Families, library roots. */
export function familyRoots(stagingRoot: string, libraryRoots: string[] = []): string[] {
  const s = stagingRoot.replace(/[\\/]+$/, "");
  const all = [s, path.win32.dirname(s), ...libraryRoots.filter((r) => !r.includes("*")).map((r) => r.replace(/[\\/]+$/, ""))];
  return [...new Set(all.filter(Boolean))];
}

export interface OpsCheckOptions {
  /** The guard's library roots: an absolute load_family path may also sit in one of these. */
  libraryRoots?: string[];
  /** The template's own planes (recipe check and build): a path_planes plane that is neither made earlier nor one of these is an error. */
  templatePlanes?: string[];
  /** The recipe's template (recipe check and build): a parameter a type sets must be added or one the template has (F-064). */
  template?: string;
}
/** Marks a problem that is passed on as a note, not an error. */
export const WARNING = "warning:";
/** The size parameters a door or window template ships (they exist in the file before any op). */
const TEMPLATE_SIZE_PARAMS = new Set(["Width", "Height"]);
const SIZE_PARAMS = TEMPLATE_SIZE_PARAMS;
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

const sharedType = (datatype: string) => (/^YESNO$/i.test(datatype) ? "YesNo" : /^MATERIAL$/i.test(datatype) ? "Material" : datatype);

/**
 * Checks the batch as a whole: unique names per op kind, shared parameters from the dictionary, references made earlier.
 * materials is the kit's material library: null when it isn't readable (add_material is then refused), left out when
 * the caller has no kit (tests), and add_material isn't checked against it.
 */
export function opsProblems(ops: Op[], dictionary: Map<string, SpParam> | null, familiesRoot?: string, materials?: MaterialDb | null,
  opts: OpsCheckOptions = {}): string[] {
  const written = ops;
  // N064: a later set_line_weight is what the subcategory ends with, so FAM-044 is judged on that (the repair path)
  ops = withLineWeights(expandSkeletons(ops));
  const p: string[] = [...languageProblems(written as Array<Record<string, any>>)];
  const seen = new Set<string>();
  const paramTypes = new Map<string, string>();
  const solids = new Set<string>(), connectors = new Set<string>(), subcats = new Set<string>(), lines = new Set<string>(), families = new Set<string>(), nested = new Set<string>();
  const mayExist = (what: string, n: string) => `reference to ${what} "${n}" that isn't made earlier in this batch (it may exist in the file: then it's fine)`;
  const params = new Set<string>(), types = new Set<string>(), planes = new Set<string>(["Center (Left/Right)", "Center (Front/Back)", "Ref. Level"]);
  const removedParams = new Set<string>(), deletedTypes = new Set<string>(), deletedPlanes = new Set<string>();
  const typedParam = (want: string) => (n: string, at: string) => {
    if (!params.has(n) && !TEMPLATE_SIZE_PARAMS.has(n)) p.push(`${at}: ${mayExist("parameter", n)}`);
    else if (paramTypes.has(n) && paramTypes.get(n) !== want) p.push(`${at}: "${n}" is ${paramTypes.get(n)}, not ${want}`);
  };
  const integerParam = typedParam("Integer"), lengthParam = typedParam("Length");
  const solidAt = new Map<string, number>();
  const SOLID_OPS = new Set(["extrusion", "void_extrusion", "sweep", "void_sweep", "revolution", "blend", "import_part", "swept_blend", "void_swept_blend"]);
  let category: string | null = null;
  ops.forEach((o, i) => {
    const ident = o.op.startsWith("plane_") ? planeKey(o as { name?: string; id?: number }) : o.name;
    const at = `op ${i + 1} (${o.op} ${ident})`;
    const key = `${o.op}|${ident.toLowerCase()}`;
    if (seen.has(key)) p.push(`${at}: the same ${o.op} name twice in one batch`);
    seen.add(key);
    // F-064: two solids with one name (an extrusion and a sweep, say) fail half way through a build
    if (SOLID_OPS.has(o.op)) {
      const before = solidAt.get(o.name.toLowerCase());
      if (before !== undefined && ops[before].op !== o.op) p.push(`${at}: solid name "${o.name}" is already used by op ${before + 1} (${ops[before].op}): give each solid its own name`);
      solidAt.set(o.name.toLowerCase(), i);
    }
    switch (o.op) {
      case "add_shared_param": {
        // the parameter is added either way, so later ops that use it aren't reported as unknown
        if (!dictionary) { p.push(`${at}: the kit's shared parameter file isn't readable`); params.add(o.name); break; }
        const d = [...dictionary.values()].find((x) => x.guid.toLowerCase() === o.guid.toLowerCase());
        if (!d) p.push(`${at}: GUID ${o.guid} isn't in FMC_SharedParameters.txt (shared parameters come only from the dictionary)`);
        else if (d.name !== o.name) p.push(`${at}: the dictionary names ${o.guid} "${d.name}", not "${o.name}"`);
        if (d) paramTypes.set(o.name, sharedType(d.datatype));
        params.add(o.name);
        break;
      }
      case "add_family_param":
        if (dictionary && [...dictionary.values()].some((x) => x.name === o.name))
          p.push(`${at}: "${o.name}" is a kit shared parameter: add it with add_shared_param and its GUID`);
        paramTypes.set(o.name, o.type);
        params.add(o.name);
        break;
      case "profile_lines":
        for (const x of profileLoopProblems(o.start, o.segments)) p.push(`${at}: ${x}`);
        if (o.subcategory && !subcats.has(o.subcategory)) p.push(`${at}: ${mayExist("subcategory", o.subcategory)}`);
        lines.add(o.name);
        break;
      case "import_part":
        if (!/\\_Rhino\\/i.test(o.file) || !/\.3dm$/i.test(o.file)) p.push(`${at}: file must be a .3dm under a _Rhino staging folder`);
        solids.add(o.name);
        break;
      case "set_visible_param":
        if (o.name !== `${o.solid}/Visible`) p.push(`${at}: name must be "${o.solid}/Visible"`);
        if (!solids.has(o.solid) && !lines.has(o.solid) && !nested.has(o.solid)) p.push(`${at}: ${mayExist("solid", o.solid)}`);
        if (!params.has(o.param)) p.push(`${at}: ${mayExist("parameter", o.param)}`);
        else if (paramTypes.has(o.param) && paramTypes.get(o.param) !== "YesNo")
          p.push(`${at}: "${o.param}" is ${paramTypes.get(o.param)}: Visible takes a Yes/No parameter`);
        break;
      case "add_material":
        if (materials === null) p.push(`${at}: the kit's material library (07_Materials\\FMC_Materials.json) isn't readable`);
        else if (materials && !materials.materials.some((m) => m.name === o.name))
          p.push(`${at}: "${o.name}" isn't in the kit's material library (07_Materials\\FMC_Materials.json): ask the BIM Manager to add it (fmc_material request)`);
        if (o.param) {
          if (!params.has(o.param)) p.push(`${at}: ${mayExist("parameter", o.param)}`);
          else if (paramTypes.has(o.param) && paramTypes.get(o.param) !== "Material")
            p.push(`${at}: "${o.param}" is ${paramTypes.get(o.param)}: add_material sets a Material parameter`);
        }
        break;
      case "add_type": types.add(o.name); break;
      // Family editor ops (famedit): checks the server can make without the file; Revit checks the rest
      case "param_rename":
        if (o.new_name === o.name) p.push(`${at}: the new name is the same as the old one`);
        if (dictionary && [...dictionary.values()].some((x) => x.name === o.name))
          p.push(`${at}: "${o.name}" is a kit shared parameter: its name comes from the dictionary and isn't renamed in a family`);
        if (dictionary && [...dictionary.values()].some((x) => x.name === o.new_name))
          p.push(`${at}: "${o.new_name}" is a kit shared parameter's name: add it with add_shared_param and its GUID instead`);
        if (removedParams.has(o.name)) p.push(`${at}: "${o.name}" is removed earlier in this batch`);
        if (paramTypes.has(o.name)) { paramTypes.set(o.new_name, paramTypes.get(o.name)!); paramTypes.delete(o.name); }
        params.delete(o.name); params.add(o.new_name);
        break;
      case "param_regroup":
      case "param_set_reporting":
      case "param_set_formula":
        if (removedParams.has(o.name)) p.push(`${at}: "${o.name}" is removed earlier in this batch`);
        if (o.op === "param_set_formula" && o.formula !== null && o.formula.trim() === "" && o.formula.length > 0) p.push(`${at}: a blank formula: give null or "" to clear it`);
        if (o.op === "param_set_reporting" && o.on && paramTypes.has(o.name) && !["Length", "Angle", "Area", "Volume", "Number"].includes(paramTypes.get(o.name)!))
          p.push(`${at}: "${o.name}" is ${paramTypes.get(o.name)}: only a dimension-type parameter (Length, Angle...) can be reporting`);
        break;
      case "param_remove":
        if (removedParams.has(o.name)) p.push(`${at}: "${o.name}" is removed twice`);
        removedParams.add(o.name); params.delete(o.name);
        break;
      case "type_rename":
        if (o.new_name === o.name) p.push(`${at}: the new name is the same as the old one`);
        if (deletedTypes.has(o.name)) p.push(`${at}: type "${o.name}" is deleted earlier in this batch`);
        types.delete(o.name); types.add(o.new_name);
        break;
      case "type_delete":
        if (deletedTypes.has(o.name)) p.push(`${at}: type "${o.name}" is deleted twice`);
        deletedTypes.add(o.name); types.delete(o.name);
        break;
      case "type_flex_matrix": {
        if (ops.length > 1) p.push(`${at}: type_flex_matrix is a read (nothing is kept): send it on its own, not with other ops`);
        for (const n of o.params) {
          const r = o.ranges[n];
          if (!r) p.push(`${at}: no range for "${n}" (ranges: { "${n}": { low, high } })`);
          else if (!(r.high > r.low)) p.push(`${at}: "${n}" needs high above low`);
        }
        for (const n of Object.keys(o.ranges)) if (!o.params.includes(n)) p.push(`${at}: a range for "${n}", which isn't in params`);
        const runs = (o.types?.length ?? 1) * o.params.reduce((s, n) => s + (o.ranges[n]?.steps ?? 3), 0);
        if (runs > 200) p.push(`${at}: ${runs} regenerations per type list is too many for one call: flex fewer parameters or steps`);
        break;
      }
      case "plane_rename":
      case "plane_move":
      case "plane_delete": {
        const k = planeKey(o);
        if (!k) { p.push(`${at}: name the plane (name) or give its id`); break; }
        if ((o.name ?? "").trim() && o.id !== undefined) p.push(`${at}: give name or id, not both`);
        if (ORIGIN_PLANES.includes(k)) p.push(`${at}: "${k}" holds the family's origin: a tool never renames, moves or deletes it`);
        if (deletedPlanes.has(k)) p.push(`${at}: plane ${k} is deleted earlier in this batch`);
        if (o.op === "plane_rename") {
          if (o.new_name === k) p.push(`${at}: the new name is the same as the old one`);
          if (ORIGIN_PLANES.includes(o.new_name)) p.push(`${at}: "${o.new_name}" is a template origin plane's name`);
          planes.delete(k); planes.add(o.new_name);
        }
        if (o.op === "plane_move" && o.offset_mm === 0) p.push(`${at}: offset_mm 0 moves nothing`);
        if (o.op === "plane_delete") { deletedPlanes.add(k); planes.delete(k); }
        break;
      }
      case "set_category": category = o.name; break;
      case "set_family_params":
        // a panel Part Type means something only on Electrical Equipment (Revit offers the Distribution System only there)
        if (o.part_type && PANEL_PART_TYPES.includes(o.part_type) && category !== null && !/^(electrical equipment|OST_ElectricalEquipment)$/i.test(category.trim()))
          p.push(`${at}: Part Type ${o.part_type} is for Electrical Equipment, and this batch sets the category to ${category}`);
        break;
      case "extrusion":
      case "void_extrusion":
        if (!o.rect && !o.points && !o.outline_planes) p.push(`${at}: give rect (four reference planes), outline_planes or points`);
        if ([o.rect, o.points, o.outline_planes].filter(Boolean).length > 1) p.push(`${at}: give one of rect, outline_planes or points`);
        if (o.points) for (const x of outlineProblems(o.points as CurveNode[])) p.push(`${at}: the outline ${x}`);
        if (o.outline_planes) {
          for (const x of planeLoopProblems(o.outline_planes).problems) p.push(`${at}: outline_planes ${x}`);
          for (const pl of [...new Set(o.outline_planes.flat())]) if (!planes.has(pl) && !(opts.templatePlanes ?? []).includes(pl))
            p.push(`${at}: reference plane "${pl}" isn't made earlier in this batch or a template default (it may exist in the file: then it's fine)`);
        }
        if (o.end <= o.start) p.push(`${at}: end (${o.end}) must be above start (${o.start})`);
        if (o.start_plane && o.start_plane === o.end_plane)
          p.push(`${at}: start and end are both locked to "${o.start_plane}", so the solid would be flat: lock one end and let the other keep its thickness`);
        for (const pl of [...(o.rect ?? []), ...(o.start_plane ? [o.start_plane] : []), ...(o.end_plane ? [o.end_plane] : [])])
          if (!planes.has(pl)) p.push(`${at}: reference plane "${pl}" isn't made earlier in this batch or a template default (it may exist in the file: then it's fine)`);
        solids.add(o.name);
        break;
      case "add_connector":
        if (!solids.has(o.solid)) p.push(`${at}: solid "${o.solid}" isn't made earlier in this batch (it may exist in the file: then it's fine)`);
        if (o.domain === "duct" && o.width && !o.height) p.push(`${at}: a rectangular duct connector needs width and height`);
        if (o.load_classification && o.domain !== "electrical") p.push(`${at}: load_classification is for an electrical connector`);
        connectors.add(o.name);
        break;
      case "link_connector_param":
        if (o.name !== `${o.connector}/${o.connector_param}`) p.push(`${at}: name must be "${o.connector}/${o.connector_param}"`);
        if (!connectors.has(o.connector)) p.push(`${at}: connector "${o.connector}" isn't made earlier in this batch (it may exist in the file: then it's fine)`);
        if (!params.has(o.param)) p.push(`${at}: parameter "${o.param}" isn't added earlier in this batch (it may exist in the file: then it's fine)`);
        break;
      case "set_material_param":
      case "set_visibility":
        if (!solids.has(o.name)) p.push(`${at}: solid "${o.name}" isn't made earlier in this batch (it may exist in the file: then it's fine)`);
        if (o.op === "set_material_param" && !params.has(o.param)) p.push(`${at}: parameter "${o.param}" isn't added earlier in this batch (it may exist in the file: then it's fine)`);
        break;
      case "add_ref_plane":
        if (o.from[0] === o.to[0] && o.from[1] === o.to[1]) p.push(`${at}: from and to are the same point`);
        planes.add(o.name);
        break;
      case "name_template_plane":
        planes.add(o.name);
        break;
      case "set_type_value":
        if (o.name !== `${o.type}/${o.param}`) p.push(`${at}: name must be "${o.type}/${o.param}"`);
        // F-064: a value for a parameter the batch never adds failed mid-build. Built-ins every family has are fine,
        // and Width/Height/Sill Height on the door and window templates; with the template known, anything else is an error.
        if (!params.has(o.param) && !BUILTIN_PARAMS.has(o.param) && !(OPENING_PARAMS.has(o.param) && (isOpeningTemplate(opts.template) || !opts.template))) {
          if (opts.template) p.push(`${at}: parameter "${o.param}" isn't added in this recipe (add_family_param or add_shared_param) and ${opts.template} doesn't have it`);
          else if (!TEMPLATE_SIZE_PARAMS.has(o.param)) p.push(`${at}: ${mayExist("parameter", o.param)}`);
        }
        break;
      case "add_subcategory": subcats.add(o.name); p.push(...graphicsProblems(o as any, at)); break;
      case "sweep":
      case "void_sweep":
        if (!o.path && !o.path_planes) p.push(`${at}: give path_planes (corners on named planes) or path (fixed points)`);
        if (o.path && o.path_planes) p.push(`${at}: give path_planes or path, not both`);
        if (o.path_planes) for (const x of pathPlaneProblems(o, params, paramTypes)) p.push(`${at}: ${x}`);
        for (const pl of [...new Set([...(o.path_planes ?? []).flat(), ...(o.path_host ? [o.path_host] : [])])])
          if (!planes.has(pl) && !(opts.templatePlanes ?? []).includes(pl)) p.push(`${at}: ${opts.templatePlanes
            ? `reference plane "${pl}" isn't made earlier in this batch or one of the template's planes (${opts.templatePlanes.join(", ")})`
            : mayExist("reference plane", pl)}`);
        if (!o.path_planes && (o.path_offsets || o.path_host)) p.push(`${at}: path_offsets and path_host go with path_planes`);
        if (!o.profile && !o.profile_family) p.push(`${at}: give profile (points) or profile_family`);
        if (o.profile_family && !families.has(o.profile_family)) p.push(`${at}: ${mayExist("profile family", o.profile_family)}`);
        if (o.subcategory && !subcats.has(o.subcategory)) p.push(`${at}: ${mayExist("subcategory", o.subcategory)}`);
        solids.add(o.name);
        break;
      case "revolution":
        if (o.end_deg === o.start_deg) p.push(`${at}: start_deg and end_deg are the same`);
        if (!o.profile && !o.profile_planes) p.push(`${at}: give profile ([r, z] points) or profile_planes`);
        if (o.profile && o.profile_planes) p.push(`${at}: give profile or profile_planes, not both`);
        if (o.profile) for (const x of outlineProblems(o.profile as CurveNode[], "revolution")) p.push(`${at}: the profile ${x}`);
        if (o.profile_planes) {
          for (const x of planeLoopProblems(o.profile_planes).problems) p.push(`${at}: profile_planes ${x}`);
          if (!o.axis_planes) p.push(`${WARNING} ${at}: profile_planes without axis_planes: the profile follows its planes but the axis stays at axis_at`);
        }
        if (o.axis_planes) {
          if (o.axis_planes[0] === o.axis_planes[1]) p.push(`${at}: axis_planes names one plane twice`);
          if (o.profile_planes && !o.profile_planes.some((c) => c.includes(o.axis_planes![0])))
            p.push(`${WARNING} ${at}: no profile corner is on the axis plane "${o.axis_planes[0]}": a profile off the axis makes a ring (fine for a collar, not for a knob)`);
        }
        for (const pl of [...new Set([...(o.profile_planes ?? []).flat(), ...(o.axis_planes ?? [])])])
          if (!planes.has(pl) && !(opts.templatePlanes ?? []).includes(pl))
            p.push(`${at}: reference plane "${pl}" isn't made earlier in this batch or a template default (it may exist in the file: then it's fine)`);
        if (o.subcategory && !subcats.has(o.subcategory)) p.push(`${at}: ${mayExist("subcategory", o.subcategory)}`);
        solids.add(o.name);
        break;
      case "blend":
        if (o.end <= o.start) p.push(`${at}: end (${o.end}) must be above start (${o.start})`);
        for (const x of outlineProblems(o.base as CurveNode[])) p.push(`${at}: the base ${x}`);
        for (const x of outlineProblems(o.top as CurveNode[])) p.push(`${at}: the top ${x}`);
        if (o.subcategory && !subcats.has(o.subcategory)) p.push(`${at}: ${mayExist("subcategory", o.subcategory)}`);
        solids.add(o.name);
        break;
      case "swept_blend":
      case "void_swept_blend": {
        const [a, b] = o.path;
        if (Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) < 1) p.push(`${at}: the path is shorter than 1 mm`);
        for (const x of outlineProblems(o.bottom as CurveNode[])) p.push(`${at}: the bottom profile ${x}`);
        for (const x of outlineProblems(o.top as CurveNode[])) p.push(`${at}: the top profile ${x}`);
        if (o.subcategory && !subcats.has(o.subcategory)) p.push(`${at}: ${mayExist("subcategory", o.subcategory)}`);
        solids.add(o.name);
        break;
      }
      case "filled_region":
      case "masking_region":
        for (const x of outlineProblems(o.points as CurveNode[])) p.push(`${at}: the outline ${x}`);
        lines.add(o.name);
        break;
      case "detail_lines":
        lines.add(o.name);
        break;
      case "text_note":
        if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(o.text)) p.push(`${at}: the text holds control characters`);
        break;
      case "model_lines":
      case "model_text":
        // FE-03 (builder16)
        if (o.op === "model_text" && /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(o.text)) p.push(`${at}: the text holds control characters`);
        if (o.subcategory && !subcats.has(o.subcategory)) p.push(`${at}: ${mayExist("subcategory", o.subcategory)}`);
        if (o.coarse === false && o.medium === false && o.fine === false) p.push(`${at}: coarse, medium and fine can't all be off (Revit rule)`);
        if (o.op === "model_lines") lines.add(o.name);
        break;
      case "light_source":
        if (category && !/^(lighting fixtures|ost_lightingfixtures)$/i.test(category)) p.push(`${at}: a light source needs the Lighting Fixtures category (this batch sets ${category})`);
        if (o.lumens === undefined && !o.lumens_by_type) p.push(`${at}: give lumens or lumens_by_type`);
        if (o.distribution !== "spot" && (o.beam_deg !== undefined || o.field_deg !== undefined)) p.push(`${at}: beam_deg and field_deg are for a spot distribution`);
        if (o.beam_deg !== undefined && o.field_deg !== undefined && o.field_deg < o.beam_deg) p.push(`${at}: field_deg must be at least beam_deg`);
        break;
      case "symbolic_lines": {
        if (!o.points && !o.arc && !o.lines) p.push(`${at}: give points, lines or arc`);
        if (o.arc && o.arc.start_deg === o.arc.end_deg) p.push(`${at}: the arc's start and end angles are the same`);
        if (!subcats.has(o.subcategory)) p.push(`${at}: ${mayExist("subcategory", o.subcategory)}`);
        const ends = [...(o.lines ?? []).flatMap((l) => [l.from, l.to]), ...(o.arc ? [o.arc.center] : [])];
        const planeNames = ends.flatMap((e) => (Array.isArray(e) ? [] : e.planes));
        for (const e of ends) if (!Array.isArray(e) && e.planes[0] === e.planes[1]) p.push(`${at}: an end names the plane "${e.planes[0]}" twice (it needs two planes that cross)`);
        (o.lines ?? []).forEach((l, k) => {
          if (Array.isArray(l.from) && Array.isArray(l.to) && l.from[0] === l.to[0] && l.from[1] === l.to[1]) p.push(`${at}: line ${k + 1} has no length`);
          if (!Array.isArray(l.from) && !Array.isArray(l.to) && sameSet(l.from.planes, l.to.planes)) p.push(`${at}: line ${k + 1} starts and ends on the same two planes (no length)`);
        });
        const ks = o.repeat ? Array.from({ length: o.repeat.max }, (_, i) => i + 1) : [0];
        if (o.repeat) {
          if (!planeNames.some((n) => n.includes("{k}"))) p.push(`${at}: a repeat needs {k} in a plane name (e.g. "Leaf {k} Left"), or every set is drawn in the same place`);
          integerParam(o.repeat.count_param, `${at}: repeat`);
        } else if (planeNames.some((n) => n.includes("{k}"))) p.push(`${at}: {k} in a plane name needs repeat`);
        const want = new Set(ks.flatMap((k) => planeNames.map((n) => n.split("{k}").join(String(k)))));
        for (const pl of want) if (!planes.has(pl)) p.push(`${at}: ${mayExist("reference plane", pl)}`);
        if (o.arc?.radius_param) lengthParam(o.arc.radius_param, `${at}: radius_param`);
        if (o.show_if !== undefined && !o.show_if.trim()) p.push(`${at}: show_if is empty`);
        lines.add(o.name);
        break;
      }
      case "array": {
        if (o.name === o.solid) p.push(`${at}: the array needs its own name, not the solid's`);
        if (!solids.has(o.solid)) p.push(`${at}: ${mayExist("solid", o.solid)}`);
        integerParam(o.count_param, at);
        const ways = [o.spacing_mm !== undefined, !!o.spacing_param, !!o.between].filter(Boolean).length;
        if (o.spacing_mm === 0) p.push(`${at}: spacing_mm can't be 0`);
        if (o.mode === "copies") {
          if (o.spacing_mm === undefined) p.push(`${at}: copies need spacing_mm`);
          if (o.spacing_param) p.push(`${at}: spacing_param needs mode "linear" (copies sit at spacing_mm; let the count follow the size instead, e.g. a formula rounddown(Height / 100))`);
          if (o.between) p.push(`${at}: between needs mode "linear"`);
        } else {
          if (ways !== 1) p.push(`${at}: linear takes exactly one of spacing_mm, spacing_param or between`);
          if (o.spacing_param) lengthParam(o.spacing_param, at);
          if (o.between) {
            if (o.between[0] === o.between[1]) p.push(`${at}: between needs two different planes`);
            for (const pl of o.between) if (!planes.has(pl)) p.push(`${at}: ${mayExist("reference plane", pl)}`);
          }
        }
        for (let k = 2; k <= (o.mode === "copies" ? o.max : 0); k++) solids.add(`${o.solid} #${k}`);
        break;
      }
      case "delete_template_element":
        if (o.kind === "any" && !o.subcategory && !o.element_name)
          p.push(`${at}: say what goes: a kind, a subcategory or an element_name (a category alone would match everything)`);
        break;
      case "set_default_size":
        if (!Object.keys(o.values).length) p.push(`${at}: values names no parameter`);
        for (const n of Object.keys(o.values)) {
          if (paramTypes.has(n) && paramTypes.get(n) !== "Length") p.push(`${at}: "${n}" is ${paramTypes.get(n)}: set_default_size sets Length parameters`);
          else if (!params.has(n) && !TEMPLATE_SIZE_PARAMS.has(n)) p.push(`${at}: ${mayExist("parameter", n)}`);
        }
        if (o.type) types.add(o.type);
        break;
      case "set_type_image": {
        const file = o.path.replace(/\//g, "\\");
        if (!/\.(png|jpe?g)$/i.test(file)) p.push(`${at}: set_type_image takes a .png or .jpg`);
        if (familiesRoot) {
          const root = familiesRoot.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase() + "\\";
          if (!file.toLowerCase().startsWith(root) || file.includes("..")) p.push(`${at}: ${o.path} isn't inside the kit's families folder (${familiesRoot})`);
        }
        if (o.type && !types.has(o.type)) p.push(`${at}: ${mayExist("type", o.type)}`);
        break;
      }
      case "set_line_weight":
        if (!subcats.has(o.name)) p.push(`${at}: ${mayExist("subcategory", o.name)}`);
        break;
      case "set_subcategory":
        if (!solids.has(o.name) && !lines.has(o.name)) p.push(`${at}: ${mayExist("solid or line set", o.name)}`);
        if (!subcats.has(o.subcategory)) p.push(`${at}: ${mayExist("subcategory", o.subcategory)}`);
        break;
      case "lock_face":
        if (o.name !== `${o.solid}/${o.plane}`) p.push(`${at}: name must be "${o.solid}/${o.plane}"`);
        if (!solids.has(o.solid)) p.push(`${at}: ${mayExist("solid", o.solid)}`);
        if (!planes.has(o.plane)) p.push(`${at}: ${mayExist("reference plane", o.plane)}`);
        break;
      case "add_eq_dimension":
        if (new Set(o.planes).size !== o.planes.length) p.push(`${at}: a plane is named twice`);
        for (const pl of o.planes) if (!planes.has(pl)) p.push(`${at}: ${mayExist("reference plane", pl)}`);
        break;
      case "load_family": {
        const file = o.path.replace(/\//g, "\\");
        if (!/\.rfa$/i.test(file)) p.push(`${at}: load_family takes an .rfa`);
        if (file.split("\\").includes("..")) p.push(`${at}: ${o.path} climbs out of its folder (..): name it from the kit's families root`);
        else if (isAbsolutePath(file)) {
          const roots = [...(familiesRoot ? [familiesRoot] : []), ...(opts.libraryRoots ?? [])];
          if (roots.length && !roots.some((r) => isInside(file, r)))
            p.push(`${at}: ${o.path} isn't inside the kit's families folder (${roots.join(", ")}). Write it relative to the family ` +
              `staging root, e.g. ${relativeHint(file)}, so it works on any PC`);
        }
        families.add(o.name);
        break;
      }
      case "place_nested":
        nested.add(o.name);
        if (!families.has(o.family)) p.push(`${at}: ${mayExist("family", o.family)}`);
        for (const pl of Object.values(o.lock ?? {}).map(lockPlane)) if (pl && !planes.has(pl)) p.push(`${at}: lock plane "${pl}" isn't made earlier in this batch or a template default (it may exist in the file: then it's fine)`);
        for (const hp of Object.values(o.params)) if (!params.has(hp)) p.push(`${at}: ${mayExist("parameter", hp)}`);
        break;
      case "add_dimension":
        for (const pl of o.between) if (!planes.has(pl)) p.push(`${at}: reference plane "${pl}" isn't made earlier in this batch or a template default (it may exist in the file: then it's fine)`);
        if (o.between[0] === o.between[1]) p.push(`${at}: a dimension needs two different planes`);
        break;
    }
  });
  // F-026: planes drawn while the template's default size is current can end on the wrong side once a labelled
  // dimension takes the type's size. A batch that sizes Width or Height sets its default size before any plane.
  const sizes = ops.some((o) => (o.op === "add_dimension" && SIZE_PARAMS.has(o.label ?? "")) || (o.op === "set_type_value" && SIZE_PARAMS.has(o.param))
    || (o.op === "add_family_param" && SIZE_PARAMS.has(o.name)));
  const firstPlane = ops.findIndex((o) => o.op === "add_ref_plane");
  const firstSize = ops.findIndex((o) => o.op === "set_default_size");
  if (sizes && firstPlane >= 0 && firstSize >= 0 && firstPlane < firstSize) {
    const o = ops[firstPlane];
    p.push(`op ${firstPlane + 1} (${o.op} ${o.name}): ${WARNING} (F-026) this plane is drawn before set_default_size (op ${firstSize + 1}), ` +
      "so it is placed at the template's default size and a labelled dimension can pull a plane to the other side. Put set_default_size with the first type's Width and Height first");
  }
  // F-064: geometry Revit refuses mid-build (short dimensions and edges, a locked face just off its plane)
  p.push(...geometryProblems(ops));
  p.push(...b15Problems(ops as any, { planes, params, paramTypes, solids, lines, subcats,
    materials: new Set(ops.filter((o) => o.op === "add_material").map((o) => o.name)) }));
  // A plane named only in a warning is fine when the file has it; the hard errors are the ones above other than "may exist".
  return p;
}

/** Hard problems stop the batch; "may exist in the file" notes and warnings are passed on as notes. */
export function splitProblems(problems: string[]): { errors: string[]; notes: string[] } {
  const note = (x: string) => x.includes("may exist in the file") || x.includes(WARNING);
  return { errors: problems.filter((x) => !note(x)), notes: problems.filter(note) };
}
