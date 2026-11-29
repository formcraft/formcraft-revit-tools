using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;
using Autodesk.Revit.UI;
using Newtonsoft.Json.Linq;
using RevitMCPSDK.API.Interfaces;

namespace RevitMCPCommandSet.Services.Fmc
{
    /// <summary>
    /// fmc_view_image (owner 26 Oct: "the AI has to see the model"): a PNG of a view, or of a close-up 3D box around
    /// elements with them highlighted, for the AI to look at. The picture is of the named open document, including one
    /// that is not the active window. ExportImage uses SetOfViews. Revit can still make that document active;
    /// FmcImageExport puts the previous document and view back. Nothing in the
    /// model changes: the temporary view and the overrides are rolled back. selection true uses what the person has
    /// selected, and only when this document is the active window.
    /// </summary>
    public class FmcViewImageHandler : IExternalEventHandler, IWaitableExternalEventHandler
    {
        private readonly ManualResetEvent _done = new ManualResetEvent(false);
        public JObject Parameters { get; set; } = new JObject();
        public JObject Result { get; private set; } = new JObject();
        public string Error { get; private set; } = "";
        public bool WaitForCompletion(int timeoutMilliseconds = 10000) { _done.Reset(); return FmcBusy.Wait(_done, timeoutMilliseconds); }
        public string GetName() => "Formcraft view image";

        public void Execute(UIApplication app)
        {
            Result = new JObject(); Error = "";
            try
            {
                // The named open document, including one that is not the active window. The active view is not changed.
                using (FmcTarget target = FmcTarget.Resolve(app, Parameters, mayOpen: false))
                    Result = Render(app, target.Doc, target.Ui);
            }
            catch (Exception e) { Error = e.Message; }
            finally { _done.Set(); }
        }

