using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text.Json;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Threading;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Input;
using System.Windows.Controls.Primitives;
using System.Threading;
using System.Text;

namespace WhaleLauncher.Views
{
    public partial class PluginMarketPage : UserControl
    {
        private const string DisclaimerResource = "WhaleLauncher.PluginDisclaimer.md";
        private const string DisclaimerAckPath = "plugins.disclaimer.acknowledged";
        private const string DisclaimerHashPath = "plugins.disclaimer.documentHash";
        private static readonly TimeSpan CatalogCacheTtl = TimeSpan.FromMinutes(15);

        private readonly PluginMarket _market;
        private readonly RuntimeSupervisor _sup;
        private readonly string _version;
        private PluginInfo[] _catalog = [];
        private Dictionary<int, PluginFeedback> _feedback = new();
        private Dictionary<string, MarketFavorite> _favorites = new();
        private string _category = "";
        private bool _showInstalled;
        private bool _pluginsEnabled;
        private bool _featureStateKnown;
        private bool _busy;
        private PluginReadmeView _detailReadme;
        private PluginInfo _detailInfo;
        private double _listScrollOffset;
        private readonly List<Border> _cards = new();
        private TextBlock _emptyCardMessage;
        private double _cardGridWidth = double.NaN;
        private double _cardHeight;
        private int _cardColumns;
        private PluginDisclaimerGate _gate;
        private readonly List<GateOverride> _gateOverrides = new();
        private int _visitToken;
        private bool _contentBlocked;
        private DateTime _catalogCacheStampUtc = DateTime.MinValue;
        private bool _catalogRefreshInFlight;

        private sealed record GateOverride(FrameworkElement Element, bool Enabled, Effect Effect);
        private sealed record PluginPermissionSelection(string[] Providers, string[] Calls, string[] DataAccess);

        private sealed class PermissionChooser
        {
            private readonly List<(CheckBox Box, string Name)> _providers = new();
            private readonly List<(CheckBox Box, string Name)> _calls = new();
            private readonly List<(CheckBox Box, string Name)> _dataAccess = new();

            internal StackPanel Root { get; } = new();

            internal void AddProvider(CheckBox box, string name) { _providers.Add((box, name)); Root.Children.Add(box); }
            internal void AddCall(CheckBox box, string name) { _calls.Add((box, name)); Root.Children.Add(box); }
            internal void AddDataAccess(CheckBox box, string name) { _dataAccess.Add((box, name)); Root.Children.Add(box); }

            internal PluginPermissionSelection Selected() => new(
                _providers.Where(item => item.Box.IsChecked == true).Select(item => item.Name).ToArray(),
                _calls.Where(item => item.Box.IsChecked == true).Select(item => item.Name).ToArray(),
                _dataAccess.Where(item => item.Box.IsChecked == true).Select(item => item.Name).ToArray());
        }

        internal PluginMarketPage(PluginMarket market, string version, RuntimeSupervisor sup)
        {
            _market = market;
            _sup = sup;
            _version = version;
            InitializeComponent();
            // 可用宽度以 ScrollViewer 视口为准：滚动条出现/消失时视口已经扣掉滚动条，
            // 再手动减一次 VerticalScrollBarWidth 会少算一列宽度或横向溢出。
            MarketScroll.SizeChanged += (_, _) => ApplyCardGrid(MarketScroll.ViewportWidth);
            MarketScroll.ScrollChanged += OnMarketScrollChanged;
            Loaded += OnPageLoaded;
            Unloaded += OnPageUnloaded;
            UpdateSearchChrome();
            ApplyPluginGate();
        }

        private void OnPageLoaded(object sender, RoutedEventArgs e)
        {
            // 缓存页重入也会走 Loaded：每次进入都重新读取确认状态，不靠内存记忆。
            var token = ++_visitToken;
            DisposeGate();
            var (_, hash) = LoadDisclaimer();
            if (HasCachedDisclaimerAcknowledgement(hash)) UnblockContent();
            else BlockContent();
            _ = InitializePageAsync(token);
        }

        private void OnPageUnloaded(object sender, RoutedEventArgs e)
        {
            // 异步读写可能迟到：代次失效后不允许再解锁 / 重新装回门禁。
            _visitToken++;
            DisposeGate();
            UnblockContent();
        }

        private async Task InitializePageAsync(int token)
        {
            await Task.WhenAll(LoadFeatureStateAsync(token), EnsureDisclaimerAsync(token), LoadMarketAsync(token));
        }

        private async Task LoadFeatureStateAsync(int token)
        {
            try
            {
                var config = await _sup.ReadConfigurationAsync("/api/features");
                if (token != _visitToken) return;
                _featureStateKnown = config.Ok && config.Prop("features").ValueKind == JsonValueKind.Array;
                if (_featureStateKnown)
                    _pluginsEnabled = config.Prop("features").EnumerateArray()
                        .Any(f => f.GetProperty("key").GetString() == "plugins" && f.GetProperty("value").ValueKind == JsonValueKind.True);
                else
                    _pluginsEnabled = false;
                UpdatePluginsToggle();
                ApplyPluginGate();
                Render();
                if (DetailPanel.Visibility == Visibility.Visible && _detailInfo != null)
                    ShowPluginDetail(_detailInfo);
                if (!_featureStateKnown)
                    Status.Text = "内核未启动或插件总开关不可读；安装、更新和启用已暂时禁用。";
            }
            catch
            {
                if (token == _visitToken)
                {
                    _featureStateKnown = false;
                    _pluginsEnabled = false;
                    UpdatePluginsToggle();
                    ApplyPluginGate();
                    Render();
                    Status.Text = "读取插件总开关失败；安装、更新和启用已暂时禁用。";
                }
            }
        }

        private async Task LoadMarketAsync(int token)
        {
            if (_catalog.Length == 0)
            {
                var cached = LoadCatalogCache();
                if (cached.Length > 0 && token == _visitToken)
                {
                    _catalog = cached;
                    Render();
                }
            }
            if (token != _visitToken) return;
            if (_catalog.Length > 0 && HasPluginCatalogEntries(_catalog)
                && DateTime.UtcNow - _catalogCacheStampUtc <= CatalogCacheTtl)
            {
                _ = RefreshMarketDataAsync(_catalog);
                return;
            }
            // 有旧缓存时先展示，再后台更新；只有首次没有任何目录时才让页面等待网络。
            if (_catalog.Length == 0) await RefreshCatalog();
            else _ = RefreshCatalog(background: true);
        }

        private async Task EnsureDisclaimerAsync(int token)
        {
            var (text, hash) = LoadDisclaimer();
            var readOk = false;
            var acknowledgedRaw = false;
            var storedHash = "";
            try
            {
                var config = await _sup.ReadConfigurationAsync("/api/config");
                if (token != _visitToken) return;
                readOk = TryReadDisclaimerAck(config, out acknowledgedRaw, out storedHash);
                if (!readOk) Status.Text = "读取免责声明确认状态失败，需要重新阅读。";
            }
            catch (Exception ex)
            {
                if (token != _visitToken) return;
                Status.Text = "读取免责声明确认状态失败，需要重新阅读：" + ex.Message;
            }
            if (token != _visitToken) return;

            var hashMatches = string.Equals(storedHash, hash, StringComparison.OrdinalIgnoreCase);
            if (readOk && acknowledgedRaw && hashMatches)
            {
                UnblockContent();
                TryMigrateLegacyThemeAfterGate();
                return;
            }
            if (readOk && acknowledgedRaw && !hashMatches)
            {
                // 正文更新：旧确认自动失效；用同一配置通道把确认字段复位（失败也不放行）。
                _ = ResetStaleAcknowledgementAsync(token);
            }
            ShowDisclaimerGate(text, hash, token);
        }

        /// <summary>严格读取：只有落盘/接口里的布尔 true 且是当前正文的摘要才算已读。</summary>
        private static bool TryReadDisclaimerAck(ApiResult config, out bool acknowledged, out string hash)
        {
            acknowledged = false;
            hash = "";
            if (!config.Ok || config.Root.ValueKind != JsonValueKind.Object) return false;
            var root = config.Root;
            if (root.TryGetProperty("config", out var wrapped))
            {
                if (wrapped.ValueKind != JsonValueKind.Object) return true;
                root = wrapped;
            }
            return TryReadDisclaimerAck(root, out acknowledged, out hash);
        }

        private bool HasCachedDisclaimerAcknowledgement(string expectedHash)
        {
            try
            {
                var path = ConfigurationPath.Resolve(_sup.BaseDir);
                if (!File.Exists(path)) return false;
                using var document = JsonDocument.Parse(File.ReadAllText(path).TrimStart('\uFEFF'));
                return document.RootElement.ValueKind == JsonValueKind.Object
                    && TryReadDisclaimerAck(document.RootElement, out var acknowledged, out var storedHash)
                    && acknowledged
                    && string.Equals(storedHash, expectedHash, StringComparison.OrdinalIgnoreCase);
            }
            catch
            {
                return false;
            }
        }

        private static bool TryReadDisclaimerAck(JsonElement root, out bool acknowledged, out string hash)
        {
            acknowledged = false;
            hash = "";
            if (root.ValueKind != JsonValueKind.Object) return false;
            if (!root.TryGetProperty("plugins", out var plugins) || plugins.ValueKind != JsonValueKind.Object) return true;
            if (!plugins.TryGetProperty("disclaimer", out var disclaimer) || disclaimer.ValueKind != JsonValueKind.Object) return true;
            acknowledged = disclaimer.TryGetProperty("acknowledged", out var flag) && flag.ValueKind == JsonValueKind.True;
            if (disclaimer.TryGetProperty("documentHash", out var stored) && stored.ValueKind == JsonValueKind.String)
                hash = stored.GetString() ?? "";
            return true;
        }

        private async Task ResetStaleAcknowledgementAsync(int token)
        {
            try
            {
                var result = await _sup.PatchConfigurationAsync(new Dictionary<string, object>
                {
                    [DisclaimerAckPath] = false,
                });
                if (token != _visitToken) return;
                if (!result.Ok) Status.Text = "免责声明已更新；旧确认状态重置失败，但仍需重新阅读。";
            }
            catch (Exception ex)
            {
                if (token == _visitToken) Status.Text = "免责声明已更新；旧确认状态重置失败，但仍需重新阅读：" + ex.Message;
            }
        }

