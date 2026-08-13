using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using UnityEditor;
using UnityEngine;
using UnityAITools.Editor.Transport;
using UnityAITools.Editor.Services;

namespace UnityAITools.Editor.Tools
{
    /// <summary>
    /// Handles MCP editor control commands — play/pause/stop, console, refresh, state.
    /// </summary>
    public class EditorHandler : IToolHandler
    {
        public Task<CommandResult> ExecuteAsync(string commandName, string paramsJson)
        {
            var tcs = new TaskCompletionSource<CommandResult>();
            EditorApplication.CallbackFunction callback = null;
            callback = () =>
            {
                EditorApplication.update -= callback;
                try { tcs.SetResult(Execute(commandName, paramsJson)); }
                catch (Exception ex) { tcs.SetResult(new CommandResult { success = false, error = ex.Message }); }
            };
            EditorApplication.update += callback;
            return tcs.Task;
        }

        private CommandResult Execute(string commandName, string paramsJson)
        {
            var p = new ToolParams(paramsJson);

            switch (commandName)
            {
                case "manage_editor": return HandleManageEditor(p);
                case "read_console": return HandleReadConsole(p);
                case "refresh_unity": return HandleRefreshUnity(p);
                case "execute_menu_item": return HandleExecuteMenuItem(p);
                case "get_editor_state": return GetEditorState();
                case "get_project_info": return GetProjectInfo();
                case "get_editor_selection": return GetEditorSelection();
                case "get_project_tags": return GetProjectTags();
                case "get_project_layers": return GetProjectLayers();
                case "get_menu_items": return GetMenuItems();
                default:
                    return new CommandResult { success = false, error = $"Unknown command: {commandName}" };
            }
        }

        private CommandResult HandleManageEditor(ToolParams p)
        {
            var action = p.RequireString("action");

            switch (action)
            {
                case "play":
                    EditorApplication.isPlaying = true;
                    return new CommandResult { success = true, data = new Dictionary<string, object> { { "action", "play" } } };

                case "pause":
                    EditorApplication.isPaused = !EditorApplication.isPaused;
                    return new CommandResult { success = true, data = new Dictionary<string, object> { { "paused", EditorApplication.isPaused } } };

                case "stop":
                    EditorApplication.isPlaying = false;
                    return new CommandResult { success = true, data = new Dictionary<string, object> { { "action", "stop" } } };

                case "get_selection":
                    return GetEditorSelection();

                case "focus":
                    FocusEditorWindow();
                    return new CommandResult
                    {
                        success = true,
                        data = new Dictionary<string, object>
                        {
                            { "action", "focus" },
                            { "is_application_active", UnityEditorInternal.InternalEditorUtility.isApplicationActive }
                        }
                    };

                case "step":
                    EditorApplication.Step();
                    return new CommandResult { success = true, data = new Dictionary<string, object> { { "action", "step" } } };

                case "select":
                    var target = p.GetString("target");
                    if (!string.IsNullOrEmpty(target))
                    {
                        var go = GameObject.Find(target);
                        if (go != null)
                        {
                            Selection.activeGameObject = go;
                            return new CommandResult { success = true, data = new Dictionary<string, object> { { "selected", target } } };
                        }
                        return new CommandResult { success = false, error = $"GameObject not found: {target}" };
                    }
                    return new CommandResult { success = false, error = "Missing target parameter" };

                default:
                    return new CommandResult { success = false, error = $"Unknown editor action: {action}" };
            }
        }

        private CommandResult HandleReadConsole(ToolParams p)
        {
            var types = p.GetStringList("types");
            var count = p.GetInt("count") ?? 10;
            var includeStackTrace = p.GetBool("include_stacktrace") ?? p.GetBool("includeStacktrace") ?? false;
            var format = p.GetString("format", "summary");

            var logs = ConsoleLogCapture.Instance.GetLogs(types, count, includeStackTrace, format);

            return new CommandResult
            {
                success = true,
                data = new Dictionary<string, object>
                {
                    { "logs", logs },
                    { "count", logs.Count },
                    { "is_compiling", EditorApplication.isCompiling },
                    { "is_playing", EditorApplication.isPlaying },
                    { "editor_console_available", EditorConsoleReader.IsAvailable },
                    { "editor_console_diagnostics", EditorConsoleReader.GetDiagnostics() }
                }
            };
        }

        private CommandResult HandleRefreshUnity(ToolParams p)
        {
            var mode = p.GetString("mode", "normal");
            var requestCompile = p.GetString("compile", "request") == "request";
            var wasPlaying = EditorApplication.isPlaying;

            if (wasPlaying)
            {
                // Stop play mode before refresh to avoid transient errors during
                // domain reload from runtime object teardown.
                EditorApplication.isPlaying = false;
            }

            FocusEditorWindow();

            var importOptions = mode == "force"
                ? ImportAssetOptions.ForceUpdate
                : ImportAssetOptions.Default;

            // This is the one place a domain reload is deliberately wanted, so it is also the only
            // place BackgroundReloadForcer is allowed to push one through while Unity is unfocused.
            // Opened before the refresh so the window covers the compile it kicks off.
            ReloadForceWindow.Open();

            AssetDatabase.Refresh(importOptions);

            if (requestCompile)
            {
                AssetDatabase.Refresh(ImportAssetOptions.ForceUpdate);
            }

            var data = new Dictionary<string, object>
            {
                { "refreshed", true },
                { "is_compiling", EditorApplication.isCompiling },
                { "focus_requested", true },
                { "play_mode_stopped", wasPlaying },
                { "is_playing", EditorApplication.isPlaying }
            };

            return new CommandResult { success = true, data = data };
        }