        private JObject Render(UIApplication app, Document doc, UIDocument uidoc)
        {
            var ids = (Parameters["ids"] as JArray ?? new JArray()).Select(t => long.TryParse(t.ToString(), out long v) ? new ElementId(v) : doc.GetElement(t.ToString())?.Id)
                .Where(x => x != null && doc.GetElement(x) != null).ToList();
            if (Parameters.Value<bool?>("selection") == true)
            {
                if (uidoc != null) ids.AddRange(uidoc.Selection.GetElementIds().Where(x => !ids.Contains(x)));
            }
            // owner 27 Oct: select (the shared query) picks what to look at
            if (Parameters["select"] is JObject sel) ids.AddRange(FmcSelect.Find(doc, sel, null, uidoc?.ActiveView).Take(2000).Select(e => e.Id).Where(x => !ids.Contains(x)));
            var highlight = (Parameters["highlight"] as JArray)?.Select(t => new ElementId(t.Value<long>())).ToList() ?? ids;
            int px = Math.Max(400, Math.Min(2400, Parameters.Value<int?>("size") ?? 1024));
            string dir = FmcImageExport.Folder(Parameters.Value<string>("image_dir"), doc);
            // ExportImage can make this document the active window. PutBack runs after the transaction
            // group rolls back, because switching back is refused while that group is open.
            var prior = FmcImageExport.Capture(app);
            JObject reply = null;
            try {
            foreach (var old in Directory.GetFiles(dir, "*.png").Where(f => File.GetCreationTimeUtc(f) < DateTime.UtcNow.AddHours(-6))) { try { File.Delete(old); } catch (Exception) { } }
            string stem = Path.Combine(dir, "view_" + DateTime.Now.ToString("HHmmssfff"));
            var notes = new JArray();
            string viewName;
            using (var tg = new TransactionGroup(doc, "FMC view image (rolled back)"))
            {
                tg.Start();
                View v;
                using (var t = new Transaction(doc, "FMC view image"))
                {
                    t.Start();
                    // owner 27 Oct: box is a section-box spec (FmcBox: room, level slice, cut line, slice, grow...); perspective
                    // true is a camera on it (from inside: standing in the room), eye_mm / target_mm place the camera
                    var spec = Parameters["box"] as JObject;
                    bool persp = Parameters.Value<bool?>("perspective") == true || Parameters["eye_mm"] != null;
                    string mode = Parameters.Value<string>("mode") ?? ((ids.Count > 0 || spec != null || persp) && Parameters["view"] == null ? "focus" : "view");
                    if (mode == "focus" && (ids.Count > 0 || spec != null || persp))
                    {
                        // a 3D box around the elements (or the spec), padded, seen from the chosen side
                        var vft = new FilteredElementCollector(doc).OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>().First(x => x.ViewFamily == ViewFamily.ThreeDimensional);
                        var v3 = persp ? View3D.CreatePerspective(doc, vft.Id) : View3D.CreateIsometric(doc, vft.Id);
                        BoundingBoxXYZ sb;
                        if (spec != null || ids.Count == 0)
                        {
                            var s = (JObject)(spec ?? new JObject()).DeepClone();
                            if (s["ids"] == null && ids.Count > 0) s["ids"] = new JArray(ids.Select(x => x.Value));
                            if (s["margin_mm"] == null && Parameters["margin_mm"] != null) s["margin_mm"] = Parameters["margin_mm"];
                            sb = FmcBox.Resolve(doc, s, null, null, out string what);
                            notes.Add("box: " + what);
                        }
                        else
                        {
                            BoundingBoxXYZ box = Union(doc, ids) ?? throw new InvalidOperationException("these elements have no extent to look at");
                            double pad = (Parameters.Value<double?>("margin_mm") ?? 1500) / 304.8;
                            sb = new BoundingBoxXYZ { Min = box.Min - new XYZ(pad, pad, pad / 3), Max = box.Max + new XYZ(pad, pad, pad / 3) };
                        }
                        v3.SetSectionBox(sb);
                        var corners = FmcBox.Corners(sb).ToList();
                        XYZ centre = corners.Aggregate(XYZ.Zero, (a, p) => a + p) / 8;
                        string from = Parameters.Value<string>("from") ?? "iso";
                        if (Parameters["eye_mm"] is JArray eye)
                        {
                            XYZ e = P(eye), tgt = Parameters["target_mm"] is JArray ta ? P(ta) : centre, fwd = (tgt - e).Normalize();
                            XYZ up = fwd.CrossProduct(XYZ.BasisZ).CrossProduct(fwd).Normalize();
                            v3.SetOrientation(new ViewOrientation3D(e, up.IsZeroLength() ? XYZ.BasisY : (up.Z < 0 ? up.Negate() : up), fwd));
                        }
                        else if (from == "inside")
                        {
                            // standing in the middle at eye height, looking at the far corner
                            double zlo = corners.Min(p => p.Z), zhi = corners.Max(p => p.Z);
                            XYZ e = new XYZ(centre.X, centre.Y, Math.Min(zlo + 1600 / 304.8, (zlo + zhi) / 2 + 0.01));
                            XYZ far = corners.OrderByDescending(p => new XYZ(p.X - e.X, p.Y - e.Y, 0).GetLength()).First();
                            XYZ fwd = new XYZ(far.X - e.X, far.Y - e.Y, 0).Normalize();
                            v3.SetOrientation(new ViewOrientation3D(e, XYZ.BasisZ, fwd));
                        }
                        else
                        {
                            ViewOrientation3D ori = Orientation(from, centre);
                            if (persp)
                            {
                                double diag = corners.Max(p => p.DistanceTo(centre));
                                ori = new ViewOrientation3D(centre - ori.ForwardDirection * diag * 1.6, ori.UpDirection, ori.ForwardDirection);
                            }
                            v3.SetOrientation(ori);
                        }
                        // Ogala night report: datums and markers reach across the site, so the close-up came out a speck
                        foreach (var bic in new[] { BuiltInCategory.OST_Levels, BuiltInCategory.OST_Grids, BuiltInCategory.OST_VolumeOfInterest, BuiltInCategory.OST_SectionBox,
                            BuiltInCategory.OST_Cameras, BuiltInCategory.OST_CLines, BuiltInCategory.OST_ReferencePoints, BuiltInCategory.OST_LightingFixtureSource })
                            try { v3.SetCategoryHidden(new ElementId(bic), true); } catch (Exception) { /* not in this model */ }
                        v = v3;
                    }
                    else
                    {
                        v = ViewOf(doc, Parameters.Value<string>("view")) ?? uidoc?.ActiveView ?? DefaultView(doc);
                        // a box on a view of the model, for this picture only (rolled back with the rest)
                        if (spec != null && v is View3D own)
                        {
                            BoundingBoxXYZ b = FmcBox.Resolve(doc, spec, null, own.IsSectionBoxActive ? own.GetSectionBox() : null, out string what);
                            own.IsSectionBoxActive = true; own.SetSectionBox(b); notes.Add("box: " + what);
                        }
                        else if (spec != null && (v is ViewPlan || v is ViewSection)) notes.Add("box: " + FmcBox.Apply(v, FmcBox.Resolve(doc, spec, null, null, out _), spec));
                    }
                    try { if (v.ViewType == ViewType.ThreeD) v.DisplayStyle = Parameters.Value<string>("style") == "hidden" ? DisplayStyle.HLR : DisplayStyle.ShadingWithEdges; } catch (Exception) { /* a template controls it */ }
                    try { v.DetailLevel = ViewDetailLevel.Fine; } catch (Exception) { }
                    if (highlight.Count > 0 && v.ViewType != ViewType.DrawingSheet)
                    {
                        // the elements in question in red, everything else as it is (or half-toned, ghost true)
                        var red = new OverrideGraphicSettings().SetProjectionLineColor(new Color(220, 30, 30)).SetCutLineColor(new Color(220, 30, 30)).SetProjectionLineWeight(6);
                        ElementId solid = new FilteredElementCollector(doc).OfClass(typeof(FillPatternElement)).Cast<FillPatternElement>().FirstOrDefault(f => f.GetFillPattern().IsSolidFill)?.Id;
                        if (solid != null) red.SetSurfaceForegroundPatternId(solid).SetSurfaceForegroundPatternColor(new Color(240, 80, 80));
                        if (Parameters.Value<bool?>("ghost") == true)
                            foreach (ElementId other in new FilteredElementCollector(doc, v.Id).WhereElementIsNotElementType().ToElementIds().Where(x => !highlight.Contains(x)))
                                try { v.SetElementOverrides(other, new OverrideGraphicSettings().SetHalftone(true)); } catch (Exception) { }
                        foreach (ElementId id in highlight) { try { v.SetElementOverrides(id, red); } catch (Exception e) { notes.Add($"{id.Value}: {e.Message}"); } }
                    }
                    t.Commit();
                }
                viewName = v.Name;
                var o = new ImageExportOptions
                {
                    ExportRange = ExportRange.SetOfViews, FilePath = stem, HLRandWFViewsFileType = ImageFileType.PNG, ShadowViewsFileType = ImageFileType.PNG,
                    ImageResolution = ImageResolution.DPI_150, ZoomType = ZoomFitType.FitToPage, PixelSize = px, FitDirection = FitDirectionType.Horizontal,
                };
                o.SetViewsAndSheets(new List<ElementId> { v.Id });
                try { FmcImageExport.Write(doc, o); }
                catch (Autodesk.Revit.Exceptions.InternalException ex)
                {
                    // SetOfViews on a document that is not the active window writes the PNG, then ExportImage can throw.
                    if (!Directory.GetFiles(dir, Path.GetFileName(stem) + "*.png").Any()) throw;
                    notes.Add("ExportImage threw " + ex.GetType().Name + " after the PNG was written. The picture was kept. The previous document and view are restored after the rollback.");
                }
                tg.RollBack();
            }
            if (Parameters.Value<bool?>("selection") == true && uidoc == null)
                notes.Add("selection is only available when this document is the active window. The active window was not changed.");
            string file = Directory.GetFiles(dir, Path.GetFileName(stem) + "*.png").FirstOrDefault() ?? throw new InvalidOperationException("Revit made no image");
            reply = new JObject
            {
                ["file"] = file, ["view"] = viewName, ["title"] = doc.Title, ["path"] = doc.PathName ?? "",
                ["document"] = FmcTarget.DescribeState(doc),
                ["ids"] = new JArray(ids.Select(x => x.Value)), ["highlighted"] = highlight.Count, ["pixels"] = px, ["notes"] = notes,
            };
            return reply;
            } finally
            {
                FmcImageExport.PutBack(app, prior);
                // SEE-2: the reply says what was active before the picture and what is active after the restore.
                if (reply != null)
                {
                    try { reply["active_window"] = FmcImageExport.RestoreReport(app, prior); } catch (Exception) { /* report only */ }
                }
            }
        }

