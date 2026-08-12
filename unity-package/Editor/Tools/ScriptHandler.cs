using System;
using System.Collections.Generic;
using System.IO;
using System.Threading.Tasks;
using UnityEditor;
using UnityEngine;
using UnityAITools.Editor.Transport;
using UnityAITools.Editor.Services;

namespace UnityAITools.Editor.Tools
{
    /// <summary>
    /// Handles MCP commands for creating, reading, editing, and deleting C# scripts.
    /// </summary>
    public class ScriptHandler : IToolHandler
    {
        public Task<CommandResult> ExecuteAsync(string commandName, string paramsJson)
        {
            var tcs = new TaskCompletionSource<CommandResult>();
            EditorApplication.CallbackFunction callback = null;
            callback = () =>
            {
                EditorApplication.update -= callback;
                try
                {
                    tcs.SetResult(Execute(commandName, paramsJson));
                }
                catch (Exception ex)
                {
                    tcs.SetResult(new CommandResult { success = false, error = ex.Message });
                }
            };
            EditorApplication.update += callback;
            return tcs.Task;
        }

        private CommandResult Execute(string commandName, string paramsJson)
        {
            var p = new ToolParams(paramsJson);

            switch (commandName)
            {
                case "create_script": return CreateScript(p);
                case "manage_script": return ManageScript(p);
                case "delete_script": return DeleteScript(p);
                case "get_sha": return GetSha(p);
                case "script_apply_edits": return ApplyScriptEdits(p);
                case "apply_text_edits": return ApplyTextEdits(p);
                case "validate_script": return ValidateScript(p);
                default:
                    return new CommandResult { success = false, error = $"Unknown command: {commandName}" };
            }
        }

        private CommandResult CreateScript(ToolParams p)
        {
            var path = p.RequireString("path");
            var contents = p.RequireString("contents");
            var overwrite = p.GetBool("overwrite") ?? false;

            var fullPath = ProjectPathGuard.ResolveInsideProject(path);

            if (File.Exists(fullPath) && !overwrite)
            {
                return new CommandResult { success = false, error = $"File already exists: {path}. Use overwrite=true to replace." };
            }

            // Ensure directory exists
            var dir = Path.GetDirectoryName(fullPath);
            if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
                Directory.CreateDirectory(dir);

            File.WriteAllText(fullPath, contents);
            AssetDatabase.ImportAsset(path);

            var data = new Dictionary<string, object>
            {
                { "path", path },
                { "created", true }
            };
            AppendValidation(data, path, contents);

            return new CommandResult { success = true, data = data };
        }

        private CommandResult ManageScript(ToolParams p)
        {
            var action = p.RequireString("action");
            var path = p.RequireString("path");

            var fullPath = ProjectPathGuard.ResolveInsideProject(path);

            switch (action)
            {
                case "read":
                    if (!File.Exists(fullPath))
                        return new CommandResult { success = false, error = $"File not found: {path}" };

                    var contents = File.ReadAllText(fullPath);
                    return new CommandResult
                    {
                        success = true,
                        data = new Dictionary<string, object>
                        {
                            { "path", path },
                            { "contents", contents },
                            { "sha", ComputeSha(contents) }
                        }
                    };

                case "info":
                    if (!File.Exists(fullPath))
                        return new CommandResult { success = false, error = $"File not found: {path}" };

                    var fileInfo = new FileInfo(fullPath);
                    return new CommandResult
                    {
                        success = true,
                        data = new Dictionary<string, object>
                        {
                            { "path", path },
                            { "size", fileInfo.Length },
                            { "lastModified", fileInfo.LastWriteTimeUtc.ToString("o") }
                        }
                    };

                default:
                    return new CommandResult { success = false, error = $"Unknown script action: {action}" };
            }
        }

        private CommandResult DeleteScript(ToolParams p)
        {
            var path = p.RequireString("path");
            var fullPath = ProjectPathGuard.ResolveInsideProject(path);

            if (!File.Exists(fullPath))
                return new CommandResult { success = false, error = $"File not found: {path}" };

            AssetDatabase.DeleteAsset(path);

            return new CommandResult
            {
                success = true,
                data = new Dictionary<string, object> { { "deleted", path } }
            };
        }

        private CommandResult GetSha(ToolParams p)
        {
            var path = p.RequireString("path");
            var fullPath = ProjectPathGuard.ResolveInsideProject(path);

            if (!File.Exists(fullPath))
                return new CommandResult { success = false, error = $"File not found: {path}" };

            var contents = File.ReadAllText(fullPath);
            return new CommandResult
            {
                success = true,
                data = new Dictionary<string, object>
                {
                    { "path", path },
                    { "sha", ComputeSha(contents) }
                }
            };
        }

        private static string ComputeSha(string content)
        {
            using (var sha = System.Security.Cryptography.SHA256.Create())
            {
                var bytes = System.Text.Encoding.UTF8.GetBytes(content);
                var hash = sha.ComputeHash(bytes);
                return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
            }
        }

