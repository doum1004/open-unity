using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using UnityEditor;
using UnityEngine;
using UnityAITools.Editor.Transport;
using UnityAITools.Editor.Tools;
using UnityAITools.Editor.Services;

namespace UnityAITools.Editor.Services
{
    /// <summary>
    /// Background manager for the MCP connection.
    /// Ensures the connection stays alive even if the EditorWindow is closed.
    /// Uses InitializeOnLoad to start automatically and survive assembly reloads.
    /// </summary>
    [InitializeOnLoad]
    public class McpBackgroundService
    {
        public static McpBackgroundService Instance { get; private set; }

        private const string KeyAutoConnect = "UnityAITools_AutoConnect";
        private const string KeyManageAutoRefresh = "UnityAITools_ManageAutoRefresh";

        /// <summary>
        /// When true (default), the session suspends Unity's Auto Refresh while connected so domain
        /// reloads only occur when the agent calls `refresh_unity` — see <see cref="SuspendAutoRefresh"/>.
        ///
        /// Turn this off if you would rather Unity keep compiling on its own schedule and accept
        /// that the MCP connection will drop and reconnect on every script save.
        /// </summary>
        public static bool ManageAutoRefresh
        {
            get => EditorPrefs.GetBool(KeyManageAutoRefresh, true);
            set => EditorPrefs.SetBool(KeyManageAutoRefresh, value);
        }

        /// <summary>
        /// When true, the service will automatically reconnect after domain reloads
        /// and attempt to maintain a persistent connection. Stored in EditorPrefs.
        /// Main thread only — background callers must use <see cref="AutoConnectCached"/>.
        /// </summary>
        public static bool AutoConnect
        {
            get => EditorPrefs.GetBool(KeyAutoConnect, true);
            set
            {
                _autoConnectMirror = value;
                EditorPrefs.SetBool(KeyAutoConnect, value);
            }
        }

        // EditorPrefs may only be touched on the main thread. This mirrors AutoConnect so the
        // background monitor and the WebSocket callbacks — which both run off the main thread —
        // can read the setting without throwing. Kept current by the setter and BackgroundTick.
        private static volatile bool _autoConnectMirror = true;

        /// <summary>
        /// Thread-safe snapshot of <see cref="AutoConnect"/>, safe to read from any thread.
        /// </summary>
        private static bool AutoConnectCached => _autoConnectMirror;

        private static void RefreshAutoConnectMirror()
        {
            _autoConnectMirror = EditorPrefs.GetBool(KeyAutoConnect, true);
        }

        public WebSocketClient Client { get; private set; }

        /// <summary>
        /// 0 = idle, 1 = a connect attempt owns the slot.
        ///
        /// Interlocked rather than a `volatile bool` because two threads race for it: the WebSocket
        /// receive loop (via <c>OnDisconnected</c>) and the 2-second background monitor. `volatile`
        /// gives visibility, not atomicity, so the old `if (!_isConnecting) … _isConnecting = true`
        /// let both threads pass the guard and both dial. That produced two sockets and two
        /// `register` messages; the server evicts the older session by project hash, but its socket
        /// and ping timer linger for up to the 45s ping timeout, and any command already dispatched
        /// to the evicted session dies with it.
        /// </summary>
        private int _connecting;

        public bool IsConnecting => Volatile.Read(ref _connecting) == 1;

        /// <summary>Atomically claims the connect slot. False when another thread already holds it.</summary>
        private bool TryBeginConnect() => Interlocked.CompareExchange(ref _connecting, 1, 0) == 0;

        /// <summary>Releases the connect slot. Idempotent — safe to call from any settle path.</summary>
        private void EndConnect() => Interlocked.Exchange(ref _connecting, 0);
        
        // Define an event for status changes so the UI can update
        public event Action OnStatusChanged;

        private CommandDispatcher _dispatcher;
        private volatile bool _isDisconnectingIntentional = false;
        private volatile bool _wasConnected = false;
        private string _lastServerUrl = "ws://localhost:8091";
        private int _reconnectAttempt = 0;
        private static readonly int[] ReconnectScheduleMs = { 0, 1000, 3000, 5000, 10000, 30000 };