        private static BoundingBoxXYZ Union(Document doc, List<ElementId> ids)
        {
            var boxes = ids.Select(id => doc.GetElement(id)?.get_BoundingBox(null)).Where(b => b != null).ToList();
            if (boxes.Count == 0) return null;
            return new BoundingBoxXYZ
            {
                Min = new XYZ(boxes.Min(b => b.Min.X), boxes.Min(b => b.Min.Y), boxes.Min(b => b.Min.Z)),
                Max = new XYZ(boxes.Max(b => b.Max.X), boxes.Max(b => b.Max.Y), boxes.Max(b => b.Max.Z)),
            };
        }

        private static XYZ P(JArray a) => new XYZ(a[0].Value<double>() / 304.8, a[1].Value<double>() / 304.8, a.Count > 2 ? a[2].Value<double>() / 304.8 : 0);

        internal static ViewOrientation3D Orientation(string from, XYZ target)
        {
            XYZ dir = from switch
            {
                "front" => new XYZ(0, 1, 0), "back" => new XYZ(0, -1, 0), "left" => new XYZ(1, 0, 0), "right" => new XYZ(-1, 0, 0),
                "top" => new XYZ(0, 0.001, -1), "iso_nw" => new XYZ(1, -1, -1), "iso_ne" => new XYZ(-1, -1, -1), "iso_sw" => new XYZ(1, 1, -1),
                _ => new XYZ(-1, 1, -1), // iso from the south-east, looking down
            };
            XYZ fwd = dir.Normalize();
            XYZ up = fwd.CrossProduct(XYZ.BasisZ).CrossProduct(fwd).Normalize();
            if (up.Z < 0) up = up.Negate();
            return new ViewOrientation3D(target - fwd * 100, up, fwd);
        }

