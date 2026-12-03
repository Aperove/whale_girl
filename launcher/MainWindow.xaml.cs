using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Runtime.InteropServices;
using System.Windows.Interop;
using System.Windows.Input;
using System.Windows.Threading;
using WhaleLauncher.Views;

namespace WhaleLauncher
{
    public sealed class NavEntry
    {
        public string Key { get; set; }
        public string Label { get; set; }
        public Geometry Icon { get; set; }
        public override string ToString() => Label ?? Key ?? "";
    }

    public partial class MainWindow : Window
    {
        private readonly RuntimeSupervisor _sup;
        private readonly PluginMarket _pluginMarket;
        private readonly DispatcherTimer _timer;
        private readonly Dictionary<string, UserControl> _pages = new Dictionary<string, UserControl>();
        private NavEntry _currentNav;
        private bool _navigating;
        private bool _closingAfterSave;
        private bool _closingSettings;
        private Task<bool> _savingOutgoingSettings;
        private bool _busy;
        private bool _refreshing;
        private bool _memoryNoticeChecked;
        private PhoneControl _phoneControl;
        private readonly PhoneFeatures _phoneFeatures;
        private readonly HostPower _hostPower;

        // 官网和赞助入口固定在侧栏底部；链接写死，不依赖内核或网络配置，断网时浏览器自行提示。
        private const string OfficialSite = "https://bot.zyyc.cc/";
        private const string SponsorPage = "https://afdian.com/a/Banan1ce";

        private static readonly NavEntry[] NavKeys =
        {
            new NavEntry { Key = "状态", Label = "状态", Icon = Geometry.Parse("M4 4h7v7H4z M13 4h7v4h-7z M13 10h7v10h-7z M4 13h7v7H4z") },
            new NavEntry { Key = "人设", Label = "人设", Icon = Geometry.Parse("M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7") },
            new NavEntry { Key = "表情包", Label = "表情包", Icon = Geometry.Parse("M4 4h16v16H4z M8.5 9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z M20 16l-4.6-4.6L7 20") },
            new NavEntry { Key = "朋友圈", Label = "朋友圈", Icon = Geometry.Parse("M4 8h3l2-3h6l2 3h3v12H4z M12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z") },
            new NavEntry { Key = "主动与提醒", Label = "主动与提醒", Icon = Geometry.Parse("M18 8a6 6 0 0 0-12 0c0 7-3 8-3 8h18s-3-1-3-8 M10.5 20a2 2 0 0 0 3 0") },
            new NavEntry { Key = "知识库", Label = "知识库", Icon = Geometry.Parse("M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5z M5 19.5A1.5 1.5 0 0 0 6.5 21H19v-3 M9 7h6 M9 10.5h4") },
            new NavEntry { Key = "微信桥接", Label = "微信桥接", Icon = Geometry.Parse("M21 11.5a8.4 8.4 0 0 1-9 8.4 9.9 9.9 0 0 1-4-.9L3 21l1.9-3.5a8.4 8.4 0 1 1 16.1-6Z M8 10h8 M8 13h5") },
            new NavEntry { Key = "诊断", Label = "诊断", Icon = Geometry.Parse("M3 12h4l2-5 4 10 2-5h6") },
            new NavEntry { Key = "插件市场", Label = "插件市场", Icon = Geometry.Parse("M4 9h16v11H4z M3 5h18v4H3z M10 13h4") },
            new NavEntry { Key = "设置", Label = "设置", Icon = Geometry.Parse("M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 1.56V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.1-1.56 1.7 1.7 0 0 0-1.88.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 8.9a1.7 1.7 0 0 0-.34-1.88l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.56V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9c.12.4.5.86 1.56 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1Z") },
        };

        public MainWindow()
        {
            InitializeComponent();
            // 页级样式在创建第一个页面前读回；文件缺失/非法时它不产生任何本地资源。
            PageAppearance.Load();

            var dir = AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
            _sup = new RuntimeSupervisor(dir);
            _sup.UpdateBlocked = true;
            _pluginMarket = new PluginMarket(dir);
            _phoneFeatures = new PhoneFeatures(_sup, _pluginMarket);
            // 构造时只读持久化配置并套用保活；主机设置本身由状态页和手机端改。
            _hostPower = new HostPower(dir);

            // 正式版不该显示成 v4.0-alpha：那会让用户以为自己装的是测试版，
            // 而且强制更新拿这个版本号做比较，后缀只会添乱。
            var ver = UpdateManifestService.LocalVersion(dir);
            VersionText.Text = ver.Length > 0 ? "v" + ver : "v?";

            foreach (var k in NavKeys) Nav.Items.Add(k);
            Nav.Items.Insert(4, new NavEntry { Key = "语音发送", Label = "语音发送", Icon = Geometry.Parse("M9 3h6v12H9z M5 10v3a7 7 0 0 0 14 0v-3 M12 20v3 M8 23h8") });
            Nav.SelectedIndex = 0;

            _sup.Say("启动器就绪 · " + dir);

            Appearance.Changed += OnAppearanceChanged;
            ApplyAppearance();

            _timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(2) };
            _timer.Tick += async (_, __) =>
            {
                await RefreshAsync();
                await MaybePeriodicUpdateCheckAsync();
                await MaybePeriodicNoticeCheckAsync();
            };
            _timer.Start();

            Loaded += async (_, __) =>
            {
                Nav.SelectedIndex = 0;
                try
                {
                    // 管理员实例可在桌面维护高权限微信，但不能接收普通用户控制台的命令。
                    if (PhoneControl.IsStandardUser() &&
                        (File.Exists(Path.Combine(dir, "手机远程控制", "server.js")) ||
                         File.Exists(Path.Combine(dir, "tools", "remote-console", "server.js"))))
                    {
                        _phoneControl ??= new PhoneControl(dir, (action, payload) =>
                            Dispatcher.InvokeAsync(() => RunPhoneActionAsync(action, payload)).Task.Unwrap());
                    }
                }
                catch (Exception ex) { _sup.SayWarn("手机控制接口启动失败：" + ex.GetType().Name + " · " + ex.Message); }
                try
                {
                    var upgrades = await _pluginMarket.UpgradeLegacyAsync();
                    foreach (var result in upgrades) _sup.SayWarn(result.Message);
                }
                catch (Exception ex) { _sup.SayWarn("旧协议插件检查失败：" + ex.GetType().Name + " · " + ex.Message); }
                await SilentUpdateCheckAsync(allowBlocking: true);
                await CheckNoticesAsync(showPopups: true);
                await RefreshAsync();
            };
            Closing += OnClosingDuringUpdate;
            Closing += OnClosingWithSettings;
            Closed += (_, __) =>
            {
                Appearance.Changed -= OnAppearanceChanged;
                _timer.Stop();
                _phoneControl?.Dispose();
                _hostPower.Dispose();
                _sup.Dispose();
            };
        }