        // Background tick: keeps the editor responsive while unfocused. It no longer refreshes
        // assets — see the note in Setup() on why ambient refreshes were removed.
        private double _lastBackgroundTick;
        private const double BackgroundTickIntervalSec = 1.0;

        // Background reconnect monitor — runs independently of Unity's main thread update loop.
        // This ensures reconnection works even when Unity is unfocused or between domain reloads.
        private CancellationTokenSource _monitorCts;
        private const int MonitorIntervalMs = 2000;

        // SessionState keys — survive domain reloads but not Editor restarts
        private const string KeyWasConnected = "UnityAITools_WasConnected";
        private const string KeyServerUrl = "UnityAITools_ServerUrl";
        private const string KeyRunInBackgroundOverridden = "UnityAITools_RunInBackgroundOverridden";
        private const string KeyPrevRunInBackground = "UnityAITools_PrevRunInBackground";

        static McpBackgroundService()
        {
            // Initialize immediately on domain reload so reconnect does not depend on focus/update ticks.
            // Guard static constructor from hard-failing if Unity is in a transient reload state.
            try
            {
                Initialize();
            }
            catch (Exception ex)
            {
                Debug.LogWarning($"[UnityAITools] Immediate MCP service init deferred: {ex.Message}");
            }
            // Keep a delayed fallback in case Unity isn't fully ready during static init.
            EditorApplication.delayCall += Initialize;
        }

        private static void Initialize()
        {
            if (Instance != null) return;
            Instance = new McpBackgroundService();
            Instance.Setup();
        }