        /// <summary>A view of this document when it is not the active window, so the active view is not used and not changed.</summary>
        private static View DefaultView(Document doc)
        {
            View3D iso = new FilteredElementCollector(doc).OfClass(typeof(View3D)).Cast<View3D>().FirstOrDefault(v => !v.IsTemplate && !v.IsPerspective);
            if (iso != null) return iso;
            return new FilteredElementCollector(doc).OfClass(typeof(View)).Cast<View>().FirstOrDefault(v => !v.IsTemplate && v.CanBePrinted)
                ?? throw new InvalidOperationException($"No view to export in {doc.Title}. Pass view with a view name. The active window was not changed.");
        }

        internal static View ViewOf(Document doc, string s)
        {
            if (string.IsNullOrEmpty(s)) return null;
            return (long.TryParse(s, out long id) ? doc.GetElement(new ElementId(id)) as View : null)
                ?? new FilteredElementCollector(doc).OfClass(typeof(View)).Cast<View>().FirstOrDefault(v => !v.IsTemplate && (string.Equals(v.Name, s, StringComparison.OrdinalIgnoreCase) || (v is ViewSheet sh && sh.SheetNumber == s)))
                ?? throw new InvalidOperationException($"no view or sheet {s}");
        }
    }

    /// <summary>
    /// fmc_model_check (owner 26 Oct: "the model should describe its problems well for the AI"): read-only checks that
    /// say what is wrong, where, with ids and a plain sentence each: Revit's own warnings, duplicates, rooms not placed
    /// or not enclosed, doors and windows without a host, walls overlapping, free wall ends, wall tops not attached under
    /// a roof, and clashes between structure, MEP and the rest. level limits it to one level.
    /// </summary>
    public class FmcModelCheckHandler : IExternalEventHandler, IWaitableExternalEventHandler
    {
        private readonly ManualResetEvent _done = new ManualResetEvent(false);
        public JObject Parameters { get; set; } = new JObject();
        public JObject Result { get; private set; } = new JObject();
        public string Error { get; private set; } = "";
        public bool WaitForCompletion(int timeoutMilliseconds = 10000) { _done.Reset(); return FmcBusy.Wait(_done, timeoutMilliseconds); }
        public string GetName() => "Formcraft model check";

        private const double Tol = 10 / 304.8;
        private int _limit = 50;
        // elements a check could not look at (an odd family, an element the filter refused). Counted, never silent.
        private int _skipped;