        /// <summary>
        /// Brings the Unity Editor to the OS foreground by focusing a visible EditorWindow.
        /// Solves the problem where Unity in the background doesn't process domain reload.
        /// </summary>
        private static void FocusEditorWindow()
        {
            try
            {
                var sceneView = SceneView.lastActiveSceneView;
                if (sceneView != null)
                {
                    sceneView.Focus();
                    return;
                }

                EditorWindow.FocusWindowIfItsOpen(typeof(SceneView));
            }
            catch
            {
                // Best-effort — if focus fails, the refresh still runs
            }
            finally
            {
                UnityEditorInternal.InternalEditorUtility.RepaintAllViews();
            }
        }

        private CommandResult HandleExecuteMenuItem(ToolParams p)
        {
            var menuPath = p.RequireString("menu_path") ?? p.RequireString("menuPath");
            var result = EditorApplication.ExecuteMenuItem(menuPath);
            return new CommandResult
            {
                success = result,
                data = new Dictionary<string, object>
                {
                    { "menu_path", menuPath },
                    { "executed", result }
                }
            };
        }

        private CommandResult GetEditorState()
        {
            var errorCount = EditorStateProbe.CompileErrorCount;
            var data = new Dictionary<string, object>
            {
                { "is_compiling", EditorApplication.isCompiling },
                { "is_playing", EditorApplication.isPlaying },
                { "is_paused", EditorApplication.isPaused },
                // Safe Mode means C# is broken, this package cannot load, and no command will
                // ever succeed until a human fixes it. The MCP server branches its timeout
                // message on this so the agent stops retrying an unretryable state.
                { "is_safe_mode", EditorStateProbe.IsInSafeMode },
                { "has_compile_errors", errorCount > 0 },
                { "ready_for_tools", EditorStateProbe.ReadyForTools },
                { "unity_version", Application.unityVersion },
                { "platform", Application.platform.ToString() }
            };

            // -1 means the console count could not be read; omit it rather than reporting a
            // negative error count the agent would have to know to interpret.
            if (errorCount >= 0)
                data["compile_error_count"] = errorCount;

            return new CommandResult { success = true, data = data };
        }

        private CommandResult GetProjectInfo()
        {
            return new CommandResult
            {
                success = true,
                data = new Dictionary<string, object>
                {
                    { "project_name", Application.productName },
                    { "company_name", Application.companyName },
                    { "unity_version", Application.unityVersion },
                    { "data_path", Application.dataPath },
                    { "platform", Application.platform.ToString() },
                    { "scripting_backend", PlayerSettings.GetScriptingBackend(EditorUserBuildSettings.selectedBuildTargetGroup).ToString() },
                    { "api_compatibility", PlayerSettings.GetApiCompatibilityLevel(EditorUserBuildSettings.selectedBuildTargetGroup).ToString() }
                }
            };
        }

        private CommandResult GetEditorSelection()
        {
            var selection = Selection.gameObjects;
            var items = new List<Dictionary<string, object>>();
            foreach (var go in selection)
            {
                items.Add(new Dictionary<string, object>
                {
                    { "name", go.name },
                    { "instanceId", go.GetInstanceID() }
                });
            }

            return new CommandResult
            {
                success = true,
                data = new Dictionary<string, object>
                {
                    { "selection", items },
                    { "count", items.Count }
                }
            };
        }

        private CommandResult GetProjectTags()
        {
            var tags = UnityEditorInternal.InternalEditorUtility.tags;
            return new CommandResult
            {
                success = true,
                data = new Dictionary<string, object>
                {
                    { "tags", new List<object>(tags) },
                    { "count", tags.Length }
                }
            };
        }

        private CommandResult GetProjectLayers()
        {
            var layers = new List<Dictionary<string, object>>();
            for (var i = 0; i < 32; i++)
            {
                var name = LayerMask.LayerToName(i);
                if (!string.IsNullOrEmpty(name))
                {
                    layers.Add(new Dictionary<string, object>
                    {
                        { "index", i },
                        { "name", name }
                    });
                }
            }

            return new CommandResult
            {
                success = true,
                data = new Dictionary<string, object>
                {
                    { "layers", layers },
                    { "count", layers.Count }
                }
            };
        }

        private CommandResult GetMenuItems()
        {
            var items = new List<string>();
            // Collect common menu paths that are always available
            var knownPrefixes = new[]
            {
                "File", "Edit", "Assets", "GameObject", "Component", "Window", "Help"
            };

            foreach (var prefix in knownPrefixes)
            {
                items.Add(prefix);
            }

            // Use Unsupported.GetSubmenus to get actual menu items (reflection-based)
            try
            {
                var unsupportedType = typeof(EditorApplication).Assembly.GetType("UnityEditor.Unsupported");
                if (unsupportedType != null)
                {
                    var method = unsupportedType.GetMethod("GetSubmenus",
                        System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.Public);
                    if (method != null)
                    {
                        var allMenus = method.Invoke(null, new object[] { "" }) as string[];
                        if (allMenus != null)
                        {
                            items.Clear();
                            items.AddRange(allMenus);
                        }
                    }
                }
            }
            catch { /* fallback to known prefixes */ }

            return new CommandResult
            {
                success = true,
                data = new Dictionary<string, object>
                {
                    { "menu_items", items },
                    { "count", items.Count }
                }
            };
        }
    }
}