        private void Setup()
        {
            AssemblyReloadEvents.beforeAssemblyReload += OnBeforeAssemblyReload;

            ConsoleLogCapture.Instance.Register();
            _dispatcher = new CommandDispatcher();

            // Register tool handlers
            var gameObjectHandler = new GameObjectHandler();
            _dispatcher.RegisterHandler("manage_gameobject", gameObjectHandler);
            _dispatcher.RegisterHandler("find_gameobjects", gameObjectHandler);

            var scriptHandler = new ScriptHandler();
            _dispatcher.RegisterHandler("create_script", scriptHandler);
            _dispatcher.RegisterHandler("manage_script", scriptHandler);
            _dispatcher.RegisterHandler("delete_script", scriptHandler);
            _dispatcher.RegisterHandler("get_sha", scriptHandler);
            _dispatcher.RegisterHandler("script_apply_edits", scriptHandler);
            _dispatcher.RegisterHandler("apply_text_edits", scriptHandler);
            _dispatcher.RegisterHandler("validate_script", scriptHandler);

            var sceneHandler = new SceneHandler();
            _dispatcher.RegisterHandler("manage_scene", sceneHandler);

            var editorHandler = new EditorHandler();
            _dispatcher.RegisterHandler("manage_editor", editorHandler);
            _dispatcher.RegisterHandler("read_console", editorHandler);
            _dispatcher.RegisterHandler("refresh_unity", editorHandler);
            _dispatcher.RegisterHandler("execute_menu_item", editorHandler);
            _dispatcher.RegisterHandler("get_editor_state", editorHandler);
            _dispatcher.RegisterHandler("get_project_info", editorHandler);
            _dispatcher.RegisterHandler("get_editor_selection", editorHandler);
            _dispatcher.RegisterHandler("get_project_tags", editorHandler);
            _dispatcher.RegisterHandler("get_project_layers", editorHandler);
            _dispatcher.RegisterHandler("get_menu_items", editorHandler);

            var componentHandler = new ComponentHandler();
            _dispatcher.RegisterHandler("manage_components", componentHandler);

            var assetHandler = new AssetHandler();
            _dispatcher.RegisterHandler("manage_asset", assetHandler);

            var materialHandler = new MaterialHandler();
            _dispatcher.RegisterHandler("manage_material", materialHandler);

            var prefabHandler = new PrefabHandler();
            _dispatcher.RegisterHandler("manage_prefabs", prefabHandler);

            var analysisHandler = new AnalysisHandler();
            _dispatcher.RegisterHandler("analyze_scene", analysisHandler);
            _dispatcher.RegisterHandler("inspect_gameobject", analysisHandler);
            _dispatcher.RegisterHandler("get_project_settings", analysisHandler);

            var batchHandler = new BatchHandler(_dispatcher);
            _dispatcher.RegisterHandler("batch_execute", batchHandler);

#if UNITY_AI_TOOLS_TEST_RUNNER
            var testRunnerHandler = new TestRunnerHandler();
            _dispatcher.RegisterHandler("run_tests", testRunnerHandler);
            _dispatcher.RegisterHandler("get_test_job", testRunnerHandler);
#endif

            var uiDebugHandler = new UIDebugHandler();
            _dispatcher.RegisterHandler("capture_editor_window", uiDebugHandler);
            _dispatcher.RegisterHandler("inspect_ui_tree", uiDebugHandler);

            var snapshotHandler = new SnapshotHandler();
            _dispatcher.RegisterHandler("manage_snapshot", snapshotHandler);

            var performanceHandler = new PerformanceHandler();
            _dispatcher.RegisterHandler("analyze_performance", performanceHandler);

            var playTestHandler = new PlayTestHandler();
            _dispatcher.RegisterHandler("simulate_input", playTestHandler);
            _dispatcher.RegisterHandler("read_runtime_state", playTestHandler);
            _dispatcher.RegisterHandler("capture_gameplay", playTestHandler);
            _dispatcher.RegisterHandler("execute_method", playTestHandler);

            // NOTE: mutating commands deliberately do NOT schedule an automatic AssetDatabase
            // refresh any more. Doing so fired a refresh — and therefore a compile and a domain
            // reload — within a second of every script edit, so an agent making five edits caused
            // five reloads and five WebSocket teardowns. It also raced the `refresh_unity` tool:
            // that tool polls until `is_compiling` clears, and an ambient refresh starting midway
            // through made the signal it waits on meaningless.
            //
            // Refreshing is now exclusively the agent's decision, via `refresh_unity`, whose
            // description tells it to call one after editing scripts.

            Client = new WebSocketClient(_dispatcher);
            
            Client.OnConnected += () => {
                EndConnect();
                _reconnectAttempt = 0;
                _wasConnected = true;
                // SessionState and EditorApplication require the main thread;
                // the receive loop may fire this callback from a background thread.
                EditorApplication.delayCall += () =>
                {
                    SessionState.SetBool(KeyWasConnected, true);
                    SessionState.SetString(KeyServerUrl, _lastServerUrl);
                    EditorApplication.update += BackgroundTick;
                    SuspendAutoRefresh();
                    EnsureRunInBackgroundEnabled();
                };
                NotifyStatusChanged();
            };
            
            Client.OnDisconnected += () => {
                EndConnect();
                EditorApplication.delayCall += () => EditorApplication.update -= BackgroundTick;
                NotifyStatusChanged(); 
                
                // Fires from the WebSocket receive loop, so read the cached value.
                if (!_isDisconnectingIntentional && AutoConnectCached)
                {
                    Debug.LogWarning("[UnityAITools] Unintentional disconnect detected, will auto-reconnect");
                    _ = Task.Run(() => TryReconnectingAsync());
                }
                else
                {
                    Debug.Log("[UnityAITools] Intentional disconnect, skipping auto-reconnect");
                }
            };
            
            Client.OnError += (err) => {
                EndConnect();
                Debug.LogWarning($"[UnityAITools] WebSocket error: {err}");
                NotifyStatusChanged(); 
            };

            // Hook into Editor application quitting to clean up
            EditorApplication.quitting += OnQuitting;

            // Auto-reconnect after domain reload (play mode enter/exit).
            // Use Task.Run so this fires even if Unity is currently unfocused.
            _wasConnected = SessionState.GetBool(KeyWasConnected, false);
            if (_wasConnected && AutoConnect)
            {
                var url = SessionState.GetString(KeyServerUrl, _lastServerUrl);
                Debug.Log($"[UnityAITools] Domain reload detected, auto-reconnecting to {url}...");
                _ = Task.Run(() => TryReconnectingAsync());
            }

            // Prime the mirror on the main thread before the monitor starts reading it.
            EditorApplication.delayCall += RefreshAutoConnectMirror;

            // Start the background connection monitor.
            StartMonitor();
        }