        public void Execute(UIApplication app)
        {
            Result = new JObject(); Error = "";
            try
            {
                using (FmcTarget target = FmcTarget.Resolve(app, Parameters, mayOpen: false))
                    Result = Check(target.Doc);
            }
            catch (Exception e) { Error = e.Message; }
            finally { _done.Set(); }
        }

        private static JArray Mm(XYZ p) => p == null ? null : new JArray(Math.Round(p.X * 304.8), Math.Round(p.Y * 304.8), Math.Round(p.Z * 304.8));

        private JObject Check(Document doc)
        {
            _limit = Parameters.Value<int?>("limit") ?? 50;
            var want = (Parameters["checks"] as JArray)?.Select(x => x.ToString()).ToHashSet();
            bool On(string c) => want == null || want.Contains(c);
            ElementId level = null;
            if (Parameters["level"] != null)
                level = new FilteredElementCollector(doc).OfClass(typeof(Level)).FirstOrDefault(l => string.Equals(l.Name, Parameters.Value<string>("level"), StringComparison.OrdinalIgnoreCase))?.Id
                    ?? throw new InvalidOperationException($"no level {Parameters.Value<string>("level")}");
            bool OnLevel(Element e) => level == null || e.LevelId == level;
            var model = new FilteredElementCollector(doc).WhereElementIsNotElementType().Where(e => e.Category != null && e.Category.CategoryType == CategoryType.Model && OnLevel(e)).ToList();
            var r = new JObject();
            // night test 26 Oct: one check meeting an odd element ("the input curve is not bound") no longer stops the report
            // A check that throws is NOT a check that found nothing. It used to be stored as count 0 + check_failed, the
            // total summed to 0 and "next" said "No problems found". Now it is recorded as failed and the report becomes
            // status "error" (see below), whatever the other checks found.
            var failed = new JArray();
            int skippedTotal = 0;
            void Run(string name, Func<JObject> check)
            {
                if (!On(name)) return;
                _skipped = 0;
                try
                {
                    JObject one = check();
                    if (_skipped > 0) { one["skipped"] = _skipped; skippedTotal += _skipped; }
                    r[name] = one;
                }
                catch (Exception e)
                {
                    string why = e.GetType().Name + ": " + (string.IsNullOrWhiteSpace(e.Message) ? "no message" : e.Message);
                    r[name] = new JObject { ["count"] = 0, ["failed"] = true, ["check_failed"] = why };
                    failed.Add(new JObject { ["check"] = name, ["error"] = why });
                }
            }
            var walls = model.OfType<Wall>().Where(w => w.Location is LocationCurve lc && lc.Curve is Line l && l.IsBound).ToList();
            Run("revit_warnings", () => Warnings(doc, level));
            Run("duplicates", () => Duplicates(model));
            Run("rooms", () => Rooms(doc, level));
            Run("unhosted", () => Unhosted(model));
            Run("wall_overlaps", () => Overlaps(walls));
            Run("free_wall_ends", () => FreeEnds(walls));
            Run("wall_tops", () => Tops(doc, walls));
            Run("clashes", () => Clashes(doc, model));
            Run("blind_openings", () => Blind(doc, model));
            int total = r.Properties().Sum(p => p.Value.Value<int?>("count") ?? 0);
            // error: a check threw, or none ran. partial: elements were skipped. ok: ran clean and found nothing. problems: found some.
            string status = failed.Count > 0 || r.Count == 0 ? "error" : skippedTotal > 0 ? "partial" : total == 0 ? "ok" : "problems";
            string listed = "Look at each with see_view ids [...]; fix with modify_model";
            string next;
            if (status == "error")
                next = r.Count == 0
                    ? "ERROR: no check ran (look at the names in checks). This is NOT a clean model."
                    : $"ERROR: {failed.Count} check(s) threw and did not finish ({string.Join(", ", failed.Select(f => f.Value<string>("check")))}). Their problems are unknown: this is NOT 'no problems'. See checks_failed, then rerun those checks."
                      + (total > 0 ? " Problems found by the other checks are listed. " + listed : "");
            else if (status == "partial")
                next = $"INCOMPLETE: {skippedTotal} element(s) could not be checked (skipped, per check)." + (total > 0 ? " " + listed : " This is NOT proof the model is clean.");
            else next = total == 0 ? "No problems found by these checks" : listed;
            return new JObject { ["model"] = doc.Title, ["path"] = doc.PathName ?? "", ["read_only"] = doc.IsDetached || doc.IsLinked || FmcVerifySession.Contains(doc), ["level"] = Parameters["level"], ["problems"] = total,
                ["status"] = status, ["complete"] = status == "ok" || status == "problems", ["checks_failed"] = failed, ["skipped"] = skippedTotal, ["checks"] = r, ["next"] = next };
        }