        private void ShowDisclaimerGate(string text, string hash, int token)
        {
            if (_gate != null) return;
            // 缓存文件可能过期或还没写入；复核发现未确认时再补上门禁。
            BlockContent();
            var gate = new PluginDisclaimerGate(text, () => SaveAcknowledgementAsync(hash, token));
            gate.Accepted += () => OnDisclaimerAccepted(gate, token);
            _gate = gate;
            GateHost.Children.Add(gate);
            GateHost.Visibility = Visibility.Visible;
        }

        private async Task<(bool Ok, string Error)> SaveAcknowledgementAsync(string hash, int token)
        {
            if (token != _visitToken) return (false, "页面已离开，请重新进入后再确认。");
            try
            {
                var result = await _sup.PatchConfigurationAsync(new Dictionary<string, object>
                {
                    [DisclaimerAckPath] = true,
                    [DisclaimerHashPath] = hash,
                });
                if (token != _visitToken) return (false, "页面已离开，请重新进入后再确认。");
                if (!result.Ok) return (false, Api.Message(result));
                // 写盘接口不保证事务：写完再按接口/落盘实际值读回核对，确认严格 true 且摘要匹配才放行。
                var check = await _sup.ReadConfigurationAsync("/api/config");
                if (token != _visitToken) return (false, "页面已离开，请重新进入后再确认。");
                if (!TryReadDisclaimerAck(check, out var acknowledged, out var storedHash))
                    return (false, "保存后读取确认状态失败。");
                if (!acknowledged || !string.Equals(storedHash, hash, StringComparison.OrdinalIgnoreCase))
                    return (false, "配置未按预期保存，请重试。");
                return (true, "");
            }
            catch (Exception ex)
            {
                return (false, ex.Message);
            }
        }

        private void OnDisclaimerAccepted(PluginDisclaimerGate gate, int token)
        {
            if (!Dispatcher.CheckAccess())
            {
                _ = Dispatcher.BeginInvoke(new Action(() => OnDisclaimerAccepted(gate, token)));
                return;
            }
            if (token != _visitToken) return;
            if (!ReferenceEquals(_gate, gate)) return;
            DisposeGate();
            UnblockContent();
            TryMigrateLegacyThemeAfterGate();
            Status.Text = "免责声明已确认。";
        }

        private void DisposeGate()
        {
            var gate = _gate;
            _gate = null;
            if (GateHost != null) GateHost.Children.Clear();
            if (GateHost != null) GateHost.Visibility = Visibility.Collapsed;
            gate?.Dispose();
        }

        private void BlockContent()
        {
            if (_contentBlocked) return;
            // 文档菜单是独立弹层，不关掉会浮在门禁覆盖层上面。
            SetDocumentsExpanded(false);
            foreach (var element in new FrameworkElement[] { ListPanel, DetailPanel })
            {
                _gateOverrides.Add(new GateOverride(element, element.IsEnabled, element.Effect));
                element.IsEnabled = false;
                element.Effect = new BlurEffect { Radius = 8 };
            }
            _contentBlocked = true;
        }

        private void UnblockContent()
        {
            foreach (var item in _gateOverrides)
            {
                item.Element.IsEnabled = item.Enabled;
                item.Element.Effect = item.Effect;
            }
            _gateOverrides.Clear();
            _contentBlocked = false;
        }