        /// <summary>
        /// Runs while connected to keep the editor responsive in background
        /// and auto-refresh assets after MCP commands modify them.
        /// </summary>
        private void BackgroundTick()
        {
            var now = EditorApplication.timeSinceStartup;
            if (now - _lastBackgroundTick < BackgroundTickIntervalSec)
                return;
            _lastBackgroundTick = now;

            // Main thread — safe to re-read EditorPrefs for the background readers.
            RefreshAutoConnectMirror();

            // Force the editor to stay responsive when unfocused
            if (!UnityEditorInternal.InternalEditorUtility.isApplicationActive)
            {
                EditorApplication.QueuePlayerLoopUpdate();
                UnityEditorInternal.InternalEditorUtility.RepaintAllViews();
            }
        }

        /// <summary>
        /// Called by Unity just before a domain reload (script recompilation).
        /// Must tear down the WebSocket synchronously so background threads don't
        /// block the reload — the root cause of Unity hanging when unfocused.
        /// </summary>
        private void OnBeforeAssemblyReload()
        {
            Debug.Log("[UnityAITools] Domain reload imminent — tearing down WebSocket...");
            _monitorCts?.Cancel();
            EditorApplication.update -= BackgroundTick;

            if (Client != null)
            {
                Client.AbortImmediate();
            }
        }

        private void OnQuitting()
        {
            AssemblyReloadEvents.beforeAssemblyReload -= OnBeforeAssemblyReload;
            _monitorCts?.Cancel();
            EditorApplication.update -= BackgroundTick;
            Disconnect();
            ConsoleLogCapture.Instance.Unregister();
        }

        /// <summary>
        /// Initiate a connection from the UI (e.g. Connect button). Safe to call from main thread.
        /// </summary>
        public void Connect(string serverUrl)
        {
            if (Client.IsConnected) return;
            // Claim the slot atomically so a UI click cannot race the background monitor.
            if (!TryBeginConnect()) return;
            _isDisconnectingIntentional = false;
            _lastServerUrl = serverUrl;
            _reconnectAttempt = 0;
            NotifyStatusChanged();
            _ = ConnectGuardedAsync(serverUrl);
        }

        public void Disconnect()
        {
            _isDisconnectingIntentional = true;
            _reconnectAttempt = 0;
            _wasConnected = false;
            EditorApplication.update -= BackgroundTick;
            SessionState.SetBool(KeyWasConnected, false);
            // No agent is waiting on a reload once the session is over.
            ReloadForceWindow.Close();
            RestoreAutoRefreshSetting();
            RestoreRunInBackgroundSetting();
            if (Client != null && Client.IsConnected)
            {
                _ = Client.DisconnectAsync();
            }
        }