        private JObject List(IEnumerable<JObject> items)
        {
            var all = items.ToList();
            return new JObject { ["count"] = all.Count, ["items"] = new JArray(all.Take(_limit)) };
        }

        private JObject Warnings(Document doc, ElementId level)
        {
            var groups = doc.GetWarnings()
                .Select(w => new { text = w.GetDescriptionText(), ids = w.GetFailingElements().Concat(w.GetAdditionalElements()).Distinct().ToList() })
                .Where(w => level == null || w.ids.Any(id => doc.GetElement(id)?.LevelId == level))
                .GroupBy(w => w.text);
            return List(groups.Select(g => new JObject
            {
                ["sentence"] = g.Key, ["times"] = g.Count(),
                ["ids"] = new JArray(g.SelectMany(w => w.ids).Distinct().Take(20).Select(x => x.Value)),
            }));
        }

        private JObject Duplicates(List<Element> model)
        {
            // the same category and type at the same place (to 10 mm): a batch run twice, or a copy left behind
            string Key(Element e)
            {
                string at = e.Location switch
                {
                    LocationPoint lp => $"{Math.Round(lp.Point.X / Tol)}:{Math.Round(lp.Point.Y / Tol)}:{Math.Round(lp.Point.Z / Tol)}",
                    LocationCurve lc => string.Join("|", new[] { lc.Curve.GetEndPoint(0), lc.Curve.GetEndPoint(1) }.Select(p => $"{Math.Round(p.X / Tol)}:{Math.Round(p.Y / Tol)}:{Math.Round(p.Z / Tol)}").OrderBy(s => s)),
                    _ => e.get_BoundingBox(null) is BoundingBoxXYZ b ? $"{Math.Round(b.Min.X / Tol)}:{Math.Round(b.Min.Y / Tol)}:{Math.Round(b.Max.X / Tol)}:{Math.Round(b.Max.Y / Tol)}:{Math.Round(b.Min.Z / Tol)}" : null,
                };
                return at == null ? null : $"{e.Category.Id.Value}/{e.GetTypeId().Value}/{e.LevelId.Value}/{at}";
            }
            return List(model.Where(e => !(e is Room)).GroupBy(Key).Where(g => g.Key != null && g.Count() > 1).Select(g => new JObject
            {
                ["sentence"] = $"{g.Count()} × {g.First().Category.Name} {g.First().Name} in the same place",
                ["ids"] = new JArray(g.Select(e => e.Id.Value)), ["keep"] = g.Min(e => e.Id.Value),
            }));
        }

        private JObject Rooms(Document doc, ElementId level)
        {
            var rooms = new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_Rooms).Cast<Room>().Where(x => level == null || x.LevelId == level).ToList();
            var items = new List<JObject>();
            foreach (var g in rooms.Where(x => x.Location != null).GroupBy(x => $"{x.LevelId.Value}/{x.Number}"))
                if (g.Count() > 1) items.Add(new JObject { ["sentence"] = $"room number {g.First().Number} used {g.Count()} times on {doc.GetElement(g.First().LevelId)?.Name}", ["ids"] = new JArray(g.Select(x => x.Id.Value)) });
            foreach (Room x in rooms)
            {
                if (x.Location == null) items.Add(new JObject { ["sentence"] = $"room {x.Number} {x.Name} is not placed", ["ids"] = new JArray(x.Id.Value) });
                else if (x.Area <= 0) items.Add(new JObject { ["sentence"] = $"room {x.Number} {x.Name} is not enclosed (or redundant)", ["ids"] = new JArray(x.Id.Value), ["at_mm"] = Mm((x.Location as LocationPoint)?.Point) });
            }
            return List(items);
        }