        private CommandResult ApplyScriptEdits(ToolParams p)
        {
            var path = p.RequireString("path");
            var editsRaw = p.GetRaw("edits") as List<object>;
            // Accept both "sha" (server format) and "initial_sha" (legacy)
            var initialSha = p.GetString("sha") ?? p.GetString("initial_sha");
            if (string.IsNullOrEmpty(initialSha))
                return new CommandResult { success = false, error = "Missing 'sha' parameter" };

            var fullPath = ProjectPathGuard.ResolveInsideProject(path);

            if (!File.Exists(fullPath))
                return new CommandResult { success = false, error = $"File not found: {path}" };

            var contents = File.ReadAllText(fullPath);
            var currentSha = ComputeSha(contents);

            if (currentSha != initialSha)
                return new CommandResult { success = false, error = $"SHA mismatch. Expected {initialSha}, got {currentSha}. File was modified externally." };

            if (editsRaw == null || editsRaw.Count == 0)
                return new CommandResult { success = false, error = "No edits provided" };

            foreach (var editObj in editsRaw)
            {
                if (editObj is not Dictionary<string, object> editDict) continue;

                // Accept both "old_text" (server format) and "targetText" (legacy)
                var targetText = editDict.TryGetValue("old_text", out var ot) ? ot?.ToString() : null;
                if (targetText == null)
                    targetText = editDict.TryGetValue("targetText", out var tt) ? tt?.ToString() : null;

                var replacementText = editDict.TryGetValue("new_text", out var nt) ? nt?.ToString() : null;
                if (replacementText == null)
                    replacementText = editDict.TryGetValue("replacementText", out var rt) ? rt?.ToString() : null;

                var exactMatch = editDict.TryGetValue("exactMatch", out var em) && em is bool b ? b : true;

                if (string.IsNullOrEmpty(targetText)) continue;

                if (contents.Contains(targetText))
                {
                    contents = contents.Replace(targetText, replacementText ?? "");
                }
                else if (!exactMatch)
                {
                    // Fallback to ignoring whitespace for matching
                    var normalizedContents = contents.Replace("\r", "").Replace(" ", "");
                    var normalizedTarget = targetText.Replace("\r", "").Replace(" ", "");
                    if (normalizedContents.Contains(normalizedTarget))
                        return new CommandResult { success = false, error = "Could not cleanly apply edit (whitespace mismatch). Use exact text from the file." };
                    else
                        return new CommandResult { success = false, error = "Target text not found in file." };
                }
                else
                {
                    return new CommandResult { success = false, error = "Target text not found in file." };
                }
            }

            File.WriteAllText(fullPath, contents);
            AssetDatabase.ImportAsset(path);

            var data = new Dictionary<string, object>
            {
                { "path", path },
                // The post-edit sha, so a follow-up edit in the same turn does not need a
                // round-trip through get_sha to continue.
                { "sha", ComputeSha(contents) },
                { "editsApplied", editsRaw.Count }
            };
            AppendValidation(data, path, contents);

            return new CommandResult { success = true, data = data };
        }

        private CommandResult ApplyTextEdits(ToolParams p)
        {
            return ApplyScriptEdits(p);
        }

        private CommandResult ValidateScript(ToolParams p)
        {
            var contents = p.RequireString("contents");
            var path = p.GetString("path") ?? "Assets/Scripts/__validation_temp__.cs";

            var data = new Dictionary<string, object> { { "path", path } };
            foreach (var kvp in StructurallyValidateCSharp(contents))
                data[kvp.Key] = kvp.Value;

            return new CommandResult { success = true, data = data };
        }

        /// <summary>
        /// Basic structural validation without triggering a full recompile — brace balance and
        /// the declarations a Unity script is expected to have.
        ///
        /// Returned as a field bag so <see cref="CreateScript"/> and <see cref="ApplyScriptEdits"/>
        /// can merge it straight into their own results. Folding it into the write means the model
        /// sees "you wrote it AND here is what is wrong with it" in one result, instead of having
        /// to remember a follow-up `validate_script` call it frequently skips.
        /// </summary>
        private static Dictionary<string, object> StructurallyValidateCSharp(string contents)
        {
            var issues = new List<Dictionary<string, object>>();

            // Check brace balance
            int braceDepth = 0;
            foreach (var ch in contents)
            {
                if (ch == '{') braceDepth++;
                else if (ch == '}') braceDepth--;
                if (braceDepth < 0) break;
            }
            if (braceDepth != 0)
                issues.Add(new Dictionary<string, object> { { "type", "error" }, { "message", $"Mismatched braces (depth {braceDepth})" } });

            // Check for namespace declaration
            if (!contents.Contains("namespace ") && !contents.Contains("class ") && !contents.Contains("struct "))
                issues.Add(new Dictionary<string, object> { { "type", "warning" }, { "message", "No namespace, class, or struct declaration found" } });

            // Check for using statements at top
            if (!contents.TrimStart().StartsWith("using ") && !contents.TrimStart().StartsWith("//") && !contents.TrimStart().StartsWith("#"))
                issues.Add(new Dictionary<string, object> { { "type", "warning" }, { "message", "Script does not start with using directives" } });

            return new Dictionary<string, object>
            {
                { "validated", true },
                { "valid", issues.Count == 0 },
                { "issues", issues },
                { "issue_count", issues.Count },
                // Stated in every result carrying these fields: a model that reads `valid: true`
                // as "it compiles" will skip refresh_unity and miss real errors.
                { "note", "Basic structural validation only. Full compilation errors are shown after refresh_unity." }
            };
        }

        /// <summary>
        /// Merges structural validation into a write result, for `.cs` files only. Other file
        /// types get `validated: false` rather than a misleading pass.
        /// </summary>
        private static void AppendValidation(Dictionary<string, object> data, string path, string contents)
        {
            if (!path.EndsWith(".cs", StringComparison.OrdinalIgnoreCase))
            {
                data["validated"] = false;
                return;
            }

            foreach (var kvp in StructurallyValidateCSharp(contents))
                data[kvp.Key] = kvp.Value;
        }
    }
}