        private async Task<object> RunPhoneActionAsync(string action, JsonElement payload)
        {
            // 主机电源 / 会话状态不碰内核和微信，必须在进程动作守卫之前分发：
            // 否则管理员模式下手机连「电脑锁没锁」都问不了。
            if (HostPower.Handles(action)) return await _hostPower.RunAsync(action, payload);
            if ((action is "start" or "restart" or "restart-bridge" or "restart-wechat") && !_hostPower.ProcessLaunchAllowed)
                return new { ok = false, error = "请在电脑端的「主机」里打开「允许手机启动内核」。" };
            if (PhoneFeatures.Handles(action)) return await _phoneFeatures.RunAsync(action, payload);
            if (action == "configuration-read" || action == "configuration-save")
            {
                if (payload.ValueKind != JsonValueKind.Object || !payload.TryGetProperty("path", out var pathValue) ||
                    pathValue.ValueKind != JsonValueKind.String) return new { ok = false, error = "设置路径无效。" };
                var path = pathValue.GetString();
                var reading = action == "configuration-read";
                var canRead = path is "/api/config" or "/api/persona" or "/api/persona/presets" or "/api/features"
                    or "/api/moments/settings" or "/api/moments/publish-settings" or "/api/reminders" or "/api/settings";
                var canWrite = path is "/api/config" or "/api/persona" or "/api/persona/preset" or "/api/features"
                    or "/api/settings" or "/api/moments/settings" or "/api/moments/publish-settings";
                if ((reading && !canRead) || (!reading && !canWrite))
                    return new { ok = false, error = "这个设置不能通过手机调整。" };
                ApiResult result;
                if (reading)
                    result = await _sup.ReadConfigurationAsync(path);
                else
                {
                    if (!payload.TryGetProperty("body", out var body) || body.ValueKind != JsonValueKind.Object)
                        return new { ok = false, error = "设置内容无效。" };
                    result = await _sup.SaveConfigurationAsync(path, body);
                }
                return result.Ok ? new { ok = true, data = result.Root } : new { ok = false, error = result.Error };
            }
            if (action == "diagnostics")
            {
                var current = await _sup.ProbeAsync();
                return new
                {
                    ok = true,
                    kernelRunning = current.NodeUp,
                    kernelReady = current.NodeReady,
                    bridgeRunning = current.BridgeUp,
                    bridgeOnline = current.BrOnline,
                    wechatAccountVerified = current.BrAccountOk,
                    updateBlocked = _sup.UpdateBlocked,
                    processLaunchAllowed = _hostPower.ProcessLaunchAllowed,
                    logs = _sup.History(120).Select(line => new
                    {
                        time = line.At.ToString("HH:mm:ss"),
                        source = line.Src,
                        level = line.Level.ToString(),
                        text = line.Text.Length > 1500 ? line.Text.Substring(0, 1500) : line.Text,
                    }),
                };
            }

            if (action != "start" && action != "stop" && action != "restart" &&
                action != "restart-bridge" && action != "restart-wechat")
                return new { ok = false, error = "未知操作。" };
            if (_busy || _updating)
                return new { ok = false, error = "启动器正在执行另一项操作。" };
            _busy = true;
            BtnToggle.IsEnabled = BtnRestart.IsEnabled = false;
            try
            {
                if (_sup.UpdateBlocked && action != "stop")
                    return new { ok = false, error = "请等待启动器检查更新或先完成必须的更新。" };
                var before = await _sup.ProbeAsync();
                if (before.ExternalNode && action != "restart-wechat")
                    return new { ok = false, error = "内核由其他进程启动，请先通过原入口停止它。" };

                switch (action)
                {
                    case "start":
                    case "restart":
                        if (action == "restart") await Task.Run(_sup.StopAll);
                        await _sup.StartAllAsync();
                        return _sup.NodeRunning && (await _sup.ProbeAsync()).NodeReady
                            ? new { ok = true, message = "内核已启动。" }
                            : new { ok = false, error = "内核未就绪，请查看诊断。" };
                    case "stop":
                        await Task.Run(_sup.StopAll);
                        return new { ok = true, message = "内核和桥接已停止。" };
                    case "restart-bridge":
                        if (!_sup.NodeRunning) return new { ok = false, error = "请先启动内核。" };
                        await Task.Run(_sup.RestartBridge);
                        return _sup.BridgeRunning
                            ? new { ok = true, message = "桥接进程已启动，等待微信连接。" }
                            : new { ok = false, error = "桥接未启动，请查看诊断。" };
                    default:
                        var error = await _sup.RestartWeChatAsync();
                        return error == null
                            ? new { ok = true, message = "微信已重新打开。若微信要求登录，请在电脑上确认。" }
                            : new { ok = false, error };
                }
            }
            finally
            {
                _busy = false;
                await RefreshAsync();
            }
        }

        // ── 检查更新（左下角按钮 + 右上角小横幅）────────────────
        private bool _updating;
        private bool _checkingUpdates;
        private ManifestCheck _lastManifest;
        private DateTime _lastManifestCheck = DateTime.MinValue;

        // 挂后台不关的用户也要能看到新版：每 6 小时静默查一次（只提示，不拦人）。
        private const int PeriodicCheckHours = 6;

        // ── 公告（远端 JSON + 本地缓存；只提醒，不阻断）────────────
        private AnnouncementFeedResult _notices;
        private DateTime _lastNoticeCheck = DateTime.MinValue;
        private bool _checkingNotices;

        // 挂后台不关的用户也要能看到新公告：每 6 小时静默拉一次，只更新铃铛，不弹窗。
        private const int NoticeCheckHours = 6;