        private JObject Unhosted(List<Element> model) =>
            List(model.OfType<FamilyInstance>().Where(f => (f.Category.Id.Value == (long)BuiltInCategory.OST_Doors || f.Category.Id.Value == (long)BuiltInCategory.OST_Windows) && f.Host == null)
                .Select(f => new JObject { ["sentence"] = $"{f.Category.Name} {f.Name} has no host wall", ["ids"] = new JArray(f.Id.Value), ["at_mm"] = Mm((f.Location as LocationPoint)?.Point) }));

        private JObject Overlaps(List<Wall> walls)
        {
            var items = new List<JObject>();
            for (int i = 0; i < walls.Count && items.Count < _limit; i++)
                for (int j = i + 1; j < walls.Count; j++)
                {
                    if (walls[i].LevelId != walls[j].LevelId) continue;
                    var a = (Line)((LocationCurve)walls[i].Location).Curve; var b = (Line)((LocationCurve)walls[j].Location).Curve;
                    if (Math.Abs(Math.Abs(a.Direction.DotProduct(b.Direction)) - 1) > 1e-3) continue;
                    var ua = Line.CreateUnbound(a.GetEndPoint(0), a.Direction);
                    if (ua.Distance(b.GetEndPoint(0)) > Tol * 5) continue;
                    double s0 = (b.GetEndPoint(0) - a.GetEndPoint(0)).DotProduct(a.Direction), s1 = (b.GetEndPoint(1) - a.GetEndPoint(0)).DotProduct(a.Direction);
                    double lo = Math.Max(0, Math.Min(s0, s1)), hi = Math.Min(a.Length, Math.Max(s0, s1));
                    if (hi - lo > Tol) items.Add(new JObject { ["sentence"] = $"walls overlap for {Math.Round((hi - lo) * 304.8)} mm", ["ids"] = new JArray(walls[i].Id.Value, walls[j].Id.Value), ["at_mm"] = Mm(a.GetEndPoint(0) + a.Direction * ((lo + hi) / 2)) });
                }
            return List(items);
        }

        private JObject FreeEnds(List<Wall> walls) =>
            List(walls.SelectMany(w => new[] { 0, 1 }.Where(end => ((LocationCurve)w.Location).get_ElementsAtJoin(end).Cast<Element>().All(x => x.Id == w.Id))
                .Select(end => new JObject { ["sentence"] = $"wall {w.Name} ends without meeting another wall", ["ids"] = new JArray(w.Id.Value), ["end"] = end, ["at_mm"] = Mm(((LocationCurve)w.Location).Curve.GetEndPoint(end)) })));

