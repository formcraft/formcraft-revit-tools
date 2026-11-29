using System;
using Autodesk.Revit.UI;
using Newtonsoft.Json.Linq;
using RevitMCPSDK.API.Base;
using RevitMCPCommandSet.Services.Fmc;

namespace RevitMCPCommandSet.Commands.Fmc
{
    /// <summary>Marked elements' facts for a ticket's fix plan (R3/R6); read-only.</summary>
    public class FmcElementFactsCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcElementFactsHandler _handler => (FmcElementFactsHandler)Handler;

        public FmcElementFactsCommand(UIApplication uiApp) : base(new FmcElementFactsHandler(), uiApp) { }
        public override string CommandName => "fmc_element_facts";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(300000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>A ticket's planned fix applied in one transaction, after a person's yes (R6); behind the lock.</summary>
    public class FmcElementApplyCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcElementApplyHandler _handler => (FmcElementApplyHandler)Handler;

        public FmcElementApplyCommand(UIApplication uiApp) : base(new FmcElementApplyHandler(), uiApp) { }
        public override string CommandName => "fmc_element_apply";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(60000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>Revit's design option sets and options, and the active one (O3); read-only.</summary>
    public class FmcDesignOptionsCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcDesignOptionsHandler _handler => (FmcDesignOptionsHandler)Handler;

        public FmcDesignOptionsCommand(UIApplication uiApp) : base(new FmcDesignOptionsHandler(), uiApp) { }
        public override string CommandName => "fmc_design_options";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(300000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>A schedule set made or updated in the active template or WIP model (F60); behind the lock.</summary>
    public class FmcSchedulesApplyCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcSchedulesHandler _handler => (FmcSchedulesHandler)Handler;

        public FmcSchedulesApplyCommand(UIApplication uiApp) : base(new FmcSchedulesHandler(), uiApp) { }
        public override string CommandName => "fmc_schedules_apply";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(300000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>A list of model edits as one approved batch and one Undo (owner 26 Oct); behind the lock.</summary>
    public class FmcModelEditCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcModelEditHandler _handler => (FmcModelEditHandler)Handler;

        public FmcModelEditCommand(UIApplication uiApp) : base(new FmcModelEditHandler(), uiApp) { }
        public override string CommandName => "fmc_model_edit";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(300000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>Elements' exact geometry in mm (owner 26 Oct); read-only.</summary>
    public class FmcElementGeometryCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcElementGeometryHandler _handler => (FmcElementGeometryHandler)Handler;

        public FmcElementGeometryCommand(UIApplication uiApp) : base(new FmcElementGeometryHandler(), uiApp) { }
        public override string CommandName => "fmc_element_geometry";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(300000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>Starts one of Revit's built-in commands by name (owner 26 Oct); behind the lock (it may act on the selection).</summary>
    public class FmcPostCommandCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcPostCommandHandler _handler => (FmcPostCommandHandler)Handler;

        public FmcPostCommandCommand(UIApplication uiApp) : base(new FmcPostCommandHandler(), uiApp) { }
        public override string CommandName => "fmc_post_command";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(60000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>Revit's built-in commands and whether each can start now (owner 26 Oct); read-only.</summary>
    public class FmcListCommandsCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcPostCommandHandler _handler => (FmcPostCommandHandler)Handler;

        public FmcListCommandsCommand(UIApplication uiApp) : base(new FmcPostCommandHandler(), uiApp) { }
        public override string CommandName => "fmc_list_commands";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = new JObject { ["list"] = true };
                if (!RaiseAndWaitForCompletion(60000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>A new family from a template, saved and opened in the Family Editor (owner 26 Oct).</summary>
    public class FmcFamilyNewCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcFamilyNewHandler _handler => (FmcFamilyNewHandler)Handler;

        public FmcFamilyNewCommand(UIApplication uiApp) : base(new FmcFamilyNewHandler(), uiApp) { }
        public override string CommandName => "fmc_family_new";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(120000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>What Revit does with files: save, open, export, link, import, sync (owner 26 Oct); behind the lock.</summary>
    public class FmcRevitFileCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcRevitFileHandler _handler => (FmcRevitFileHandler)Handler;

        public FmcRevitFileCommand(UIApplication uiApp) : base(new FmcRevitFileHandler(), uiApp) { }
        public override string CommandName => "fmc_revit_file";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(1800000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>A picture of a view or of elements, highlighted, for the AI to see (owner 26 Oct); read-only, rolled back.</summary>
    public class FmcViewImageCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcViewImageHandler _handler => (FmcViewImageHandler)Handler;

        public FmcViewImageCommand(UIApplication uiApp) : base(new FmcViewImageHandler(), uiApp) { }
        public override string CommandName => "fmc_view_image";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(300000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>Read-only model checks with ids, places and a sentence each (owner 26 Oct).</summary>
    public class FmcModelCheckCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcModelCheckHandler _handler => (FmcModelCheckHandler)Handler;

        public FmcModelCheckCommand(UIApplication uiApp) : base(new FmcModelCheckHandler(), uiApp) { }
        public override string CommandName => "fmc_model_check";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(300000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>Elements by category, level, type, comment, mark, workset, phase, box or view (Ogala report); read-only.</summary>
    public class FmcSelectByCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcSelectByHandler _handler => (FmcSelectByHandler)Handler;

        public FmcSelectByCommand(UIApplication uiApp) : base(new FmcSelectByHandler(), uiApp) { }
        public override string CommandName => "fmc_select_by";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(120000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>fmc_select_by_show (build plan item 32): a result set or ids into Revit's selection; UI only, no transaction.</summary>
    public class FmcSelectByShowCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcSelectByShowHandler _handler => (FmcSelectByShowHandler)Handler;

        public FmcSelectByShowCommand(UIApplication uiApp) : base(new FmcSelectByShowHandler(), uiApp) { }
        public override string CommandName => "fmc_select_by_show";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(60000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>undo_ai_batch (owner 27 Oct): posts Revit's Undo for the AI's own batches only (see FmcUndo).</summary>
    public class FmcUndoCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcUndoHandler _handler => (FmcUndoHandler)Handler;

        public FmcUndoCommand(UIApplication uiApp) : base(new FmcUndoHandler(), uiApp) { }
        public override string CommandName => "fmc_undo";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                // UB-1: fmc_undo is a write, so it never guesses the action. undo or redo must be named; anything else is refused.
                string action = _handler.Parameters.Value<string>("action") ?? "";
                if (action != "undo" && action != "redo")
                    throw new Exception($"{CommandName}: [FMC-UNDO-ACTION] action must be \"undo\" or \"redo\" (got \"{action}\"). Nothing was undone. Use undo_ai_batch status to read the list.");
                if (!RaiseAndWaitForCompletion(60000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>What is on Revit's undo list, the AI's and a person's, and how a running undo_ai_batch is doing; read-only.</summary>
    public class FmcUndoStatusCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcUndoHandler _handler => (FmcUndoHandler)Handler;

        public FmcUndoStatusCommand(UIApplication uiApp) : base(new FmcUndoHandler(), uiApp) { }
        public override string CommandName => "fmc_undo_status";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                // Read-only: only status and the UB-2 dry runs (plan, redo_plan) pass; undo and redo never go through this command.
                var asked = parameters ?? new JObject();
                string action = asked.Value<string>("action") ?? "status";
                if (action == "plan" || action == "redo_plan")
                {
                    var p = new JObject { ["action"] = action };
                    foreach (var key in new[] { "batch_id", "count", "document" }) if (asked[key] != null) p[key] = asked[key];
                    _handler.Parameters = p;
                }
                else _handler.Parameters = new JObject { ["action"] = "status" };
                if (!RaiseAndWaitForCompletion(60000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>material_report (owner 27 Oct, a slow model): textures, patterns, unused materials, heavy families; read-only.</summary>
    public class FmcMaterialReportCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcMaterialReportHandler _handler => (FmcMaterialReportHandler)Handler;

        public FmcMaterialReportCommand(UIApplication uiApp) : base(new FmcMaterialReportHandler(), uiApp) { }
        public override string CommandName => "fmc_material_report";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(300000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>render_in_blender's Revit side (owner 27 Oct): a 3D view as FBX plus materials and extent; the model is not changed.</summary>
    public class FmcSceneExportCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcSceneExportHandler _handler => (FmcSceneExportHandler)Handler;

        public FmcSceneExportCommand(UIApplication uiApp) : base(new FmcSceneExportHandler(), uiApp) { }
        public override string CommandName => "fmc_scene_export";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(900000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>The structure's facts from the architecture model or its link (owner 27 Oct); read-only.</summary>
    public class FmcStructFactsCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcStructFactsHandler _handler => (FmcStructFactsHandler)Handler;

        public FmcStructFactsCommand(UIApplication uiApp) : base(new FmcStructFactsHandler(), uiApp) { }
        public override string CommandName => "fmc_struct_facts";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(300000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }

    /// <summary>Checkout status and whether elements are current with central. Read-only. Never checks an element out.</summary>
    public class FmcElemCurrencyCommand : ExternalEventCommandBase
    {
        private static readonly object _lock = new object();
        private FmcElemCurrencyHandler _handler => (FmcElemCurrencyHandler)Handler;

        public FmcElemCurrencyCommand(UIApplication uiApp) : base(new FmcElemCurrencyHandler(), uiApp) { }
        public override string CommandName => "fmc_elem_currency";

        public override object Execute(JObject parameters, string requestId)
        {
            lock (_lock)
            {
                _handler.Parameters = parameters ?? new JObject();
                if (!RaiseAndWaitForCompletion(60000)) throw new TimeoutException($"{CommandName} timed out");
                if (!string.IsNullOrEmpty(_handler.Error)) throw new Exception($"{CommandName}: {_handler.Error}");
                return _handler.Result;
            }
        }
    }
}