        private void ShowToast(string text)
        {
            var opening = UpdateToast.Visibility != Visibility.Visible;
            var manifest = _lastManifest?.Manifest;
            UpdateToastText.Text = text ?? "已检测到新版本";
            UpdateToastWarning.Text = UpdateManifestService.ReleaseWarning(manifest);
            UpdateToastWarning.Visibility = UpdateToastWarning.Text.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
            UpdateToastNotes.Text = UpdateManifestService.ReleaseSummary(manifest);
            var details = UpdateManifestService.ReleaseDetails(manifest);
            if (opening || details != UpdateToastDetails.Text) UpdateToastDetailsExpander.IsExpanded = false;
            UpdateToastDetails.Text = details;
            UpdateToastDetailsExpander.Visibility = details.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
            UpdateToast.Visibility = Visibility.Visible;
            if (opening)
            {
                UpdateToastSlide.BeginAnimation(TranslateTransform.YProperty,
                    new DoubleAnimation(-32, 0, TimeSpan.FromMilliseconds(220))
                    { EasingFunction = new QuadraticEase { EasingMode = EasingMode.EaseOut } });
                UpdateToast.BeginAnimation(OpacityProperty, new DoubleAnimation(0, 1, TimeSpan.FromMilliseconds(180)));
            }
        }

        private void HideToast()
        {
            UpdateToast.Visibility = Visibility.Collapsed;
        }

        private void OnToastUpdateClick(object sender, RoutedEventArgs e)
        {
            if (_lastManifest != null && _lastManifest.HasUpdate) ApplyManifestPolicy(_lastManifest, interactive: true);
            else OnCheckUpdate(sender, null);
            e.Handled = true;
        }

        private void OnToastDismissClick(object sender, RoutedEventArgs e) => HideToast();

        /// <summary>
        /// 内核启动时如果自动迁移了 3.x 旧记忆，弹一次「已导入并转换格式」。
        /// 服务端在 data\memory\import-report.json 记报告，这里看完就 ack，之后重启不再弹。
        /// </summary>
        private async Task CheckMemoryImportNoticeAsync()
        {
            try
            {
                var res = await Api.Get(_sup.Url, "/api/memory/import/notice");
                if (!res.Ok) return;
                var notice = res.Prop("notice");
                if (notice.ValueKind != JsonValueKind.Object) return;

                var imported = NestedLong(notice, "imported");
                var merged = NestedLong(notice, "merged");
                var messages = NestedLong(notice, "messages");
                var notes = NestedLong(notice, "notes");
                var skipped = NestedLong(notice, "skipped");

                var text = "检测到旧版本（3.x）记忆，已自动导入并转换格式：\n\n";
                if (imported > 0) text += "· 新增 " + imported + " 个聊天\n";
                if (merged > 0) text += "· 合并 " + merged + " 个已有聊天\n";
                text += "· 补进 " + messages + " 条消息 / " + notes + " 条偏好\n";
                if (skipped > 0) text += "· " + skipped + " 个聊天转换失败，详见 data\\whale.log\n";
                text += "\n原文件保留在 data\\memory\\legacy\\，不会删除。\n"
                      + "以后可以在「设置 → 高级 → 旧版记忆」里手动再识别。";

                AppDialog.Show(this, text, "记忆已导入");
                await Api.Post(_sup.Url, "/api/memory/import/ack", "{}");
            }
            catch
            {
                // 提示失败不影响启动，下次启动会再试
            }
        }