        private JObject Tops(Document doc, List<Wall> walls)
        {
            var roofs = new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_Roofs).WhereElementIsNotElementType().Select(x => x.get_BoundingBox(null)).Where(b => b != null).ToList();
            return List(walls.Where(w => w.get_Parameter(BuiltInParameter.WALL_TOP_IS_ATTACHED)?.AsInteger() != 1).Select(w => (w, b: w.get_BoundingBox(null))).Where(x => x.b != null)
                .Where(x => roofs.Any(r => r.Min.X < x.b.Max.X && r.Max.X > x.b.Min.X && r.Min.Y < x.b.Max.Y && r.Max.Y > x.b.Min.Y && r.Max.Z > x.b.Max.Z + Tol && r.Min.Z < x.b.Max.Z + 2000 / 304.8))
                .Select(x => new JObject { ["sentence"] = $"wall {x.w.Name} stops below the roof over it (top not attached)", ["ids"] = new JArray(x.w.Id.Value), ["top_mm"] = Math.Round(x.b.Max.Z * 304.8) }));
        }

        /// <summary>
        /// Ogala night report: doors and windows placed in the same batch as a wall merge didn't cut the wall, with no
        /// warning. A line across the wall through the middle of the opening still meeting the wall's solid means a blind one.
        /// </summary>
        private JObject Blind(Document doc, List<Element> model)
        {
            var items = new List<JObject>();
            var opt = new Options { ComputeReferences = false, DetailLevel = ViewDetailLevel.Fine };
            foreach (var fi in model.OfType<FamilyInstance>().Where(f => f.Host is Wall && (f.Category.Id.Value == (long)BuiltInCategory.OST_Doors || f.Category.Id.Value == (long)BuiltInCategory.OST_Windows)))
            {
                if (items.Count >= _limit) break;
                try
                {
                    var wall = (Wall)fi.Host;
                    if (!(fi.Location is LocationPoint lp)) continue;
                    var type = doc.GetElement(fi.GetTypeId());
                    double h = (fi.get_Parameter(BuiltInParameter.FAMILY_HEIGHT_PARAM) ?? type?.get_Parameter(BuiltInParameter.FAMILY_HEIGHT_PARAM)
                        ?? type?.get_Parameter(BuiltInParameter.DOOR_HEIGHT) ?? type?.get_Parameter(BuiltInParameter.WINDOW_HEIGHT))?.AsDouble() ?? 3.0;
                    XYZ mid = lp.Point + XYZ.BasisZ * (h / 2);
                    XYZ n = wall.Orientation.Normalize();
                    var across = Line.CreateBound(mid - n * wall.Width, mid + n * wall.Width);
                    double inWall = 0;
                    foreach (GeometryObject g in wall.get_Geometry(opt))
                        if (g is Solid s && s.Volume > 0)
                        {
                            var hit = s.IntersectWithCurve(across, new SolidCurveIntersectionOptions());
                            for (int i = 0; i < hit.SegmentCount; i++) inWall += hit.GetCurveSegment(i).Length;
                        }
                    if (inWall > wall.Width * 0.5)
                        items.Add(new JObject { ["sentence"] = $"{fi.Category.Name} {fi.Name} doesn't cut its wall (blind opening): delete and place it again", ["ids"] = new JArray(fi.Id.Value, wall.Id.Value), ["at_mm"] = Mm(mid) });
                }
                catch (Exception) { _skipped++; /* an unusual family: counted and reported as skipped, never silent */ }
            }
            return List(items);
        }

        private JObject Clashes(Document doc, List<Element> model)
        {
            // structure, MEP, doors, windows and furniture against each other; walls with walls and joined pairs are left out
            var cats = new HashSet<long> { (long)BuiltInCategory.OST_StructuralColumns, (long)BuiltInCategory.OST_StructuralFraming, (long)BuiltInCategory.OST_DuctCurves,
                (long)BuiltInCategory.OST_PipeCurves, (long)BuiltInCategory.OST_CableTray, (long)BuiltInCategory.OST_Conduit, (long)BuiltInCategory.OST_Furniture,
                (long)BuiltInCategory.OST_Casework, (long)BuiltInCategory.OST_PlumbingFixtures, (long)BuiltInCategory.OST_MechanicalEquipment, (long)BuiltInCategory.OST_Stairs };
            var subjects = model.Where(e => cats.Contains(e.Category.Id.Value)).Take(1500).ToList();
            var seen = new HashSet<string>(); var items = new List<JObject>();
            foreach (Element a in subjects)
            {
                if (items.Count >= _limit) break;
                IEnumerable<ElementId> hits;
                try { hits = new FilteredElementCollector(doc).WhereElementIsNotElementType().WherePasses(new ElementIntersectsElementFilter(a)).ToElementIds(); }
                catch (Exception) { _skipped++; continue; }
                foreach (ElementId bId in hits)
                {
                    Element b = doc.GetElement(bId);
                    if (b?.Category == null || b.Category.CategoryType != CategoryType.Model || JoinGeometryUtils.AreElementsJoined(doc, a, b)) continue;
                    if (a is FamilyInstance fa && (fa.Host?.Id == b.Id || fa.SuperComponent?.Id == b.Id)) continue;
                    string key = string.Join("-", new[] { a.Id.Value, b.Id.Value }.OrderBy(x => x));
                    if (!seen.Add(key)) continue;
                    items.Add(new JObject { ["sentence"] = $"{a.Category.Name} {a.Name} clashes with {b.Category.Name} {b.Name}", ["ids"] = new JArray(a.Id.Value, b.Id.Value), ["at_mm"] = Mm((a.get_BoundingBox(null)?.Min + a.get_BoundingBox(null)?.Max) / 2) });
                }
            }
            return List(items);
        }
    }
}