        /// <summary>
        /// Attempts to reconnect using exponential backoff. Runs entirely on a background
        /// thread so it works even when Unity is unfocused or between domain reloads.
        ///
        /// The connect slot is claimed for the WHOLE attempt, backoff delay included. Previously
        /// the flag was only set after the delay, so the 2-second monitor would fire a second
        /// attempt while the first was still sleeping — two dials, two sessions on the server.
        /// </summary>
        private async Task TryReconnectingAsync()
        {
            if (_isDisconnectingIntentional || Client.IsConnected) return;
            if (!TryBeginConnect()) return;

            var delayMs = ReconnectScheduleMs[Math.Min(_reconnectAttempt, ReconnectScheduleMs.Length - 1)];
            _reconnectAttempt++;

            Debug.Log($"[UnityAITools] Connection lost. Auto-reconnect attempt #{_reconnectAttempt} in {delayMs}ms...");

            try
            {
                if (delayMs > 0)
                    await Task.Delay(delayMs);

                if (_isDisconnectingIntentional || Client.IsConnected) return;

                NotifyStatusChanged();
                // ConnectAsync is thread-safe — ClientWebSocket.ConnectAsync works off the main thread.
                await Client.ConnectAsync(_lastServerUrl);
            }
            finally
            {
                // Release on every path. OnConnected/OnDisconnected/OnError also release, and
                // EndConnect is idempotent, so a double release is harmless — but a connect that
                // throws before firing any callback would otherwise wedge the slot shut forever.
                EndConnect();
            }
        }

        /// <summary>
        /// Connect on behalf of <see cref="Connect"/>, which has already claimed the slot.
        /// Mirrors the release discipline of <see cref="TryReconnectingAsync"/>.
        /// </summary>
        private async Task ConnectGuardedAsync(string serverUrl)
        {
            try
            {
                await Client.ConnectAsync(serverUrl);
            }
            finally
            {
                EndConnect();
            }
        }

        /// <summary>
        /// Starts a long-running background monitor that periodically checks the connection
        /// and triggers reconnection if needed — independent of Unity's main thread update loop.
        /// This is the key fix: reconnection now works when Unity is unfocused.
        /// </summary>
        private void StartMonitor()
        {
            _monitorCts?.Cancel();
            _monitorCts = new CancellationTokenSource();
            _ = Task.Run(() => ConnectionMonitorAsync(_monitorCts.Token));
        }