        private static long NestedLong(JsonElement el, string name)
        {
            if (el.ValueKind == JsonValueKind.Object && el.TryGetProperty(name, out var v)
                && v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var n)) return n;
            return 0;
        }

        private void SetUpdateButton(bool hasUpdate)
        {
            BtnUpdate.Content = hasUpdate ? "有新版本" : "检查更新";
        }

        private async void OnCheckUpdate(object sender, RoutedEventArgs e)
        {
            if (_updating || _checkingUpdates) return;
            _checkingUpdates = true;
            BtnUpdate.IsEnabled = false;
            StatusLine.Text = "正在检查更新…";
            try
            {
                var chk = await UpdateManifestService.FetchAsync(_sup.BaseDir);
                _lastManifestCheck = DateTime.Now;
                ApplyManifestPolicy(chk, true);
            }
            finally
            {
                BtnUpdate.IsEnabled = true;
                _checkingUpdates = false;
            }
        }

        /// <summary>
        /// 拿清单结果决定界面形态。这里只做「提示 / 强制 / 禁止启动」的判定，
        /// 不下载；真下载交给 UpdateService 下载官方安装包。
        /// </summary>
        private async Task SilentUpdateCheckAsync(bool allowBlocking = false)
        {
            if (_updating || _checkingUpdates) return;
            _checkingUpdates = true;
            _lastManifestCheck = DateTime.Now;
            try
            {
                var chk = await UpdateManifestService.FetchAsync(_sup.BaseDir);
                ApplyManifestPolicy(chk, false, allowBlocking);
            }
            finally { _checkingUpdates = false; }
        }

        /// <summary>
        /// 挂后台一直不关的用户，也需要知道有新版。
        /// 运行中只更新提示和按钮，不弹强制窗——人正在用，突然盖遮罩太粗暴；
        /// 强制 / 熔断仍然只在「启动」那一刻判定，下次重启才真的拦。
        /// </summary>
        private async Task MaybePeriodicUpdateCheckAsync()
        {
            if (_updating) return;
            if ((DateTime.Now - _lastManifestCheck).TotalHours < PeriodicCheckHours) return;
            await SilentUpdateCheckAsync();
        }

        private void ApplyManifestPolicy(ManifestCheck chk, bool interactive, bool allowBlocking = true)
        {
            if (allowBlocking) _sup.UpdateBlocked = chk.Policy == UpdatePolicy.Force || chk.Policy == UpdatePolicy.Kill;
            switch (chk.Policy)
            {
                case UpdatePolicy.Kill:
                    if (!allowBlocking)
                    {
                        // 定时检查不拦人：只在状态行说明，下次启动才真的停用
                        _lastManifest = chk;
                        SetUpdateButton(chk.HasUpdate);
                        ShowToast("当前版本已停用，请更新到 v" + chk.Manifest.Latest);
                        StatusLine.Text = "当前版本已被停用，下次启动需要更新";
                        return;
                    }
                    _lastManifest = null;
                    SetUpdateButton(false);
                    ShowKilled(chk);
                    return;

                case UpdatePolicy.Force:
                    if (!allowBlocking)
                    {
                        // 运行中不打断，退化成提示
                        _lastManifest = chk;
                        SetUpdateButton(true);
                        ShowToast("必须更新到 v" + chk.Manifest.Latest);
                        StatusLine.Text = "当前版本需要更新到 v" + chk.Manifest.Latest + "（下次启动生效）";
                        return;
                    }
                    _lastManifest = chk;
                    SetUpdateButton(true);
                    ShowToast("必须更新到 v" + chk.Manifest.Latest);
                    StatusLine.Text = "当前 v" + chk.Current + " 已停止支持，需要更新到 v" + chk.Manifest.Latest;
                    _ = RunUpdateAsync(chk, askFirst: false);   // 强制态不给「以后再说」
                    return;

                case UpdatePolicy.Warn:
                    _lastManifest = chk;
                    SetUpdateButton(true);
                    ShowToast("已检测到新版本 v" + chk.Manifest.Latest);
                    StatusLine.Text = chk.FromCache
                        ? "发现新版本 v" + chk.Manifest.Latest + "（" + chk.Error + "）"
                        : "发现新版本 v" + chk.Manifest.Latest + "（当前 v" + chk.Current + "）";
                    if (interactive) _ = RunUpdateAsync(chk, askFirst: true);
                    return;

                default:
                    _lastManifest = null;
                    HideToast();
                    SetUpdateButton(false);
                    StatusLine.Text = chk.Error.Length > 0
                        ? "检查更新失败：" + chk.Error + "（不影响使用）"
                        : "已是最新 v" + (chk.Current.Length > 0 ? chk.Current : "?");
                    return;
            }
        }

        /// <summary>被熔断：说明原因后退出，不创建主界面。宁可停掉，也别让人用会写坏数据的版本。</summary>
        private void ShowKilled(ManifestCheck chk)
        {
            var msg = "当前版本 v" + chk.Current + " 已被停用。\n\n"
                + (chk.Manifest != null && chk.Manifest.Message.Length > 0
                    ? chk.Manifest.Message
                    : "这个版本存在已知的严重问题，请下载最新版。")
                + "\n\n请到 GitHub Releases 下载最新安装包。";
            AppDialog.Show(this, msg, "版本已停用", danger: true);
            Application.Current.Shutdown();
        }

        // ── 公告：启动弹窗 + 顶栏铃铛看历史 ──────────────────────

        /// <summary>
        /// 拉一次公告。showPopups=false 用于运行中的周期检查：只更新缓存和铃铛，不打断用户。
        /// 公告永远不阻断启动：拿不到、解析失败、写状态失败都只是少一次提示。
        /// </summary>
        private async Task CheckNoticesAsync(bool showPopups)
        {
            if (_checkingNotices) return;
            _checkingNotices = true;
            _lastNoticeCheck = DateTime.Now;
            try
            {
                _notices = await AnnouncementFeed.FetchAsync(_sup.BaseDir);
                UpdateNoticeBadge();
                if (_notices.FromLocal) _sup.Say("公告读自本机 announcements.json（仅本机可见）");
                if (!showPopups || _updating) return;
                // 强制更新 / 熔断优先：正在走更新流程时不插公告，下一次启动再说。
                if (_lastManifest != null
                    && (_lastManifest.Policy == UpdatePolicy.Force || _lastManifest.Policy == UpdatePolicy.Kill)) return;
                await ShowAnnouncementPopupsAsync();
            }
            catch (Exception ex)
            {
                _sup.SayWarn("公告读取失败：" + ex.GetType().Name);
            }
            finally
            {
                _checkingNotices = false;
            }
        }

        private async Task MaybePeriodicNoticeCheckAsync()
        {
            if ((DateTime.Now - _lastNoticeCheck).TotalHours < NoticeCheckHours) return;
            await CheckNoticesAsync(showPopups: false);
        }

        /// <summary>一次启动最多弹 config 里的条数（本地钳到 0~20）；每条 id 一辈子只弹一次。</summary>
        private async Task ShowAnnouncementPopupsAsync()
        {
            var feed = _notices;
            if (feed == null || !feed.Config.PopupsEnabled) return;
            var batch = feed.Unread.Take(Math.Min(feed.Config.MaxPopupsPerLaunch, feed.UnreadCount)).ToList();
            if (batch.Count == 0) return;

            // 先把更新检查和状态刷新走完再弹；延迟也允许运营端在远端 JSON 里调。
            if (feed.Config.PopupDelayMs > 0) await Task.Delay(feed.Config.PopupDelayMs);
            if (_updating) return;

            for (var i = 0; i < batch.Count; i++)
            {
                var item = batch[i];
                var more = i + 1 < batch.Count;
                var keepGoing = ShowAnnouncementPopup(item, more);
                feed.MarkRead(item.Id);
                AnnouncementFeed.MarkRead(new[] { item.Id });
                if (keepGoing) continue;

                // 用户点了「跳过本批」：把这次没弹到的一起记已读，别下次启动继续烦人。
                var skipped = batch.Skip(i + 1).Select(next => next.Id).ToList();
                foreach (var id in skipped) feed.MarkRead(id);
                if (skipped.Count > 0) AnnouncementFeed.MarkRead(skipped);
                break;
            }
            UpdateNoticeBadge();
        }

        /// <summary>弹一条公告；返回 false 表示用户选择了「跳过本批」。</summary>
        private bool ShowAnnouncementPopup(Announcement item, bool moreAfter)
        {
            var danger = item.Level == "critical";
            var label = item.Action == "open_url" ? "打开链接"
                : item.Action == "check_update" ? "检查更新" : null;

            if (label == null)
            {
                AppDialog.Show(this, item.Body, item.Title, danger);
                return true;
            }

            var open = AppDialog.Confirm(this, item.Body, item.Title, danger,
                okText: label, cancelText: moreAfter ? "跳过本批" : "知道了");
            if (!open) return !moreAfter;   // 还有下一条时取消 = 跳过本批；最后一条取消就是普通关闭
            if (item.Action == "open_url") OpenNoticeUrl(item.Url);
            else if (item.Action == "check_update") OnCheckUpdate(this, null);
            return true;
        }

        private void OpenNoticeUrl(string url)
        {
            // 远端链接在解析阶段已经过白名单；这里再挡一层，避免以后有人拿字段拼 URL 绕过校验。
            if (!AnnouncementFeed.IsAllowedUrl(url))
            {
                AppDialog.Show(this, "这条公告的链接不在允许的域名内，已拒绝打开。", "公告", danger: true);
                return;
            }
            OpenExternal(url, "打开公告链接失败");
        }

        private void UpdateNoticeBadge()
        {
            var unread = _notices?.UnreadCount ?? 0;
            if (unread <= 0)
            {
                NoticeDot.Visibility = Visibility.Collapsed;
                BtnNotices.ToolTip = "公告";
                return;
            }
            NoticeDotText.Text = unread > 9 ? "9+" : unread.ToString();
            NoticeDot.Visibility = Visibility.Visible;
            BtnNotices.ToolTip = "公告（" + unread + " 条未读）";
        }

        private void OnOpenNotices(object sender, RoutedEventArgs e)
        {
            var feed = _notices;
            if (feed == null)
            {
                AppDialog.Show(this, "还没有读到公告，请稍后再试。", "公告");
                return;
            }

            AppDialog.ShowContent("公告", new NoticeCenter(feed.All, feed.Read, OnNoticeAction), 640);
            // 打开过就算已读：铃铛数字代表「还有几条没主动提醒过」。
            var unread = feed.Unread.Select(item => item.Id).ToList();
            foreach (var id in unread) feed.MarkRead(id);
            if (unread.Count > 0) AnnouncementFeed.MarkRead(unread);
            UpdateNoticeBadge();
        }

        private void OnNoticeAction(Announcement item)
        {
            if (item == null) return;
            if (item.Action == "open_url") OpenNoticeUrl(item.Url);
            else if (item.Action == "check_update") OnCheckUpdate(this, null);
        }

        /// <summary>
        /// 真正下载并换版：下载官方安装包、校验 SHA256 后静默覆盖安装。
        /// askFirst=false 用于强制态：不再问「现在更新吗」。
        /// </summary>
        private async Task RunUpdateAsync(ManifestCheck chk, bool askFirst)
        {
            if (_updating || chk == null || chk.Manifest == null) return;
            var lockDetail = "";
            if (_sup.MemoryMigrationRunning || _sup.MigrationLockActive(out lockDetail))
            {
                StatusLine.Text = "更新暂缓：" + (string.IsNullOrEmpty(lockDetail) ? "记忆转换进行中。" : lockDetail);
                return;
            }
            var latest = chk.Manifest.Latest;

            if (askFirst)
            {
                if (!AppDialog.Confirm(this,
                    "发现新版本 v" + latest + "（当前 v" + chk.Current + "）。\n\n"
                    + (chk.Manifest.Message.Length > 0 ? chk.Manifest.Message + "\n\n" : "")
                    + "恢复步骤：https://bot.zyyc.cc/guide/#recovery\n"
                    + "更新会下载官方安装包，校验 SHA256 后覆盖安装。首次启动可能转换记忆并替换旧协议插件，请先备份完整安装目录。\n"
                    + "更新期间启动器会退出，结束后自动重新打开。\n\n现在更新吗？",
                    "检查更新", okText: "现在更新", cancelText: "稍后",
                    warningText: UpdateManifestService.ReleaseWarning(chk.Manifest), critical: true)) return;
            }

            _updating = true;
            _sup.UpdateInProgress = true;
            BtnUpdate.IsEnabled = false;
            ShowUpdateProgress("正在更新…", -1);
            try
            {
                // 进度每来一条就回传一次（Progress<T> 会切回 UI 线程）
                var prog = new Progress<UpdateService.Progress>((p) => ShowUpdateProgress(p.Text, p.Percent));
                var outcome = await UpdateService.ApplyAsync(_sup.BaseDir, latest, prog);
                if (!outcome.Ok)
                {
                    HideUpdateProgress();
                    StatusLine.Text = "更新失败：" + outcome.Error;
                    // 强制态不能「失败也照常用」：提示完退出，下次启动还会再拦
                    if (!askFirst)
                    {
                        AppDialog.Show(this,
                            "必须更新到 v" + latest + " 才能继续使用，但自动更新失败了：\n\n" + outcome.Error,
                            "必须更新", danger: true);
                        if (_sup.MemoryMigrationRunning || _sup.MigrationLockActive(out _))
                        {
                            HideUpdateProgress();
                            StatusLine.Text = "记忆转换已开始，更新暂缓退出；请等转换结束后重新检查更新。";
                            return;
                        }
                        Application.Current.Shutdown();
                        return;
                    }
                    AppDialog.Show(this, "更新失败：" + outcome.Error + "\n\n再点一次「检查更新」可以重试。",
                        "检查更新", danger: true);
                    return;
                }

                // apply.ps1 已经接手——等本进程退出后装包，装完自己拉起新版。
                // 这里不能再重启自己，否则会跟安装器抢同一个 exe。
                StatusLine.Text = "正在安装 v" + latest + "，启动器会退出并在安装完成后自动重新打开…";
                await Task.Delay(800);
                if (_sup.MemoryMigrationRunning || _sup.MigrationLockActive(out _))
                {
                    HideUpdateProgress();
                    StatusLine.Text = "记忆转换已开始，更新暂缓退出；请等转换结束后重新检查更新。";
                    return;
                }
                Application.Current.Shutdown();
                return;
            }
            finally
            {
                _updating = false;
                _sup.UpdateInProgress = false;
                BtnUpdate.IsEnabled = true;
            }
        }

        /// <summary>进度条 + 一句话。Percent &lt; 0 时走不确定态（解压/备份这种没有百分比的步骤）。</summary>
        private void ShowUpdateProgress(string text, double percent)
        {
            if (!string.IsNullOrEmpty(text)) StatusLine.Text = text;
            UpdateBar.Visibility = Visibility.Visible;
            if (percent < 0)
            {
                UpdateBar.IsIndeterminate = true;
                UpdatePct.Visibility = Visibility.Collapsed;
            }
            else
            {
                UpdateBar.IsIndeterminate = false;
                UpdateBar.Value = Math.Max(0, Math.Min(100, percent));
                UpdatePct.Text = (int)percent + "%";
                UpdatePct.Visibility = Visibility.Visible;
            }
        }

        private void HideUpdateProgress()
        {
            UpdateBar.Visibility = Visibility.Collapsed;
            UpdatePct.Visibility = Visibility.Collapsed;
        }

        /// <summary>更新中关窗口：说清楚关掉也不会中断，让用户自己决定。</summary>
        private void OnClosingDuringUpdate(object sender, System.ComponentModel.CancelEventArgs e)
        {
            var lockDetail = "";
            if (_sup.MemoryMigrationRunning || _sup.MigrationProcessActive(out lockDetail))
            {
                e.Cancel = true;
                StatusLine.Text = string.IsNullOrEmpty(lockDetail)
                    ? "记忆转换工具还在运行，请等它结束后再关闭。"
                    : lockDetail + "请等它结束后再关闭。";
                return;
            }
            if (!_updating || _closingAfterSave) return;
            if (!AppDialog.Confirm(this,
                "更新还在进行。\n\n" +
                "关掉窗口不会中断更新：下载和安装会在后台继续，装完会自动把启动器重新打开。\n\n现在关吗？",
                "更新进行中", danger: true, okText: "现在关闭", cancelText: "继续等待")) e.Cancel = true;
        }

        // ── 外观：主题 / 背景图 / 标题栏 ────────────────────────
        private void ApplyAppearance()
        {
            var dark = Appearance.IsDark;
            // 字体族和基准字号由主题包决定；没有主题时就是原来的 Microsoft YaHei UI / 12.5。
            FontFamily = new FontFamily(Appearance.UiFontFamily);
            FontSize = Appearance.BaseFontSize;
            if (IconMoon != null)
            {
                IconMoon.Visibility = dark ? Visibility.Visible : Visibility.Collapsed;
                IconSun.Visibility = dark ? Visibility.Collapsed : Visibility.Visible;
            }

            var bmp = Appearance.LoadBackdrop();
            if (BackdropImage != null)
            {
                BackdropImage.Source = bmp;
                BackdropImage.Stretch = Appearance.BackdropStretch;
                BackdropImage.Opacity = Appearance.BackdropOpacity;
                if (BackdropScale != null)
                {
                    // 只有「等比裁剪」需要放大一点藏住模糊软边；拉伸 / 完整显示要保留原图边界。
                    var zoom = Appearance.BackdropFit == "fill" ? 1.06 : 1.0;
                    BackdropScale.ScaleX = zoom;
                    BackdropScale.ScaleY = zoom;
                }
                if (BackdropBlurEffect != null) BackdropBlurEffect.Radius = Appearance.BackdropBlur;
                BackdropLayer.Visibility = bmp == null ? Visibility.Collapsed : Visibility.Visible;
            }

            ApplyTopBarDefaults();
            if (_appliedTitleTheme != Appearance.Theme)
            {
                ApplyTitleBar();
                _appliedTitleTheme = Appearance.Theme;
            }

            // 页级样式取"全局尺寸 × 页面缩放"，全局值刚被上面刷新过，这里一并重算。
            // 弹窗/更新横幅不在页面子树里，不受影响。
            PageAppearance.RefreshAll();
        }

        // 顶栏和系统标题栏只跟深浅主题走，拖滑块 / 改颜色时不用重复刷。
        private static readonly string[] TopBarKeys =
        {
            "BgTop", "Line", "Text", "Text2", "Muted", "Dim", "Accent",
            "ChipBg", "CardBorder", "Surface3", "Idle", "TopBtnHover",
            "GhostBg", "GhostHover", "PrimaryBg", "PrimaryFg", "PrimaryHover",
        };

        private string _appliedTopBarKey;
        private string _appliedTitleTheme;

        private void ApplyTopBarDefaults()
        {
            if (TopBar == null) return;
            // 背景图有无会改变顶栏的玻璃厚度，缓存键里带上它，换图 / 清除时才会重刷。
            var key = Appearance.Theme + "|" + (Appearance.HasBackdrop ? "1" : "0");
            if (_appliedTopBarKey == key) return;
            foreach (var k in TopBarKeys)
                TopBar.Resources[k] = new SolidColorBrush(Appearance.TopBarColor(k));
            _appliedTopBarKey = key;
        }

        private void OnAppearanceChanged() => ApplyAppearance();

        private void OnToggleTheme(object sender, RoutedEventArgs e)
        {
            Appearance.SetTheme(Appearance.IsDark ? "light" : "dark");
        }

        private void ApplyTitleBar()
        {
            var hwnd = new WindowInteropHelper(this).Handle;
            if (hwnd == IntPtr.Zero) return;
            int dark = Appearance.IsDark ? 1 : 0;
            // 20 = DWMWA_USE_IMMERSIVE_DARK_MODE（Win10 2004+），老系统用 19
            if (DwmSetWindowAttribute(hwnd, 20, ref dark, sizeof(int)) != 0)
                DwmSetWindowAttribute(hwnd, 19, ref dark, sizeof(int));

            // Win11：把系统标题栏也染成主题色，避免深色界面顶着一根白条
            var bg = Appearance.IsDark ? Color.FromRgb(0x0C, 0x12, 0x1A) : Color.FromRgb(0xF4, 0xF6, 0xF9);
            var fg = Appearance.IsDark ? Color.FromRgb(0xF4, 0xF7, 0xFA) : Color.FromRgb(0x12, 0x17, 0x22);
            var line = Appearance.IsDark ? Color.FromRgb(0x24, 0x31, 0x40) : Color.FromRgb(0xE5, 0xE9, 0xF0);
            int caption = ToColorRef(bg), text = ToColorRef(fg), border = ToColorRef(line);
            DwmSetWindowAttribute(hwnd, 35, ref caption, sizeof(int)); // DWMWA_CAPTION_COLOR
            DwmSetWindowAttribute(hwnd, 36, ref text, sizeof(int));    // DWMWA_TEXT_COLOR
            DwmSetWindowAttribute(hwnd, 34, ref border, sizeof(int));  // DWMWA_BORDER_COLOR
        }

        private static int ToColorRef(Color c) => c.R | (c.G << 8) | (c.B << 16);

        protected override void OnSourceInitialized(EventArgs e)
        {
            base.OnSourceInitialized(e);
            var hwnd = new WindowInteropHelper(this).Handle;

            // 常态提权后，非管理员资源管理器的拖拽会被 UIPI 拦掉；放行这三条消息即可
            const uint MSGFLT_ALLOW = 1;
            ChangeWindowMessageFilterEx(hwnd, 0x0233 /* WM_DROPFILES */, MSGFLT_ALLOW, IntPtr.Zero);
            ChangeWindowMessageFilterEx(hwnd, 0x0049 /* WM_COPYGLOBALDATA */, MSGFLT_ALLOW, IntPtr.Zero);
            ChangeWindowMessageFilterEx(hwnd, 0x004A /* WM_COPYDATA */, MSGFLT_ALLOW, IntPtr.Zero);

            ApplyTitleBar();
            _appliedTitleTheme = Appearance.Theme;
        }

        [DllImport("dwmapi.dll", PreserveSig = true)]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool ChangeWindowMessageFilterEx(IntPtr hwnd, uint msg, uint action, IntPtr changeInfo);

        // ── 导航 ────────────────────────────────────────────────
        private async void OnNavChanged(object sender, SelectionChangedEventArgs e)
        {
            if (e.Source != Nav || _navigating || _closingSettings ||
                Nav.SelectedItem is not NavEntry target || target == _currentNav) return;

            _navigating = true;
            try
            {
                if (_currentNav != null && !await SaveOutgoingSettingsAsync())
                {
                    Nav.SelectedItem = _currentNav;
                    return;
                }

                if (!_closingSettings && Nav.SelectedItem is NavEntry latest)
                    ShowPage(latest);
            }
            finally { _navigating = false; }
        }

        private Task<bool> SaveOutgoingSettingsAsync()
        {
            if (_savingOutgoingSettings is { IsCompleted: false }) return _savingOutgoingSettings;
            return _savingOutgoingSettings = SaveCurrentPageAsync();
        }

        private async Task<bool> SaveCurrentPageAsync()
        {
            var content = Host.Content as UserControl;
            if (content == null) return true;
            // 把焦点移出表单，让已有的失焦保存先入队，仍在当前页时等待结果。
            if (content.IsKeyboardFocusWithin) Nav.Focus();
            var wasEnabled = Host.IsEnabled;
            Host.IsEnabled = false;
            try
            {
                if (content is IPendingSettings settings && !await settings.SavePendingSettingsAsync())
                {
                    StatusLine.Text = "当前设置未保存，请检查本页提示。";
                    return false;
                }
                await _sup.FlushConfigurationWritesAsync();
                return true;
            }
            catch (Exception ex)
            {
                StatusLine.Text = "保存设置失败：" + Api.FriendlyError(ex);
                return false;
            }
            finally { Host.IsEnabled = wasEnabled; }
        }

        private async void OnClosingWithSettings(object sender, System.ComponentModel.CancelEventArgs e)
        {
            if (e.Cancel || _closingAfterSave) return;
            e.Cancel = true;
            if (_closingSettings) return;
            _closingSettings = true;
            try
            {
                var saved = await SaveOutgoingSettingsAsync();
                if (!saved && !AppDialog.Confirm(this, "当前页还有未保存的修改。可以返回检查后再保存。",
                    "设置未保存", danger: true, okText: "放弃修改并退出", cancelText: "返回检查")) return;

                // Closing 必须先返回，不能在同一轮关闭事件里再次调用 Close。
                await Dispatcher.Yield(DispatcherPriority.Background);
                _closingAfterSave = true;
                Close();
            }
            finally
            {
                _closingSettings = false;
                _closingAfterSave = false;
                if (IsLoaded && _currentNav != null && Nav.SelectedItem != _currentNav)
                    Nav.SelectedItem = _currentNav;
            }
        }

        private void ShowPage(NavEntry target)
        {
            var key = target.Key;
            if (!_pages.TryGetValue(key, out var page))
            {
                try
                {
                    page = CreatePage(key);
                }
                catch (Exception ex)
                {
                    _sup.SayError("页面创建失败（" + key + "）：" + ex.Message);
                    page = new PlaceholderPage(key, "这一页创建失败了：" + ex.Message);
                }
                _pages[key] = page;
                // 页级样式挂在页根本身：页面缓存复用时本地资源仍在，切主题时由
                // ApplyAppearance → PageAppearance.RefreshAll() 统一重算。
                var pageId = PageAppearance.PageIdFor(key);
                if (pageId != null) PageAppearance.Attach(pageId, page);
            }
            _currentNav = target;
            Host.Content = page;
            if (page is IRefreshable r) _ = r.RefreshAsync();
        }

        private UserControl CreatePage(string key)
        {
            switch (key)
            {
                case "状态": return new StatusPage(_sup, _hostPower);
                case "人设": return new PersonaPage(_sup);
                case "表情包": return new StickerPage(_sup);
                case "语音发送": return new VoiceSendPage(_sup);
                case "朋友圈": return new MomentsPage(_sup);
                case "主动与提醒": return new ReminderPage(_sup);
                case "知识库": return new KnowledgePage(_sup);
                case "微信桥接": return new BridgePage(_sup);
                case "诊断": return new DiagPage(_sup);
                case "插件市场": return new PluginMarketPage(_pluginMarket, UpdateManifestService.LocalVersion(_sup.BaseDir), _sup);
                case "设置": return new SettingsPage(_sup);
                default:
                    return new PlaceholderPage(key, "这一页还没做。");
            }
        }

        private void GoTo(string key)
        {
            var item = Nav.Items.OfType<NavEntry>().FirstOrDefault(x => x.Key == key);
            if (item == null) return;
            Nav.SelectedItem = item;
            Nav.ScrollIntoView(item);
        }

        private void OnSettings(object sender, RoutedEventArgs e) => GoTo("设置");

        private void OnOpenWebsite(object sender, RoutedEventArgs e) => OpenExternal(OfficialSite, "打开官网失败");

        private void OnOpenSponsor(object sender, RoutedEventArgs e) => OpenExternal(SponsorPage, "打开赞助页面失败");

        /// <summary>常驻 Star 入口：和状态页那条细条用同一个仓库地址。</summary>
        private void OnOpenStar(object sender, RoutedEventArgs e)
            => OpenExternal(StarPrompt.RepositoryUrl, "打开 GitHub 失败");

        private void OpenExternal(string url, string failureTitle)
        {
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                AppDialog.Show(this, failureTitle + "：\n" + ex.Message + "\n\n可以手动在浏览器打开：" + url, failureTitle);
            }
        }

        // ── 顶栏动作 ────────────────────────────────────────────
        private bool AnythingRunning => _sup.NodeRunning || _sup.BridgeRunning;

        private async void OnToggle(object sender, RoutedEventArgs e)
        {
            if (_busy) return;
            _busy = true;
            BtnToggle.IsEnabled = BtnRestart.IsEnabled = false;
            var startFailure = "";
            try
            {
                if (AnythingRunning)
                {
                    _sup.Say("— 停止中 —");
                    await Task.Run(() => _sup.StopAll());
                    await Task.Delay(200);
                }
                else
                {
                    _sup.Say("— 启动中 —");
                    await _sup.StartAllAsync(clearRestartHistory: false);
                    startFailure = _sup.LastStartFailure;
                }
            }
            finally
            {
                _busy = false;
                await RefreshAsync();
                if (!string.IsNullOrEmpty(startFailure))
                {
                    // RefreshAsync 会把状态行改回“就绪”；失败必须最后覆盖并立即弹窗。
                    StatusLine.Text = startFailure;
                    AppDialog.Show(this, startFailure, "启动失败", danger: true);
                }
            }
        }

        private async void OnRestart(object sender, RoutedEventArgs e)
        {
            if (_busy) return;
            _busy = true;
            BtnToggle.IsEnabled = BtnRestart.IsEnabled = false;
            var startFailure = "";
            try
            {
                _sup.Say("— 重启中 —");
                await Task.Run(() => _sup.StopAll());
                await Task.Delay(600);
                await _sup.StartAllAsync(clearRestartHistory: false);
                startFailure = _sup.LastStartFailure;
            }
            finally
            {
                _busy = false;
                await RefreshAsync();
                if (!string.IsNullOrEmpty(startFailure))
                {
                    StatusLine.Text = startFailure;
                    AppDialog.Show(this, startFailure, "启动失败", danger: true);
                }
            }
        }

        public void OpenDataDir()
        {
            try
            {
                Directory.CreateDirectory(_sup.DataDir);
                Process.Start(new ProcessStartInfo(_sup.DataDir) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                _sup.SayWarn("打开数据目录失败：" + ex.Message);
            }
        }

        // ── 刷新 ────────────────────────────────────────────────
        private async Task RefreshAsync()
        {
            if (_refreshing) return;
            _refreshing = true;
            try
            {
                var s = await _sup.ProbeAsync();

                // 内核每次就绪后查一次：启动时自动迁移了旧记忆就弹一次提示（ack 后不再弹）
                if (!s.NodeReady || s.ExternalNode) _memoryNoticeChecked = false;
                else if (!_memoryNoticeChecked)
                {
                    _memoryNoticeChecked = true;
                    _ = CheckMemoryImportNoticeAsync();
                }

                DotNode.Fill = s.NodeReady ? (Brush)FindResource("Ok") : (Brush)FindResource(s.NodeUp ? "Warn" : "Idle");
                DotBridge.Fill = s.BrOnline ? (Brush)FindResource("Ok")
                    : (s.NodeUp ? (Brush)FindResource("Warn") : (Brush)FindResource("Idle"));
                DotWechat.Fill = s.BrOnline && s.BrAccountOk ? (Brush)FindResource("Ok")
                    : (s.BrOnline ? (Brush)FindResource("Warn") : (Brush)FindResource("Idle"));

                NodeStateText.Text = s.NodeUp ? "端口 " + s.Port : "内核未启动";
                BridgeStateText.Text = s.BrOnline ? "在线" : (s.BridgeUp ? "连接中" : s.NodeUp ? "离线" : "未启动");

                var who = s.BrOnline ? (string.IsNullOrEmpty(s.BrAccountNick) ? s.BrAccount : s.BrAccountNick) : "";
                WechatStateText.Text = s.BrOnline ? (s.BrAccountOk ? "已登录" : "待确认") : "未登录";
                WechatLabel.ToolTip = string.IsNullOrEmpty(who) ? "微信" : "微信 · " + who;
                var ownsProcesses = AnythingRunning;
                const string externalTip = "内核已在后台运行，请用原来的方式管理它";
                BtnToggleText.Text = ownsProcesses ? "停止" : s.ExternalNode ? "后台运行中" : "启动";
                BtnToggle.IsEnabled = !_busy && (ownsProcesses || !s.ExternalNode);
                BtnToggle.ToolTip = s.ExternalNode && !ownsProcesses ? externalTip : null;
                BtnRestart.IsEnabled = !_busy && !s.ExternalNode;
                BtnRestart.ToolTip = s.ExternalNode ? externalTip : "先停内核与桥接，再按固定顺序重启";

                // 内核与端口已经并进顶栏的内核胶囊；这里只说桥接和需要处理的状态
                var parts = new List<string>();
                if (s.ExternalNode) parts.Add("内核由后台启动");
                if (s.NodeUp)
                {
                    if (s.BrOnline) parts.Add(s.BrLastSeenSec >= 0 ? $"桥接 {s.BrLastSeenSec} 秒前心跳" : "桥接在线");
                    else parts.Add("桥接离线");
                }
                if (s.NodeUp && s.NeedsKey && !s.HasKey) parts.Add("还没填 Key");
                if (s.StFailed > 0) parts.Add($"发送失败 {s.StFailed}");
                // 更新期间这行归更新流程管，别被两秒一次的刷新覆盖掉
                if (!_updating) StatusLine.Text = parts.Count > 0 ? string.Join(" · ", parts) : "启动器就绪";

                if (Host.Content is IRefreshable r) await r.RefreshAsync();
            }
            catch (Exception ex)
            {
                StatusLine.Text = "刷新状态出错：" + ex.Message;
            }
            finally { _refreshing = false; }
        }

    }
}