        private static (string Text, string Hash) LoadDisclaimer()
        {
            byte[] raw;
            using (var stream = typeof(PluginMarketPage).Assembly.GetManifestResourceStream(DisclaimerResource))
            {
                if (stream == null)
                {
                    const string fallback = "免责声明文档缺失，请修复启动器安装后再进入插件页。";
                    return (fallback, Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(fallback))).ToLowerInvariant());
                }
                using var buffer = new MemoryStream();
                stream.CopyTo(buffer);
                raw = buffer.ToArray();
            }
            // 用规范换行后的正文做确定性摘要：跨平台构建不因 CRLF 变化而误判「正文更新」。
            var text = Encoding.UTF8.GetString(raw).TrimStart('\uFEFF').Replace("\r\n", "\n").Replace('\r', '\n');
            var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant();
            var display = Regex.Replace(text, @"(?m)^#{1,6} |^```.*$|\*\*|`", "");
            return (display, hash);
        }

        private LauncherTheme ReadTheme(PluginInfo info) => LauncherThemes.Parse(_market.ThemeBytes(info));

        private bool ThemeActive(PluginInfo info)
        {
            // 已安装包被覆盖更新时，仍可停用/卸载这个 ID 当前生效的快照。
            return info?.IsTheme == true && Appearance.ActiveTheme != null
                && string.Equals(Appearance.ThemeOwner, info.Id, StringComparison.Ordinal);
        }

        /// <summary>把旧版独立 launcher-theme.json 迁成 0 级纯数据插件，保留原文件；重复调用幂等。</summary>
        private string MigrateLegacyTheme(LauncherTheme active)
        {
            if (active == null) return "";
            var digest = LauncherThemes.VisualDigest(active);
            if (digest.Length < 8) return "";
            var id = "legacy-theme-" + digest[..8];
            if (_market.Installed().Any(info => string.Equals(info.Id, id, StringComparison.Ordinal))) return id;
            var copy = new LauncherTheme
            {
                Id = id,
                Name = string.IsNullOrWhiteSpace(active.Name) ? "本机旧版主题" : active.Name,
                Author = "本机迁移",
                Version = "1.0.0",
                FontFamily = active.FontFamily,
                FontScale = active.FontScale,
                Corner = active.Corner,
                Spacing = active.Spacing,
                DialogSurface = active.DialogSurface,
                DialogBorder = active.DialogBorder,
                DialogCorner = active.DialogCorner,
            };
            foreach (var pair in active.Colors) copy.Colors[pair.Key] = pair.Value;
            var manifest = JsonSerializer.SerializeToUtf8Bytes(new
            {
                format = "whale-plugin/1",
                level = 0,
                id,
                name = copy.Name,
                author = copy.Author,
                version = copy.Version,
                minAppVersion = "4.3.0",
                description = "从旧版独立主题迁移，纯数据显示，无执行体与系统权限",
                entry = "theme.json",
                runtime = "theme-data",
                provides = new Dictionary<string, object>(),
                calls = Array.Empty<string>(),
            });
            var theme = LauncherThemes.ToJsonBytes(copy);
            using var buffer = new MemoryStream();
            using (var zip = new ZipArchive(buffer, ZipArchiveMode.Create, leaveOpen: true))
            {
                using (var entry = zip.CreateEntry("plugin.json").Open()) entry.Write(manifest);
                using (var entry = zip.CreateEntry("theme.json").Open()) entry.Write(theme);
            }
            return _market.InstallThemePackage(buffer.ToArray());
        }

        /// <summary>免责声明放行后才迁移旧主题；已有插件所有权或已匹配到已安装主题时不新增 legacy 卡。</summary>
        private void TryMigrateLegacyThemeAfterGate()
        {
            try
            {
                var active = Appearance.ActiveTheme;
                if (active == null) return;
                if (!string.IsNullOrEmpty(Appearance.ThemeOwner)) return;
                var id = MigrateLegacyTheme(active);
                if (id.Length > 0) Appearance.SetThemeOwner(id);
                Render();
            }
            catch { /* 旧主题仍可继续生效；迁移失败留到下次明确进入 */ }
        }

        private static string PermissionLabel(PluginInfo info) =>
            PluginMarket.LevelName(info.Level) ?? "未知等级";

        private static string CapabilityDetails(PluginInfo info) =>
            "提供：" + string.Join("、", info.Provides.Select(pair => $"{pair.Key}（{pair.Value.Mode} / {pair.Value.Scope}"
                + (pair.Value.IntervalSeconds is int seconds ? $" / {seconds} 秒" : "") + "）"))
            + "\n调用：" + (info.Calls.Length == 0 ? "无" : string.Join("、", info.Calls.Select(call =>
                PluginMarket.HostCallEnabled(call) ? CallDisclosure(call) : call + "（宿主未开放，不会授权）")))
            + (info.RequiresChatAccess ? "\n3 级聊天访问：读当前会话消息；按 dataAccess 可能读系统提示词或最近 12 条历史；可在发送前改写回复、或在生成前参与是否回复的判断（受限 Wasm，不能联网、读写文件或执行命令）" : "")
            + (info.RequiresChatAccess ? "\n额外聊天数据：" + (info.DataAccess is { Length: > 0 } access
                ? string.Join("、", access.Select(ChatDataDisclosure)) : "无") : "")
            // 4 级没有单独的聊天确认弹窗，但 dataAccess 仍要在授权披露里单列，不能只写进文档。
            + (!info.RequiresChatAccess && info.DataAccess is { Length: > 0 } extra
                ? "\n额外聊天数据（随完整系统权限确认）：" + string.Join("、", extra.Select(ChatDataDisclosure)) : "");

        private static string ChatDataDisclosure(string access) => access switch
        {
            "chat.history" => "当前会话最近 12 条聊天记录（chat.history）",
            "model.prompt" => "本轮系统提示词（model.prompt）",
            _ => access,
        };

        private static string CallDisclosure(string call) => call switch
        {
            "search.query@1" => "search.query@1（联网检索，可能产生服务商费用）",
            "model.complete@1" => "model.complete@1（调用当前模型，按服务商规则计费）",
            "status.read@1" => "status.read@1（读取版本与运行状态）",
            "digest.status@1" => "digest.status@1（读取消息汇总状态）",
            "diary.status@1" => "diary.status@1（读取日记生成状态）",
            "digest.generate@1" => "digest.generate@1（生成消息汇总，走模型计费）",
            "diary.generate@1" => "diary.generate@1（生成日记，走模型计费）",
            "diary.read@1" => "diary.read@1（读取日记正文）",
            "memory.recent@1" => "memory.recent@1（读取当前会话最近消息）",
            "memory.recall@1" => "memory.recall@1（检索长期记忆）",
            "memory.write@1" => "memory.write@1（写入长期记忆）",
            "reminders.list@1" => "reminders.list@1（读取提醒清单）",
            "reminders.rules@1" => "reminders.rules@1（读取提醒规则与今日额度）",
            "reminders.create@1" => "reminders.create@1（写一条提醒，到点由桥接发送）",
            "reminders.cancel@1" => "reminders.cancel@1（取消一条提醒）",
            "stickers.status@1" => "stickers.status@1（读取表情包状态）",
            "stickers.enqueue@1" => "stickers.enqueue@1（排队发一张表情包）",
            "contacts.search@1" => "contacts.search@1（搜索联系人/群）",
            "contacts.get@1" => "contacts.get@1（读取单个联系人）",
            "contacts.list@1" => "contacts.list@1（读取联系人列表）",
            "moments.latest@1" => "moments.latest@1（读取最近一次朋友圈快照）",
            "moments.snapshot@1" => "moments.snapshot@1（读取朋友圈快照）",
            "moments.request@1" => "moments.request@1（请求刷新朋友圈）",
            "moments.action@1" => "moments.action@1（对朋友圈点赞/评论）",
            "moments.result@1" => "moments.result@1（读取朋友圈操作结果）",
            "moments.publish@1" => "moments.publish@1（发表朋友圈）",
            "moments.settings@1" => "moments.settings@1（读取朋友圈设置）",
            "persona.read@1" => "persona.read@1（读取人设摘要）",
            "persona.write@1" => "persona.write@1（修改人设）",
            "settings.read@1" => "settings.read@1（读取设置）",
            "settings.write@1" => "settings.write@1（修改设置）",
            "features.read@1" => "features.read@1（读取功能开关）",
            "features.control@1" => "features.control@1（临时禁用部分运行时功能；不修改基础配置）",
            "care.decide@1" => "care.decide@1（判定当前是否该主动搭话）",
            "wechat.status@1" => "wechat.status@1（读取微信网关状态）",
            "bridge.status@1" => "bridge.status@1（读取桥接在线状态）",
            "plugins.status@1" => "plugins.status@1（读取已安装插件摘要）",
            "message.send@1" => "message.send@1（向微信排队发送消息；排队不等于已送达）",
            "message.sendCover@1" => "message.sendCover@1（向微信排队发送语音封面；独立授权，排队不等于已送达）",
            "message.sendImage@1" => "message.sendImage@1（向微信排队发送图片；独立授权，排队不等于已送达）",
            "message.status@1" => "message.status@1（按插件归属查询发送回执；未确认不算送达）",
            "process.start@1" => "process.start@1（启动宿主受管后台进程；停用、撤权或超时会终止）",
            "process.status@1" => "process.status@1（查询本插件受管进程状态）",
            "process.cancel@1" => "process.cancel@1（取消本插件受管进程）",
            "voice.settings@1" => "voice.settings@1（只读本轮语音配置与预设，不读取密钥）",
            "care.context@1" => "care.context@1（只读官方主动搭话目标、时段、频率和主人策略）",
            "relay.start@1" => "relay.start@1（启动宿主受管的本机 API 转发监听）",
            "relay.status@1" => "relay.status@1（查询本插件受管转发状态）",
            "relay.stop@1" => "relay.stop@1（停止本插件受管转发）",
            _ => call + "（未识别的宿主能力；按外部副作用处理，默认不授权）",
        };

        private static string ProviderDisclosure(string provider) => provider switch
        {
            "tool.run@1" => "手动运行工具",
            "chat.handle@1" => "全接管回复",
            "chat.generate@1" => "替换本轮模型生成",
            "chat.reply@1" => "改写回复草稿",
            "chat.received@1" => "观察收到的新消息",
            "chat.pre_reply@1" => "回复前放行、跳过或唤醒",
            "chat.prompt@1" => "改写本轮系统提示词",
            "chat.before_send@1" => "发送前改写最终文本",
            "chat.search@1" => "替换或增强联网检索",
            "chat.dispatched@1" => "观察回复发送结果",
            "task.tick@1" => "定时任务",
            "app.start@1" => "插件启动通知",
            "app.stop@1" => "插件停机通知",
            _ => "插件声明能力",
        };

        private PermissionChooser CreatePermissionChooser(PluginInfo info, PluginGrantSummary approved,
            bool editable, string heading)
        {
            var chooser = new PermissionChooser();
            chooser.Root.Margin = new Thickness(0, 10, 0, 2);
            chooser.Root.Children.Add(Small(heading));
            chooser.Root.Children.Add(Small(info.RequiresFullAccess
                ? "4 级 Node 固定以当前 Windows 用户权限运行，可以访问文件、网络和启动进程；下面的勾选只限制宿主调用和聊天数据，不能撤销 Node 系统权限。"
                : "默认勾选清单声明的权限项；可按最小权限逐项取消，宿主未开放的 call 不能勾选。"));
            AddPermissionSection(chooser.Root, "Provider（扩展点）");
            foreach (var pair in info.Provides)
            {
                var box = new CheckBox
                {
                    Content = pair.Key + "（" + ProviderDisclosure(pair.Key) + "；" + pair.Value.Mode + " / " + pair.Value.Scope
                        + (pair.Value.IntervalSeconds is int seconds ? " / " + seconds + " 秒" : "") + "）",
                    Tag = "provider:" + pair.Key,
                    IsEnabled = editable,
                    IsChecked = approved == null || approved.Providers.Contains(pair.Key, StringComparer.Ordinal),
                    Margin = new Thickness(0, 2, 0, 2),
                };
                chooser.AddProvider(box, pair.Key);
            }
            AddPermissionSection(chooser.Root, "宿主调用（host.call）");
            foreach (var call in info.Calls)
            {
                var hostEnabled = PluginMarket.HostCallEnabled(call);
                var box = new CheckBox
                {
                    Content = hostEnabled ? CallDisclosure(call) : call + "（宿主未开放，不会授权）",
                    Tag = "call:" + call,
                    IsEnabled = editable && hostEnabled,
                    IsChecked = hostEnabled
                        && (approved == null || approved.Calls.Contains(call, StringComparer.Ordinal)),
                    Margin = new Thickness(0, 2, 0, 2),
                };
                chooser.AddCall(box, call);
            }
            if (info.DataAccess is { Length: > 0 })
            {
                AddPermissionSection(chooser.Root, "额外聊天数据（dataAccess）");
                foreach (var access in info.DataAccess)
                {
                    var box = new CheckBox
                    {
                        Content = ChatDataDisclosure(access),
                        Tag = "data:" + access,
                        IsEnabled = editable,
                        IsChecked = approved == null || approved.DataAccess.Contains(access, StringComparer.Ordinal),
                        Margin = new Thickness(0, 2, 0, 2),
                    };
                    chooser.AddDataAccess(box, access);
                }
            }
            return chooser;
        }

        private void AddPermissionSection(Panel panel, string title) =>
            panel.Children.Add(new TextBlock
            {
                Text = title, Margin = new Thickness(0, 8, 0, 2), FontWeight = FontWeights.SemiBold,
                TextWrapping = TextWrapping.Wrap,
            });

        private async void OnPluginsEnabled(object sender, RoutedEventArgs e)
        {
            var target = !_pluginsEnabled;
            PluginsEnabledButton.IsEnabled = false;
            try
            {
                var result = await _sup.SaveConfigurationAsync("/api/features", new { key = "plugins", value = target });
                if (!result.Ok) Status.Text = Api.Message(result);
                else
                {
                    _pluginsEnabled = target;
                    _featureStateKnown = true;
                    Status.Text = _pluginsEnabled ? "总开关已开，仍需逐个确认权限。" : "已关闭插件、人设与主题总开关。";
                }
            }
            catch (Exception ex) { Status.Text = Api.FriendlyError(ex); }
            finally
            {
                PluginsEnabledButton.IsEnabled = true;
                UpdatePluginsToggle();
                ApplyPluginGate();
                Render();
                if (DetailPanel.Visibility == Visibility.Visible && _detailInfo != null)
                    ShowPluginDetail(_detailInfo);
            }
        }

        private void UpdatePluginsToggle()
        {
            if (PluginsEnabledButton == null) return;
            PluginsEnabledButton.Content = _pluginsEnabled ? "停用插件、人设与主题" : "启用插件、人设与主题";
            PluginsEnabledButton.Style = (Style)FindResource(_pluginsEnabled ? "Primary" : "Ghost");
            AutomationProperties.SetItemStatus(PluginsEnabledButton, _pluginsEnabled ? "已启用" : "已停用");
        }

        private void ApplyPluginGate()
        {
            if (LocalInstallButton == null) return;
            LocalInstallButton.IsEnabled = _pluginsEnabled;
            LocalInstallButton.ToolTip = _pluginsEnabled
                ? null
                : (_featureStateKnown ? "请先启用插件总开关。" : "内核未启动或总开关不可读，暂不能安装插件。");
            AutomationProperties.SetHelpText(LocalInstallButton,
                _pluginsEnabled ? "从本地安装插件" : "插件总开关未启用，不能安装");
        }

        private async void OnRefresh(object sender, RoutedEventArgs e) => await RefreshCatalog();

        private async Task RefreshCatalog(bool background = false)
        {
            if (_catalogRefreshInFlight)
            {
                if (!background) Status.Text = "市场正在后台更新，请稍候。";
                return;
            }
            _catalogRefreshInFlight = true;
            try
            {
                if (background)
                {
                    try
                    {
                        var status = await RefreshCatalogCore();
                        if (IsLoaded && !_busy) Status.Text = status;
                    }
                    catch (Exception ex) when (ex is HttpRequestException or IOException or InvalidDataException
                        or JsonException or OperationCanceledException or InvalidOperationException or KeyNotFoundException)
                    {
                        if (IsLoaded && !_busy && _catalog.Length > 0)
                            Status.Text = "市场后台更新失败，继续使用本地缓存。";
                    }
                }
                else
                {
                    await WithStatus(RefreshCatalogCore);
                }
            }
            finally
            {
                _catalogRefreshInFlight = false;
            }
        }

        private async Task<string> RefreshCatalogCore()
        {
            _catalog = await PluginCatalog.CatalogAsync();
            Render();
            SaveCatalogCache(_catalog);
            PluginCatalog.PruneReadmeCache(_sup.BaseDir, _catalog);
            _ = RefreshMarketDataAsync(_catalog);
            return $"市场收录 {_catalog.Length} 个插件";
        }

        private async Task RefreshMarketDataAsync(PluginInfo[] catalog)
        {
            var feedbackTask = OptionalMarketData(() => PluginCatalog.FeedbackAsync());
            var favoritesTask = OptionalMarketData(() => _market.FavoritesAsync(catalog.Select(plugin => plugin.Id)));
            var upgradeTask = _market.UpgradeLegacyAsync(() => Task.FromResult(catalog));
            try
            {
                var feedback = await feedbackTask;
                var favorites = await favoritesTask;
                await upgradeTask;
                if (!IsLoaded) return;
                _feedback = feedback ?? _feedback;
                _favorites = favorites ?? _favorites;
                LegacyUpgradeStatus.Text = _market.LegacyUpgradeStatus;
                LegacyUpgradeStatus.Visibility = string.IsNullOrEmpty(LegacyUpgradeStatus.Text)
                    ? Visibility.Collapsed : Visibility.Visible;
                Render();
            }
            catch (Exception ex) when (ex is HttpRequestException or IOException or InvalidDataException
                or JsonException or OperationCanceledException or InvalidOperationException or KeyNotFoundException)
            {
            }
        }

        private string CatalogCachePath => Path.Combine(_sup.BaseDir, "data", "plugins", "market-catalog.cache.json");

        private PluginInfo[] LoadCatalogCache()
        {
            try
            {
                if (!File.Exists(CatalogCachePath)) return Array.Empty<PluginInfo>();
                var cached = JsonSerializer.Deserialize<PluginInfo[]>(File.ReadAllBytes(CatalogCachePath));
                var valid = (cached ?? Array.Empty<PluginInfo>())
                    .Where(info => info != null && (info.IsPersona ? PluginMarket.Valid(info) : PluginMarket.ValidCatalog(info)))
                    .Select(info => info.IsUnified ? info with { IsOfficial = OfficialPlugins.Cached(info) } : info)
                    .ToArray();
                if (valid.Length > 0) _catalogCacheStampUtc = File.GetLastWriteTimeUtc(CatalogCachePath);
                return valid;
            }
            catch { return Array.Empty<PluginInfo>(); }
        }

        private void SaveCatalogCache(PluginInfo[] catalog)
        {
            try
            {
                var path = CatalogCachePath;
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                var temp = path + ".tmp";
                File.WriteAllBytes(temp, JsonSerializer.SerializeToUtf8Bytes(catalog));
                File.Move(temp, path, true);
                _catalogCacheStampUtc = DateTime.UtcNow;
            }
            catch { /* 缓存失败不影响在线目录 */ }
        }

        private static bool HasPluginCatalogEntries(IEnumerable<PluginInfo> catalog) =>
            catalog.Any(info => info.IsUnified || info.IsTheme);

        private static async Task<T> OptionalMarketData<T>(Func<Task<T>> load) where T : class
        {
            try { return await load(); }
            catch (Exception ex) when (ex is HttpRequestException or IOException or InvalidDataException or JsonException
                or OperationCanceledException or InvalidOperationException or KeyNotFoundException) { return null; }
        }

        private void OnSearch(object sender, TextChangedEventArgs e)
        {
            UpdateSearchChrome();
            Render();
        }

        private void OnClearSearch(object sender, RoutedEventArgs e)
        {
            Search.Clear();
            Search.Focus();
        }

        private void UpdateSearchChrome()
        {
            if (SearchPlaceholder == null || SearchClear == null) return;
            var empty = string.IsNullOrWhiteSpace(Search.Text);
            SearchPlaceholder.Visibility = empty ? Visibility.Visible : Visibility.Collapsed;
            SearchClear.Visibility = empty ? Visibility.Collapsed : Visibility.Visible;
        }

        private void OnDiscover(object sender, RoutedEventArgs e) { _showInstalled = false; Render(); }
        private void OnInstalled(object sender, RoutedEventArgs e) { _showInstalled = true; Render(); }

        private void OnCategory(object sender, RoutedEventArgs e)
        {
            if (sender is not Button { Tag: string category } || _category == category) return;
            _category = category;
            Render();
        }

        private DateTime _documentsClosedAt = DateTime.MinValue;

        private void OnToggleDocuments(object sender, RoutedEventArgs e)
        {
            // StaysOpen=False 的下拉菜单会先吃掉这次按下事件并自行关闭，随后 Click 才到达；
            // 不认这个刚关闭的时间窗，点按钮收起会立刻又被重新打开。
            if (!DocumentsMenu.IsOpen && DateTime.UtcNow - _documentsClosedAt < TimeSpan.FromMilliseconds(250)) return;
            SetDocumentsExpanded(!DocumentsMenu.IsOpen);
        }

        private void SetDocumentsExpanded(bool expanded)
        {
            DocumentsMenu.IsOpen = expanded;
            UpdateDocumentsToggleLabel(expanded);
        }

        private void OnDocumentsOpened(object sender, EventArgs e)
        {
            // 右对齐到按钮右缘：按钮贴着窗口右边，菜单向左展开才不会出屏。
            if (DocumentsMenu.Child is FrameworkElement content && content.ActualWidth > 0)
                DocumentsMenu.HorizontalOffset = DocumentsToggle.ActualWidth - content.ActualWidth;
            UpdateDocumentsToggleLabel(true);
        }

        private void OnDocumentsClosed(object sender, EventArgs e)
        {
            _documentsClosedAt = DateTime.UtcNow;
            UpdateDocumentsToggleLabel(false);
        }

        private void OnDocumentChosen(object sender, RoutedEventArgs e) => SetDocumentsExpanded(false);

        private void UpdateDocumentsToggleLabel(bool expanded)
        {
            DocumentsToggle.Content = expanded ? "文档（必看） ▴" : "文档（必看） ▾";
            AutomationProperties.SetHelpText(DocumentsToggle, expanded ? "收起文档菜单" : "展开文档菜单");
        }

        private async void OnLocal(object sender, RoutedEventArgs e)
        {
            if (!_pluginsEnabled)
            {
                Status.Text = _featureStateKnown
                    ? "插件总开关关闭，不能安装或更新插件。"
                    : "内核未启动或总开关不可读，不能安装或更新插件。";
                return;
            }
            if (_busy)
            {
                Status.Text = "上一步操作仍在进行，请稍候。";
                return;
            }
            var file = AppFilePicker.Open("选择鲸鲸插件包", ".zip");
            if (file == null) return;
            await WithStatus(async () =>
            {
                PluginInfo selected = null;
                var installed = await Task.Run(() => _market.InstallLocal(file, (info, current) => Dispatcher.Invoke(() =>
                {
                    selected = info;
                    return ConfirmLocalInstall(info, current);
                })));
                if (!installed) return "已取消安装。";
                if (selected?.IsPersona == true) _sup.NotifyPersonaChanged();
                _showInstalled = true;
                _category = "";
                Search.Clear();
                return "已安装，可在「已安装」里启用。";
            });
        }

        private bool ConfirmLocalInstall(PluginInfo info, PluginInfo current)
        {
            var kind = info.IsPersona ? "人设预设" : PermissionLabel(info);
            var details = $"{PluginMarket.SafeText(info.Name, 80)} · {info.Version}（{kind}）"
                + $"\n包内自报作者 · {PluginMarket.SafeText(info.Author, 80)}";
            if (info.IsUnified) details += "\n" + CapabilityDetails(info);
            if (info.IsTheme) details += "\n纯数据主题：没有执行体、不申请系统权限，启用只改变启动器外观。";
            if (current != null)
            {
                details += $"\n将替换已安装的「{PluginMarket.SafeText(current.Name, 80)}」{current.Version}。";
                if (!PluginMarket.SameAuthor(current.Author, info.Author))
                    details += $"\n⚠ 作者已变化：{PluginMarket.SafeText(current.Author, 80)} → {PluginMarket.SafeText(info.Author, 80)}。"
                        + "\n只有在确认新作者可信时才继续。";
            }
            if (info.IsPersona)
                details += "\n\n应用人设会替换包内包含的人设和表达设置。停用或卸载后，已应用的人设仍会保留。";
            return AppDialog.Confirm(Window.GetWindow(this),
                "此本地 ZIP 未经鲸鲸插件市场审核或签名。请确认你信任文件的提供者。\n\n" + details,
                "安装本地插件", danger: true, okText: "仍然安装");
        }

        private async Task WithStatus(Func<Task<string>> action)
        {
            if (_busy)
            {
                Status.Text = "上一步操作仍在进行，请稍候。";
                return;
            }
            _busy = true;
            Status.Text = "正在处理…";
            try { Status.Text = await action(); }
            catch (Exception ex) { Status.Text = "操作失败：" + ex.Message; }
            finally { _busy = false; Render(); }
        }

        private void Render()
        {
            if (Cards == null) return;
            Cards.Children.Clear();
            Cards.RowDefinitions.Clear();
            Cards.ColumnDefinitions.Clear();
            _cards.Clear();
            _emptyCardMessage = null;
            _cardGridWidth = double.NaN;
            _cardColumns = 0;
            Discover.Style = (Style)FindResource(_showInstalled ? "Ghost" : "Primary");
            Installed.Style = (Style)FindResource(_showInstalled ? "Primary" : "Ghost");
            foreach (var button in Categories.Children.OfType<Button>())
            {
                var selected = Equals(button.Tag, _category);
                button.Style = (Style)FindResource(selected ? "Primary" : "Ghost");
                AutomationProperties.SetItemStatus(button, selected ? "已选择" : "");
            }
            try
            {
                var local = _market.Installed().ToDictionary(p => p.Id);
                var catalog = _catalog.Where(p => p.IsUnified)
                    .GroupBy(p => p.Id, StringComparer.Ordinal)
                    .ToDictionary(group => group.Key, group => group.First(), StringComparer.Ordinal);
                var query = Search.Text.Trim();
                var installed = local.Values.Select(info =>
                    catalog.TryGetValue(info.Id, out var listing) && PluginMarket.SameAuthor(info.Author, listing.Author)
                        ? info with { DiscussionIssue = listing.DiscussionIssue }
                        : info);
                var entries = (_showInstalled ? installed : _catalog.AsEnumerable()).Where(p => p.IsUnified || p.IsPersona || p.IsTheme);
                var filtered = entries.Where(p => MatchesCategory(p, _category)
                    && (p.Name + " " + p.Author + " " + p.Description).Contains(query, StringComparison.OrdinalIgnoreCase));
                // 只在“全部”中把官方插件提前；按等级筛选时保持市场目录原本顺序。
                if (_category.Length == 0) filtered = filtered.OrderByDescending(p => p.IsOfficial);
                foreach (var info in filtered)
                {
                    var card = BuildCard(info, local);
                    _cards.Add(card);
                    Cards.Children.Add(card);
                }
                if (_cards.Count == 0)
                {
                    _emptyCardMessage = Small(_showInstalled ? "没有符合条件的已安装插件。" : "没有符合条件的市场插件。");
                    Cards.Children.Add(_emptyCardMessage);
                }
                ApplyCardGrid(MarketScroll.ViewportWidth > 0 ? MarketScroll.ViewportWidth : Cards.ActualWidth);
            }
            catch (Exception ex) { Status.Text = "读取插件失败：" + ex.Message; }
        }

        private static bool MatchesCategory(PluginInfo info, string category)
        {
            if (string.IsNullOrEmpty(category)) return true;
            if (!category.StartsWith("level:", StringComparison.Ordinal)
                || !int.TryParse(category[6..], out var level)) return false;
            var actual = info.IsPersona || info.IsTheme ? 0 : info.Level;
            return actual == level;
        }

        /// <summary>四行卡片：标题、作者+版本+等级、30 字简介、底行评论/收藏/安装。</summary>
        private Border BuildCard(PluginInfo info, IReadOnlyDictionary<string, PluginInfo> local)
        {
            var card = new Border
            {
                Style = (Style)FindResource("Card"),
                Padding = new Thickness(14),
                HorizontalAlignment = HorizontalAlignment.Left,
                VerticalAlignment = VerticalAlignment.Top,
            };
            WireCardDetail(card, info);

            var body = new Grid();
            for (var row = 0; row < 3; row++) body.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            body.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            body.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

            var name = PluginMarket.SafeText(info.Name, 80);
            var title = new TextBlock
            {
                Text = name,
                FontSize = 17,
                FontWeight = FontWeights.SemiBold,
                TextWrapping = TextWrapping.NoWrap,
                TextTrimming = TextTrimming.CharacterEllipsis,
                ToolTip = name,
            };
            var titleRow = WithOfficialBadge(title, info);
            Grid.SetRow(titleRow, 0);
            body.Children.Add(titleRow);

            var authorRow = new Grid { Margin = new Thickness(0, 2, 0, 0) };
            authorRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            authorRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var author = Small(PluginMarket.SafeText(info.Author, 80) + "  ·  v" + info.Version);
            author.TextWrapping = TextWrapping.NoWrap;
            author.TextTrimming = TextTrimming.CharacterEllipsis;
            author.Margin = new Thickness(0);
            author.ToolTip = info.CompatibilityLabel + "\n"
                + (info.IsTheme ? "0 级 · 纯数据主题" : info.IsUnified ? PermissionLabel(info) : info.IsPersona ? "类型：人设预设" : "旧版插件（不可执行）");
            authorRow.Children.Add(author);
            var level = LevelBadge(info);
            Grid.SetColumn(level, 1);
            authorRow.Children.Add(level);
            Grid.SetRow(authorRow, 1);
            body.Children.Add(authorRow);

            var descriptionText = PluginMarket.SafeText(info.Description, 600);
            var description = new TextBlock
            {
                Text = PluginCardLayout.Describe(descriptionText, PluginCardLayout.DescriptionLimit),
                Style = (Style)FindResource("Small"),
                TextWrapping = TextWrapping.Wrap,
                Margin = new Thickness(0, 4, 0, 0),
                ToolTip = descriptionText,
            };
            Grid.SetRow(description, 2);
            body.Children.Add(description);

            var actions = new Grid { Margin = new Thickness(0, 8, 0, 0), VerticalAlignment = VerticalAlignment.Bottom };
            actions.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            actions.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            actions.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            var activity = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            AddCardActivity(activity, info);
            Grid.SetColumn(activity, 0);
            actions.Children.Add(activity);

            var primary = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                HorizontalAlignment = HorizontalAlignment.Right,
                VerticalAlignment = VerticalAlignment.Center,
            };
            AddCardPrimary(primary, info, local);
            Grid.SetColumn(primary, 2);
            actions.Children.Add(primary);

            Grid.SetRow(actions, 4);
            body.Children.Add(actions);
            card.Child = body;
            return card;
        }

        private FrameworkElement WithOfficialBadge(TextBlock title, PluginInfo info)
        {
            if (!info.IsOfficial) return title;
            var row = new Grid();
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var label = Small("官方");
            label.Margin = new Thickness(0);
            var badge = new Border
            {
                Child = label, CornerRadius = new CornerRadius(4),
                Padding = new Thickness(5, 1, 5, 1), Margin = new Thickness(6, 0, 0, 0),
                VerticalAlignment = VerticalAlignment.Center, ToolTip = OfficialPlugins.Notice,
            };
            badge.SetResourceReference(Border.BackgroundProperty, "AccentSoft");
            label.SetResourceReference(TextBlock.ForegroundProperty, "Accent");
            System.Windows.Automation.AutomationProperties.SetName(badge, OfficialPlugins.Notice);
            row.Children.Add(title);
            Grid.SetColumn(badge, 1);
            row.Children.Add(badge);
            return row;
        }

        private Border LevelBadge(PluginInfo info)
        {
            var (label, tooltip, foreground, background) = info switch
            {
                { IsPersona: true } => ("纯数据", "人设预设 · 纯数据，不执行代码",
                    Color.FromRgb(0x86, 0xAD, 0xFF), Color.FromRgb(0x1A, 0x2A, 0x47)),
                { IsTheme: true } => ("LV.0", PluginMarket.LevelName(0) ?? "LV.0",
                    Color.FromRgb(0x86, 0xAD, 0xFF), Color.FromRgb(0x1A, 0x2A, 0x47)),
                { IsUnified: true, Level: 1 } => ("LV.1", PluginMarket.LevelName(1) ?? "LV.1",
                    Color.FromRgb(0x98, 0xA6, 0xB8), Color.FromRgb(0x1A, 0x24, 0x31)),
                { IsUnified: true, Level: 2 } => ("LV.2", PluginMarket.LevelName(2) ?? "LV.2",
                    Color.FromRgb(0x48, 0xE3, 0xA1), Color.FromRgb(0x12, 0x31, 0x26)),
                { IsUnified: true, Level: 3 } => ("LV.3", PluginMarket.LevelName(3) ?? "LV.3",
                    Color.FromRgb(0xFF, 0xC2, 0x66), Color.FromRgb(0x3A, 0x2A, 0x12)),
                { IsUnified: true, Level: 4 } => ("LV.4", PluginMarket.LevelName(4) ?? "LV.4",
                    Color.FromRgb(0xFF, 0x7B, 0x7B), Color.FromRgb(0x3A, 0x17, 0x1A)),
                _ => ("未知", "未知插件等级", Color.FromRgb(0x98, 0xA6, 0xB8), Color.FromRgb(0x1A, 0x24, 0x31)),
            };
            var text = new TextBlock
            {
                Text = label, Foreground = new SolidColorBrush(foreground),
                FontSize = 10.5, FontWeight = FontWeights.SemiBold,
                VerticalAlignment = VerticalAlignment.Center,
            };
            var badge = new Border
            {
                Child = text, Background = new SolidColorBrush(background),
                BorderBrush = new SolidColorBrush(Color.FromArgb(0x90, foreground.R, foreground.G, foreground.B)),
                BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(5),
                Padding = new Thickness(6, 1, 6, 1), Margin = new Thickness(6, 0, 0, 0),
                VerticalAlignment = VerticalAlignment.Center, ToolTip = tooltip,
            };
            AutomationProperties.SetName(badge, tooltip);
            return badge;
        }

        private void AddCardActivity(Panel panel, PluginInfo listing)
        {
            var issue = listing.DiscussionIssue;
            if (issue > 0)
            {
                _feedback.TryGetValue(issue, out var stats);
                AddCardButton(panel, "评论 " + CompactCount(stats?.Comments), () => OpenFeedback(issue), false);
            }

            _favorites.TryGetValue(listing.Id, out var favorite);
            var favorited = favorite?.Favorited == true;
            AddCardButton(panel, (favorited ? "♥ 已收藏 " : "♡ 收藏 ") + CompactCount(favorite?.Count), async () =>
            {
                var saved = await _market.SetFavoriteAsync(listing.Id, !favorited);
                _favorites[listing.Id] = saved;
                return saved.Favorited ? "已收藏" : "已取消收藏";
            }, false);
        }

        /// <summary>底行右侧只放安装状态；启用、设置、卸载等管理动作走详情，避免把四行撑乱。</summary>
        private void AddCardPrimary(Panel panel, PluginInfo info, IReadOnlyDictionary<string, PluginInfo> local)
        {
            if (_showInstalled)
            {
                // 主题没有执行体/权限，卡片只显示当前是否生效；启用/停用仍在详情里完成。
                panel.Children.Add(Small(info.IsTheme ? (ThemeActive(info) ? "已启用" : "已停用") : "已安装"));
                return;
            }
            if (!PluginMarket.Compatible(info, _version, UpdateManifestService.LocalEpoch(_sup.BaseDir)))
            {
                var note = Small("此版本与你的鲸鲸不兼容");
                note.ToolTip = info.CompatibilityLabel;
                panel.Children.Add(note);
                return;
            }
            local.TryGetValue(info.Id, out var current);
            if (current != null && !PluginMarket.SameAuthor(current.Author, info.Author))
            {
                var note = Small("作者不一致，请先卸载");
                note.ToolTip = "目录作者与已安装版本不一致，不能直接覆盖安装。";
                panel.Children.Add(note);
                return;
            }
            if (current == null)
            {
                AddCardButton(panel, "安装", async () =>
                {
                    await _market.InstallAsync(info);
                    if (info.IsPersona) _sup.NotifyPersonaChanged();
                    return "已安装 v" + info.Version + "，可在「已安装」管理。";
                }, true, _pluginsEnabled, _pluginsEnabled ? null : "请先启用插件总开关。");
            }
            else if (Version.TryParse(info.Version, out var directory) && Version.TryParse(current.Version, out var installed)
                && directory > installed)
            {
                AddCardButton(panel, "更新", async () =>
                {
                    await _market.InstallAsync(info);
                    if (info.IsPersona) _sup.NotifyPersonaChanged();
                    return "已安装 v" + info.Version + "，可在「已安装」管理。";
                }, true, _pluginsEnabled, _pluginsEnabled ? null : "请先启用插件总开关。");
            }
            else panel.Children.Add(Small("已安装"));
        }

        private void AddCardButton(Panel panel, string title, Func<Task<string>> action, bool primary = true,
            bool enabled = true, string toolTip = null)
        {
            var button = new Button
            {
                Content = title,
                Style = (Style)FindResource(primary ? "Primary" : "Ghost"),
                FontSize = 11,
                Padding = new Thickness(10, 5, 10, 5),
                Margin = new Thickness(0, 0, 6, 0),
                IsEnabled = enabled,
                ToolTip = toolTip,
            };
            if (enabled) button.Click += async (_, _) => await WithStatus(action);
            panel.Children.Add(button);
        }

        /// <summary>卡片里只留一位小数的万级数字，避免大数字把底行挤出卡片。</summary>
        private static string CompactCount(long? count)
        {
            if (count is not long value) return "—";
            if (value < 10000) return value.ToString("N0");
            return (value / 10000.0).ToString("0.#") + "万";
        }

        private void OnMarketScrollChanged(object sender, ScrollChangedEventArgs e)
        {
            // 滚动条出现/消失只改变视口宽度；高度变化不需要重排列。
            if (Math.Abs(e.ViewportWidthChange) > 0.01 || Math.Abs(e.ExtentWidthChange) > 0.01)
                ApplyCardGrid(e.ViewportWidth);
        }

        /// <summary>
        /// 把纯计算结果套到真实 Grid：列宽合计严格等于可用宽，卡片固定在同一槽位，
        /// 少量条目也不会把最后一张拉到整行。宽度未就绪时先不排版，等视口事件。
        /// </summary>
        private void ApplyCardGrid(double availableWidth)
        {
            if (!double.IsFinite(availableWidth) || availableWidth <= 0)
                availableWidth = MarketScroll.ViewportWidth > 0 ? MarketScroll.ViewportWidth : Cards.ActualWidth;
            var layout = PluginCardLayout.Compute(availableWidth);
            if (layout.CardWidth <= 0) return;
            var height = CardHeight();
            if (Math.Abs(_cardGridWidth - availableWidth) < 0.5 && _cardColumns == layout.Columns
                && Math.Abs(_cardHeight - height) < 0.5) return;
            _cardGridWidth = availableWidth;
            _cardColumns = layout.Columns;
            _cardHeight = height;

            // 明确给 Grid 宽度：否则固定列宽会让它在 ScrollViewer 里保留旧的期望宽度，
            // 窗口缩小时 Grid 被按旧宽度安排，卡片区不再响应。
            Cards.Width = availableWidth;
            Cards.HorizontalAlignment = HorizontalAlignment.Left;
            Cards.ColumnDefinitions.Clear();
            foreach (var width in layout.ColumnWidths)
                Cards.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(width) });

            Cards.RowDefinitions.Clear();
            var rows = PluginCardLayout.Rows(_cards.Count, layout.Columns);
            for (var row = 0; row < rows; row++)
                Cards.RowDefinitions.Add(new RowDefinition { Height = new GridLength(height + PluginCardLayout.Gap) });

            for (var index = 0; index < _cards.Count; index++)
            {
                var card = _cards[index];
                card.Width = layout.CardWidth;
                card.Height = height;
                card.Margin = new Thickness(0, 0, 0, PluginCardLayout.Gap);
                Grid.SetColumn(card, index % layout.Columns);
                Grid.SetRow(card, index / layout.Columns);
            }
            if (_emptyCardMessage != null) Grid.SetColumnSpan(_emptyCardMessage, layout.Columns);
        }

        private double CardHeight()
        {
            var small = TryFindResource("FontSizeSmall");
            var size = small is double value && value > 0 ? value : 11.0;
            return PluginCardLayout.CardHeight(size / 11.0);
        }

        private static Task<string> OpenFeedback(int issue)
        {
            var url = $"https://github.com/Banan1cee/whale-girl-plugins/issues/{issue}#new_comment_field";
            using var browser = Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            return Task.FromResult("在 GitHub 登录后可以评论。");
        }

        private async Task ShowPersonaSettings(PluginInfo info)
        {
            var panel = new StackPanel();
            panel.Children.Add(new TextBlock { Text = PluginMarket.SafeText(info.Name, 80), Style = (Style)FindResource("H1") });
            var hint = Small("正在加载预览…");
            panel.Children.Add(hint);
            ShowDetail(panel);
            var id = "market-" + info.Id;
            var preview = await _sup.PreviewPersonaPresetAsync(id);
            if (!preview.Ok)
            {
                hint.Text = "预览失败：" + Api.Message(preview);
                return;
            }
            var patch = preview.Prop("patch");
            if (patch.ValueKind != JsonValueKind.Object || !patch.TryGetProperty("customPrompt", out var prompt)
                || prompt.ValueKind != JsonValueKind.String)
            {
                hint.Text = "没有可预览的人设正文。";
                return;
            }
            hint.Text = "应用人设及其表达、长度设置。应用后可在人设页直接修改，本地修改不影响原始下载包。";
            panel.Children.Add(new TextBox
            {
                Text = PluginMarket.SafeMultiline(prompt.GetString()), IsReadOnly = true, TextWrapping = TextWrapping.Wrap,
                MaxHeight = 280, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                Margin = new Thickness(0, 8, 0, 8)
            });
            panel.Children.Add(new TextBox
            {
                Text = patch.GetRawText(), IsReadOnly = true, TextWrapping = TextWrapping.Wrap,
                MaxHeight = 180, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                Margin = new Thickness(0, 0, 0, 8)
            });
            var apply = new Button
            {
                Content = "应用此人设", Style = (Style)FindResource("Primary"),
                HorizontalAlignment = HorizontalAlignment.Left
            };
            panel.Children.Add(apply);
            apply.Click += async (_, _) =>
            {
                if (!AppDialog.Confirm(Window.GetWindow(this), "将这份人设应用到当前鲸鲸？", "应用人设",
                    okText: "应用")) return;
                apply.IsEnabled = false;
                try
                {
                    var result = await _sup.SaveConfigurationAsync("/api/persona/preset", new { id });
                    if (result.Ok) _sup.NotifyPersonaChanged();
                    hint.Text = result.Ok ? "已应用人设。" : "应用失败：" + Api.Message(result);
                }
                finally { apply.IsEnabled = true; }
            };
        }

        private void WireCardDetail(Border card, PluginInfo info)
        {
            card.Cursor = Cursors.Hand;
            card.MouseLeftButtonUp += (_, args) =>
            {
                // 卡片里的评论和安装按钮不能顺带打开详情。
                if (FindButtonAncestor(args.OriginalSource as DependencyObject) != null) return;
                ShowPluginDetail(info);
            };
        }

        private static DependencyObject FindButtonAncestor(DependencyObject source)
        {
            while (source != null)
            {
                if (source is ButtonBase) return source;
                if (source is Visual || source is System.Windows.Media.Media3D.Visual3D)
                {
                    try { source = VisualTreeHelper.GetParent(source); }
                    catch (InvalidOperationException) { return null; }
                }
                else if (source is FrameworkContentElement content) source = content.Parent;
                else return null;
            }
            return null;
        }

        private static void OpenHttpsLink(string url)
        {
            if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)
                || uri.Scheme != Uri.UriSchemeHttps || !uri.IsDefaultPort || uri.UserInfo.Length != 0)
                throw new InvalidDataException("链接不是受支持的 HTTPS 地址");
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
        }

        /// <summary>页内二级详情：标题、版本、作者、更新时间、简介、动作行和 README；不新建窗口。</summary>
        private async void ShowPluginDetail(PluginInfo info)
        {
            _detailInfo = info;
            var installed = _market.Installed().FirstOrDefault(item => item.Id == info.Id);
            var enabled = installed != null && (info.IsTheme ? ThemeActive(installed) : _market.Enabled(info.Id));
            var currentVersion = installed == null ? "未安装" : "v" + installed.Version;
            var versionLine = "版本：v" + info.Version + "（当前版本：" + currentVersion + "）";
            if (installed != null && Version.TryParse(info.Version, out var directory)
                && Version.TryParse(installed.Version, out var current) && directory > current)
                versionLine += " · 可更新";

            var content = new StackPanel { Margin = new Thickness(12) };

            content.Children.Add(WithOfficialBadge(new TextBlock
            {
                Text = PluginMarket.SafeText(info.Name, 80), Style = (Style)FindResource("H1"),
                TextWrapping = TextWrapping.NoWrap, TextTrimming = TextTrimming.CharacterEllipsis,
            }, info));

            var metadata = new Border
            {
                Style = (Style)FindResource("Card"),
                Padding = new Thickness(16, 12, 16, 12),
                Margin = new Thickness(0, 10, 0, 12),
                MinHeight = 116,
            };
            var metadataBody = new StackPanel();
            metadataBody.Children.Add(Small(versionLine));
            metadataBody.Children.Add(Small("作者：" + PluginMarket.SafeText(info.Author, 80)));
            metadataBody.Children.Add(Small("上次更新：" + (string.IsNullOrWhiteSpace(info.Display?.UpdatedAt)
                ? "暂未提供" : info.Display.UpdatedAt)));
            var description = Small(PluginMarket.SafeText(info.Description, 600));
            description.Margin = new Thickness(0, 10, 0, 0);
            metadataBody.Children.Add(description);
            metadata.Child = metadataBody;
            content.Children.Add(metadata);

            var actions = new WrapPanel { Margin = new Thickness(0, 10, 0, 4) };
            content.Children.Add(actions);
            AddDetailActions(actions, info, installed, enabled);

            var readmeHost = new StackPanel();
            readmeHost.Children.Add(new TextBlock
            {
                Text = "README", Style = (Style)FindResource("H2"),
                Margin = new Thickness(0, 12, 0, 2),
            });
            content.Children.Add(readmeHost);
            ShowDetail(content);

            if (info.Display?.Readme == null)
            {
                readmeHost.Children.Add(Small("暂无图文介绍"));
                return;
            }

            _detailReadme = new PluginReadmeView();
            _detailReadme.UseOuterScroll();
            readmeHost.Children.Add(_detailReadme);
            var loading = Small("正在读取图文介绍…");
            readmeHost.Children.Add(loading);
            var retry = new Button
            {
                Content = "重试 README",
                Style = (Style)FindResource("Ghost"),
                HorizontalAlignment = HorizontalAlignment.Left,
                Margin = new Thickness(0, 6, 0, 0),
                Visibility = Visibility.Collapsed,
            };
            readmeHost.Children.Add(retry);
            async Task LoadReadmeAsync()
            {
                retry.Visibility = Visibility.Collapsed;
                loading.Visibility = Visibility.Visible;
                loading.Text = "正在读取图文介绍…";
                _detailReadme.Visibility = Visibility.Visible;
                try
                {
                    var asset = await PluginCatalog.FetchReadmeAsync(info, _sup.BaseDir);
                    if (!ReferenceEquals(DetailContent.Content, content)) return;
                    if (asset.Bytes == null)
                    {
                        loading.Text = asset.Code switch
                        {
                            "missing" => "作者未提供 README。",
                            "mismatch" => "README 与目录声明不一致，请等待作者同步目录。",
                            "timeout" => "README 读取超时，请稍后重试。",
                            _ => "README 暂时无法读取，请检查网络后重试。",
                        };
                        _detailReadme.Visibility = Visibility.Collapsed;
                        retry.Visibility = Visibility.Visible;
                        return;
                    }
                    await _detailReadme.ShowAsync(new PluginReadmeContent
                    {
                        Markdown = new UTF8Encoding(false, true).GetString(asset.Bytes),
                        SourceLabel = "README.md（目录）",
                        LoadImage = async (src, _) =>
                        {
                            var image = await PluginCatalog.FetchImageAsync(info, src);
                            return image.Bytes == null
                                ? PluginReadmeResource.Failure(image.Error ?? "图片加载失败")
                                : new PluginReadmeResource(image.Bytes, null, null);
                        },
                        OpenLink = OpenHttpsLink,
                    });
                    loading.Visibility = Visibility.Collapsed;
                    retry.Visibility = Visibility.Collapsed;
                }
                catch (Exception ex)
                {
                    if (!ReferenceEquals(DetailContent.Content, content)) return;
                    loading.Text = "README 渲染失败。";
                    loading.Visibility = Visibility.Visible;
                    _detailReadme.Visibility = Visibility.Collapsed;
                    retry.Visibility = Visibility.Visible;
                    Status.Text = "图文介绍加载失败：" + PluginMarket.SafeText(ex.Message, 160);
                }
            }
            retry.Click += async (_, _) => await LoadReadmeAsync();
            await LoadReadmeAsync();
        }

        private void AddDetailActions(Panel actions, PluginInfo info, PluginInfo installed, bool enabled)
        {
            var compatible = PluginMarket.Compatible(info, _version, UpdateManifestService.LocalEpoch(_sup.BaseDir));
            var newer = installed != null && Version.TryParse(info.Version, out var directory)
                && Version.TryParse(installed.Version, out var current) && directory > current;
            var authorMismatch = installed != null && !PluginMarket.SameAuthor(installed.Author, info.Author);
            if (!compatible)
            {
                AddButton(actions, installed == null ? "安装" : "更新",
                    () => Task.FromResult(""), true, false);
            }
            else if (authorMismatch)
            {
                AddButton(actions, installed == null ? "安装" : "更新",
                    () => Task.FromResult(""), true, false);
            }
            else if (installed == null || newer)
            {
                AddButton(actions, installed == null ? "安装" : "更新", async () =>
                {
                    await _market.InstallAsync(info);
                    if (info.IsPersona) _sup.NotifyPersonaChanged();
                    ShowPluginDetail(info);
                    return "已安装 v" + info.Version;
                }, true, _pluginsEnabled, _pluginsEnabled ? null : "请先启用插件总开关。");
            }
            else
            {
                AddButton(actions, "已安装", () => Task.FromResult(""), true, false);
            }

            var settingsEnabled = installed != null && compatible && !info.IsTheme;
            AddButton(actions, "设置", async () =>
            {
                await ShowSettings(installed);
                return "";
            }, false, settingsEnabled);

            AddButton(actions, enabled ? "停用" : "启用",
                () => installed != null && !enabled && info.IsUnified
                    ? OpenSettingsForEnable(installed)
                    : ToggleDetailPlugin(info, installed, enabled),
                false, installed != null && compatible && (enabled || _pluginsEnabled),
                installed != null && compatible && !enabled && !_pluginsEnabled ? "请先启用插件总开关。" : null);

            AddButton(actions, "卸载", async () =>
                {
                    if (installed == null) return "";
                    if (info.IsTheme && ThemeActive(installed) && !Appearance.ClearThemePackage(out var error))
                        throw new InvalidOperationException(error);
                    _market.Uninstall(installed.Id);
                    OnBack(this, new RoutedEventArgs());
                    return "已卸载";
                }, false, installed != null);

            var afdian = PluginMarket.AfdianPersonalPage(info.Display?.Donation?.Afdian);
            if (afdian != null)
            {
                var donation = new Button
                {
                    Content = "捐赠（爱发电）", Style = (Style)FindResource("Ghost"),
                    Margin = new Thickness(0, 0, 8, 0),
                    ToolTip = "作者自行提供的爱发电个人主页，未验证链接与作者身份的关系；点击后在系统浏览器打开，不在应用内付款。",
                };
                donation.Click += (_, _) =>
                {
                    try { OpenHttpsLink(afdian); }
                    catch (Exception ex) { Status.Text = "打开链接失败：" + PluginMarket.SafeText(ex.Message, 160); }
                };
                actions.Children.Add(donation);
            }
        }

        /// <summary>详情里的设置入口：仍走原设置面板/人设预览，不新增权限或写入路径。</summary>
        private async Task ShowSettings(PluginInfo info)
        {
            if (info.IsUnified) ShowMessageSettings(info);
            else await ShowPersonaSettings(info);
        }

        private async Task<string> ToggleDetailPlugin(PluginInfo info, PluginInfo installed, bool enabled,
            PluginPermissionSelection selected = null)
        {
            if (!enabled && !_pluginsEnabled)
                return _featureStateKnown ? "插件总开关关闭，不能启用或运行。" : "总开关状态未知，不能启用或运行。";
            if (info.IsTheme)
            {
                if (enabled)
                {
                    if (!Appearance.ClearThemePackage(out var clearError)) throw new InvalidOperationException(clearError);
                    return "已停用主题，恢复内置外观。";
                }
                var theme = ReadTheme(installed);
                if (!Appearance.SetThemePackage(theme, out var applyError, installed.Id))
                    throw new InvalidOperationException(applyError);
                return "已启用主题。外观设置页只提供预览，管理统一走插件卡片。";
            }

            var full = false;
            var chat = false;
            if (!enabled && info.RequiresFullAccess)
            {
                full = AppDialog.Confirm(Window.GetWindow(this),
                    "此插件以当前 Windows 用户权限执行，不是沙箱。它可以访问网络、文件和系统命令。声明的调用仅约束宿主 SDK，不限制代码本身。停用权限不能撤销既有副作用。\n\n"
                    + CapabilityDetails(info), "授权 4 级插件", danger: true, okText: "确认完整系统权限并启用");
                if (!full) return "已取消启用";
            }
            if (!enabled && info.Level == 3 && selected != null
                && PluginMarket.DeclaresChatContent(selected.Providers))
            {
                chat = AppDialog.Confirm(Window.GetWindow(this),
                    "此插件在受限 Wasm 环境运行，会读取当前会话消息；按声明还可能读取本轮系统提示词或最近 12 条会话历史，并可能在发送前改写回复、或在生成前参与是否回复的判断。它不能直接联网、读写文件或执行系统命令。\n\n"
                    + CapabilityDetails(info), "授权 3 级插件", okText: "允许访问当前聊天并启用", critical: true);
                if (!chat) return "已取消启用";
            }
            _market.SetEnabled(info.Id, !enabled, full, chat,
                selected?.Providers, selected?.Calls, selected?.DataAccess);
            return enabled ? "已停用" : "已启用。";
        }

        private Task<string> OpenSettingsForEnable(PluginInfo installed)
        {
            ShowMessageSettings(installed);
            return Task.FromResult("请在设置中确认权限并启用。");
        }

        private void CloseDetailReadme()
        {
            _detailReadme?.Close();
            _detailReadme = null;
        }

        private void ShowDetail(object content)
        {
            // 只有从列表进入详情时才记录列表位置；详情内切设置/文档不能覆盖原位置。
            if (ListPanel.Visibility == Visibility.Visible) _listScrollOffset = MarketScroll.VerticalOffset;
            CloseDetailReadme();
            SetDocumentsExpanded(false);
            DetailContent.Content = content;
            // 换一页内容就从顶部看起：详情/设置页自己带滚动条，沿用上一页的偏移会像"打开就少了一截"。
            DetailScroll.ScrollToTop();
            ListPanel.Visibility = Visibility.Collapsed;
            DetailPanel.Visibility = Visibility.Visible;
        }

        private void OnBack(object sender, RoutedEventArgs e)
        {
            _detailInfo = null;
            CloseDetailReadme();
            DetailContent.Content = null;
            DetailPanel.Visibility = Visibility.Collapsed;
            ListPanel.Visibility = Visibility.Visible;
            Render();
            var offset = _listScrollOffset;
            Dispatcher.BeginInvoke(new Action(() =>
            {
                // 重建卡片后先让 ScrollViewer 量出新的可滚动高度，否则 ScrollToVerticalOffset
                // 会被钳成 0，看起来就像没恢复。
                MarketScroll.UpdateLayout();
                MarketScroll.ScrollToVerticalOffset(offset);
            }), DispatcherPriority.Loaded);
        }

        private void OnDownloadGuide(object sender, RoutedEventArgs e) => ShowGuide("PluginDownloadGuide");
        private void OnDisclaimer(object sender, RoutedEventArgs e) => ShowGuide("PluginDisclaimer");

        private void ShowPluginDocuments(PluginInfo info, bool inCatalog)
        {
            var body = new DockPanel { Margin = new Thickness(12) };
            var heading = Small(PluginMarket.SafeText(info.Name, 80) + " · 相关文档");
            DockPanel.SetDock(heading, Dock.Top);
            body.Children.Add(heading);
            if (!inCatalog)
            {
                body.Children.Add(Small("这个安装版本没有匹配的市场文档。"));
                ShowDetail(body);
                return;
            }

            var tabs = new WrapPanel { Margin = new Thickness(0, 10, 0, 10) };
            DockPanel.SetDock(tabs, Dock.Top);
            body.Children.Add(tabs);
            var readme = new Button { Content = "README", Margin = new Thickness(0, 0, 8, 0) };
            var tutorial = new Button { Content = "使用教程" };
            tabs.Children.Add(readme);
            tabs.Children.Add(tutorial);
            var loading = Small("正在读取文档…");
            body.Children.Add(loading);
            var viewer = new PluginReadmeView();
            viewer.UseOuterScroll();
            body.Children.Add(viewer);

            var request = 0;
            async Task LoadAsync(bool showTutorial)
            {
                var current = ++request;
                readme.Style = (Style)FindResource(showTutorial ? "Ghost" : "Primary");
                tutorial.Style = (Style)FindResource(showTutorial ? "Primary" : "Ghost");
                loading.Text = "正在读取文档…";
                loading.Visibility = Visibility.Visible;
                viewer.Visibility = Visibility.Collapsed;
                string content;
                try
                {
                    var text = await PluginMarket.ReadDocumentAsync(info.Id, showTutorial);
                    content = string.IsNullOrWhiteSpace(text)
                        ? (showTutorial ? "作者还没有提供独立教程，可查看 README。" : "作者还没有提供 README，可查看使用教程。")
                        : text;
                }
                catch (Exception ex) when (ex is HttpRequestException or IOException or InvalidDataException or OperationCanceledException)
                {
                    content = "文档暂时无法读取，请检查网络后点选重试。";
                }
                if (current != request || !ReferenceEquals(DetailContent.Content, body)) return;
                await viewer.ShowAsync(new PluginReadmeContent
                {
                    Markdown = content,
                    SourceLabel = showTutorial ? "GUIDE.md（目录）" : "README.md（目录）",
                    OpenLink = OpenHttpsLink,
                });
                if (current != request || !ReferenceEquals(DetailContent.Content, body)) return;
                loading.Visibility = Visibility.Collapsed;
                viewer.Visibility = Visibility.Visible;
            }

            readme.Click += async (_, _) => await LoadAsync(false);
            tutorial.Click += async (_, _) => await LoadAsync(true);
            ShowDetail(body);
            _ = LoadAsync(false);
        }

        private void ShowMessageSettings(PluginInfo info)
        {
            var body = new StackPanel { Margin = new Thickness(12) };
            body.Children.Add(new TextBlock
            {
                Text = PluginMarket.SafeText(info.Name, 80) + " · 设置",
                Style = (Style)FindResource("H1"), TextWrapping = TextWrapping.Wrap,
            });
            body.Children.Add(Small(PluginMarket.SafeText(info.Id, 64) + " · v" + info.Version + " · " + PermissionLabel(info)));
            body.Children.Add(Small(PluginMarket.SafeText(info.Author, 80) + " · " + info.CompatibilityLabel));

            var enabled = _market.Enabled(info.Id);
            var approved = enabled ? _market.ApprovedGrant(info.Id) : null;
            PermissionChooser permissions = null;
            var permissionStatus = Small("");
            if (info.IsUnified)
            {
                permissions = CreatePermissionChooser(info,
                    approved,
                    editable: true,
                    enabled ? "权限（当前已启用；修改后需点下方按钮保存）" : "权限（勾选后保存并启用）");
                body.Children.Add(permissions.Root);
                var permissionActions = new WrapPanel { Margin = new Thickness(0, 6, 0, 8) };
                var savePermissions = new Button
                {
                    Content = enabled ? "更新权限" : "保存权限并启用",
                    Style = (Style)FindResource("Primary"),
                    Margin = new Thickness(0, 0, 8, 0),
                    IsEnabled = enabled || _pluginsEnabled,
                    ToolTip = enabled || _pluginsEnabled ? null : "请先启用插件总开关。",
                };
                savePermissions.Click += async (_, _) =>
                {
                    if (_busy)
                    {
                        permissionStatus.Text = "上一步操作仍在进行，请稍候。";
                        return;
                    }
                    _busy = true;
                    permissionStatus.Text = "正在保存权限…";
                    try
                    {
                        permissionStatus.Text = await SavePermissionSelection(info, permissions.Selected(), enabled);
                        ShowMessageSettings(info);
                    }
                    catch (Exception ex)
                    {
                        permissionStatus.Text = "权限保存失败：" + PluginMarket.SafeText(ex.Message, 200);
                    }
                    finally
                    {
                        _busy = false;
                        Render();
                    }
                };
                permissionActions.Children.Add(savePermissions);
                body.Children.Add(permissionActions);
                body.Children.Add(permissionStatus);
            }

            body.Children.Add(Small("清单声明（不等于当前已批准）：\n" + CapabilityDetails(info)));
            var settings = _market.MessageSettings(info.Id);
            try
            {
                if (PluginDetailPanel.TryCreate(info, settings, json =>
                {
                    // 保存设置只更新授权内的设置快照，不重新选择或扩大权限集合。
                    _market.SetMessageSettings(info.Id, json);
                    return Task.FromResult("设置已保存；现有授权集合保持不变。");
                }, RunUnifiedTool(info), out var panel, out var reason))
                {
                    body.Children.Add(panel);
                }
                else
                {
                    body.Children.Add(Small("已回退到原始 JSON 设置编辑器：" + PluginMarket.SafeText(reason, 160)));
                    AddRawMessageSettings(body, info, settings);
                }
            }
            catch (Exception ex)
            {
                body.Children.Add(Small("设置面板加载失败，已回退到原始 JSON 设置编辑器：" + PluginMarket.SafeText(ex.Message, 160)));
                AddRawMessageSettings(body, info, settings);
            }
            ShowDetail(body);
        }

        private Task<string> SavePermissionSelection(PluginInfo info, PluginPermissionSelection selected, bool alreadyEnabled)
        {
            var full = false;
            var chat = false;
            var approved = _market.ApprovedGrant(info.Id);
            var previouslyChat = approved != null && PluginMarket.DeclaresChatContent(approved.Providers);
            var wantsChat = selected != null && PluginMarket.DeclaresChatContent(selected.Providers);
            if (!alreadyEnabled && info.RequiresFullAccess)
            {
                full = AppDialog.Confirm(Window.GetWindow(this),
                    "此插件以当前 Windows 用户权限执行，不是沙箱。它可以访问网络、文件和系统命令。声明的调用仅约束宿主 SDK，不限制代码本身。停用权限不能撤销既有副作用。\n\n"
                    + CapabilityDetails(info), "授权 4 级插件", danger: true, okText: "确认完整系统权限并启用");
                if (!full) return Task.FromResult("已取消启用");
            }
            else if (alreadyEnabled && info.RequiresFullAccess)
            {
                // 已启用插件的 grant 只能来自此前一次完整权限确认；更新子集不要求重复确认。
                full = true;
            }
            if (wantsChat && !previouslyChat)
            {
                chat = AppDialog.Confirm(Window.GetWindow(this),
                    "此插件在受限 Wasm 环境运行，会读取当前会话消息；按声明还可能读取本轮系统提示词或最近 12 条会话历史，并可能在发送前改写回复、或在生成前参与是否回复的判断。它不能直接联网、读写文件或执行系统命令。\n\n"
                    + CapabilityDetails(info), "授权 3 级插件", okText: "允许访问当前聊天并启用", critical: true);
                if (!chat) return Task.FromResult("已取消启用");
            }
            else if (wantsChat)
            {
                chat = true;
            }
            _market.SetEnabled(info.Id, true, full, chat,
                selected?.Providers, selected?.Calls, selected?.DataAccess);
            return Task.FromResult(alreadyEnabled ? "权限已更新。" : "权限已保存并启用。");
        }

        /// <summary>唯一的手动运行路径：仍走原来的 /api/plugins/run + tool.run@1，不新增权限或入口。</summary>
        private Func<string, Task<string>> RunUnifiedTool(PluginInfo info) => async inputText =>
        {
            if (!_pluginsEnabled) throw new InvalidOperationException("请先启用插件总开关");
            if (!_sup.NodeRunning) throw new InvalidOperationException("请先启动鲸鲸内核");
            using var payload = JsonDocument.Parse(inputText);
            var response = await Api.PostJson(_sup.Url, "/api/plugins/run",
                new { id = info.Id, capability = "tool.run@1", input = payload.RootElement }, 125);
            if (!response.Ok) throw new InvalidOperationException(Api.Message(response));
            return response.Prop("result").ToString();
        };

        /// <summary>没有可渲染 schema、schema 不受支持或现有设置不合约时保留的原始编辑器。</summary>
        private void AddRawMessageSettings(StackPanel body, PluginInfo info, string settings)
        {
            body.Children.Add(Small("配置为 JSON 对象，应符合插件声明。保存设置不会为停用插件授予权限。"));
            var editor = new TextBox
            {
                Text = settings, AcceptsReturn = true,
                TextWrapping = TextWrapping.Wrap, MinHeight = 160, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            };
            body.Children.Add(editor);
            var buttons = new WrapPanel();
            AddButton(buttons, "保存设置", () =>
            {
                _market.SetMessageSettings(info.Id, editor.Text);
                return Task.FromResult("已保存");
            });
            AddButton(buttons, "返回插件市场", () => { OnBack(this, new RoutedEventArgs()); return Task.FromResult(""); }, false);
            body.Children.Add(buttons);
            if (info.Provides.ContainsKey("tool.run@1"))
            {
                body.Children.Add(Small("手动运行（输入 JSON；需要内核已启动、总开关和插件均已启用）"));
                var input = new TextBox { Text = "{}", AcceptsReturn = true, MinHeight = 70, TextWrapping = TextWrapping.Wrap };
                var result = new TextBox { IsReadOnly = true, AcceptsReturn = true, MinHeight = 100, TextWrapping = TextWrapping.Wrap };
                body.Children.Add(input);
                var actions = new WrapPanel();
                var runTool = RunUnifiedTool(info);
                AddButton(actions, "运行一次", async () =>
                {
                    result.Text = await runTool(input.Text);
                    return "运行完成";
                });
                body.Children.Add(actions); body.Children.Add(result);
            }
        }
        private void OnRulesGuide(object sender, RoutedEventArgs e) => ShowGuide("PluginRulesGuide");
        private void OnSecurityGuide(object sender, RoutedEventArgs e) => ShowGuide("PluginSecurityGuide");
        private void OnAuthorGuide(object sender, RoutedEventArgs e) => ShowGuide("PluginAuthorGuide");


        private async void ShowGuide(string resource)
        {
            try
            {
                using var stream = typeof(PluginMarketPage).Assembly.GetManifestResourceStream("WhaleLauncher." + resource + ".md")
                    ?? throw new InvalidOperationException("缺少内置文档：" + resource);
                using var reader = new StreamReader(stream);
                var view = new PluginReadmeView();
                view.UseOuterScroll();
                ShowDetail(view);
                _detailReadme = view;
                await view.ShowAsync(new PluginReadmeContent
                {
                    Markdown = reader.ReadToEnd(),
                    SourceLabel = resource + ".md",
                    OpenLink = OpenHttpsLink,
                });
            }
            catch (Exception ex)
            {
                ShowDetail(Small("文档无法显示：" + PluginMarket.SafeText(ex.Message, 160)));
            }
        }

        private TextBlock Small(string text) => new()
        {
            Text = text, Style = (Style)FindResource("Small"), TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, 6, 0, 0)
        };

        private void AddButton(Panel panel, string title, Func<Task<string>> action, bool primary = true,
            bool enabled = true, string toolTip = null)
        {
            var button = new Button { Content = title, Style = (Style)FindResource(primary ? "Primary" : "Ghost"),
                Margin = new Thickness(0, 0, 8, 0), IsEnabled = enabled, ToolTip = toolTip };
            if (enabled) button.Click += async (_, _) => await WithStatus(action);
            panel.Children.Add(button);
        }
    }
}