        private async Task ConnectionMonitorAsync(CancellationToken token)
        {
            Debug.Log("[UnityAITools] Background connection monitor started");
            while (!token.IsCancellationRequested)
            {
                try
                {
                    await Task.Delay(MonitorIntervalMs, token);

                    // If we should be connected but aren't, trigger a reconnect.
                    // TryReconnectingAsync claims the slot atomically, so this check is only a cheap
                    // early-out — it is not what prevents a concurrent dial.
                    if (!_isDisconnectingIntentional && !Client.IsConnected && !IsConnecting && _wasConnected && AutoConnectCached)
                    {
                        Debug.Log("[UnityAITools] Monitor: connection lost, triggering reconnect...");
                        await TryReconnectingAsync();
                    }

                    // Wake the editor so EditorApplication.update / delayCall
                    // keep firing even when Unity is unfocused.
                    // Heavy-duty reload forcing is handled by BackgroundReloadForcer.
                    try { EditorApplication.QueuePlayerLoopUpdate(); }
                    catch { /* May fail during domain reload */ }
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch (Exception ex)
                {
                    Debug.LogWarning($"[UnityAITools] Monitor error: {ex.Message}");
                }
            }
            Debug.Log("[UnityAITools] Background connection monitor stopped");
        }

        private void NotifyStatusChanged()
        {
            // Fire event on main thread
            var callback = new EditorApplication.CallbackFunction(() => OnStatusChanged?.Invoke());
            EditorApplication.delayCall += callback;
        }

        private static void RestoreAutoRefreshSetting()
        {
            if (!SessionState.GetBool("UnityAITools_AutoRefreshOverridden", false)) return;

            var saved = SessionState.GetInt("UnityAITools_PrevAutoRefreshMode", 1);
            EditorPrefs.SetInt("kAutoRefreshMode", saved);
            SessionState.SetBool("UnityAITools_AutoRefreshOverridden", false);
            Debug.Log($"[UnityAITools] Auto Refresh restored to mode {saved}");
        }

        private static void RestoreRunInBackgroundSetting()
        {
            if (!SessionState.GetBool(KeyRunInBackgroundOverridden, false)) return;

            var saved = SessionState.GetBool(KeyPrevRunInBackground, false);
            PlayerSettings.runInBackground = saved;
            SessionState.SetBool(KeyRunInBackgroundOverridden, false);
            Debug.Log($"[UnityAITools] Run In Background restored to {saved}");
        }

        /// <summary>
        /// Suspends Unity's Auto Refresh (mode 0) for the duration of the MCP session, so script
        /// compilation — and therefore domain reload — happens only when the agent asks for it via
        /// `refresh_unity`. The previous value is saved and restored on disconnect.
        ///
        /// This deliberately inverts what this method used to do. It previously forced Auto Refresh
        /// to mode 1 ("always"), on the reasoning that a deferred reload stalls until the user
        /// alt-tabs back to Unity. But mode 1 means *every file the user saves in their IDE*
        /// immediately triggers a recompile and a domain reload, and a domain reload tears down the
        /// WebSocket. That made the connection drop constantly during ordinary editing — the exact
        /// instability this package was reported to have.
        ///
        /// Suspending instead makes reloads deterministic: they happen when `refresh_unity` runs
        /// and at no other time, so the agent knows precisely when the connection will cycle.
        /// Explicit <c>AssetDatabase.Refresh()</c> is unaffected by this preference, so the tool
        /// keeps working exactly as before.
        ///
        /// The trade-off is real and belongs in front of the user: while connected, their own edits
        /// will not compile until something requests a refresh. <see cref="ManageAutoRefresh"/>
        /// exists so they can opt out.
        /// </summary>
        /// <summary>
        /// Re-applies the current <see cref="ManageAutoRefresh"/> setting to a live session, so
        /// toggling the preference takes effect immediately instead of at the next connect.
        /// Does nothing when no session is active — there is nothing to suspend or restore.
        /// </summary>
        public static void ApplyAutoRefreshPolicy()
        {
            var connected = Instance?.Client?.IsConnected ?? false;
            if (!connected) return;

            if (ManageAutoRefresh) SuspendAutoRefresh();
            else RestoreAutoRefreshSetting();
        }

        private static void SuspendAutoRefresh()
        {
            if (!ManageAutoRefresh) return;

            const string key = "kAutoRefreshMode";
            const string savedKey = "UnityAITools_PrevAutoRefreshMode";
            var current = EditorPrefs.GetInt(key, 1);

            // 0 = Disabled, 1 = Enabled (always), 2 = Enabled Outside Playmode
            if (current == 0) return;

            if (!SessionState.GetBool("UnityAITools_AutoRefreshOverridden", false))
            {
                SessionState.SetInt(savedKey, current);
                SessionState.SetBool("UnityAITools_AutoRefreshOverridden", true);
            }

            EditorPrefs.SetInt(key, 0);
            Debug.Log(
                $"[UnityAITools] Auto Refresh suspended (was mode {current}) so domain reloads only " +
                "happen when the agent calls refresh_unity. Restored on disconnect.");
        }

        /// <summary>
        /// Ensures play mode continues running even when Unity loses focus.
        /// This prevents background automation sessions from effectively stalling.
        /// The previous value is saved and restored on disconnect.
        /// </summary>
        private static void EnsureRunInBackgroundEnabled()
        {
            if (PlayerSettings.runInBackground) return;

            if (!SessionState.GetBool(KeyRunInBackgroundOverridden, false))
            {
                SessionState.SetBool(KeyPrevRunInBackground, PlayerSettings.runInBackground);
                SessionState.SetBool(KeyRunInBackgroundOverridden, true);
            }

            PlayerSettings.runInBackground = true;
            Debug.Log("[UnityAITools] Enabled PlayerSettings.runInBackground for MCP compatibility");
        }

        /// <summary>
        /// Executes a tool command locally (bypasses WebSocket) — used for UI-initiated captures
        /// like annotated screenshots where no round-trip to the MCP server is needed.
        /// </summary>
        public Task<CommandResult> ExecuteToolDirectAsync(string commandName, string paramsJson)
        {
            return _dispatcher.DispatchAsync(commandName, paramsJson);
        }
    }
}
