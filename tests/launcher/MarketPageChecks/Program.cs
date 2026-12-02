using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Threading;
using WhaleLauncher;

// 真实插件市场页的布局回归（STA、进程内加载启动器源码，不显示主窗口、不联网、不启动微信）：
//   - 四行卡片结构与标准高度；
//   - 按实际可用宽度分列（阈值上下、来回 resize、滚动条出现、零/少量条目）；
//   - 简介按 Unicode 文本元素截断且省略号计入 30；
//   - 点卡片能进详情、点卡片里的按钮不会顺带进详情；
//   - 从详情返回时恢复列表滚动位置。
// PluginMarketPage / PluginInfo 是 internal，用反射构造；没有新增产品可见接口。

internal static class Program
{
    private static int _pass;
    private static int _fail;
    private static object _page;
    private static Type _pageType;
    private static FrameworkElement _pageElement;
    private static Grid _cards;
    private static DockPanel _listPanel;
    private static DockPanel _detailPanel;
    private static ScrollViewer _detailScroll;
    private static ScrollViewer _marketScroll;
    private static object _market;
    private static string _baseDir;

    [STAThread]
    private static int Main()
    {
        try
        {
            var app = new App { ShutdownMode = ShutdownMode.OnExplicitShutdown };
            app.InitializeComponent();
            BuildPage();
            CatalogCacheRoundTrip();
            LevelCategoriesPinOfficialsOnlyInAll();
            InstalledViewKeepsCatalogComments();
            SearchTextIsLeftAligned();

            FourRowStructure();
            OfficialBadgePreservesLayout();
            CardShowsRequestedSummaryActions();
            PluginsDisabledBlocksInstall();
            ResponsiveColumns();
            ResponsiveColumnsByLayoutEvents();
            ResizeRoundTrip();
            ScrollbarWidthIsNotDoubleSubtracted();
            FewItemsKeepTheirSlot();
            ZeroItemsShowEmptyState();
            EmojiDescription();
            DetailSummaryMatchesPluginPage();
            CardClickExcludesButtons();
            BackRestoresScroll();
            DetailPageScrollsVertically();
            SettingsFormatsRenderControls();
            DetailPermissionChoicesDriveEnableAndSettings();
            SettingsNumericFieldsGetSliders();
        }
        catch (Exception ex)
        {
            Console.WriteLine("HARNESS ERROR: " + ex);
            return 2;
        }

        Console.WriteLine();
        Console.WriteLine($"MarketPageChecks: {_pass} passed, {_fail} failed");
        return _fail == 0 ? 0 : 1;
    }

    private static void BuildPage()
    {
        var asm = typeof(App).Assembly;
        _pageType = asm.GetType("WhaleLauncher.Views.PluginMarketPage", throwOnError: true);
        var marketType = asm.GetType("WhaleLauncher.PluginMarket", throwOnError: true);
        // 沙箱可能拒绝写系统临时目录；放进本次构建输出目录，跑完留在 artifacts 下便于复现。
        _baseDir = Path.Combine(AppContext.BaseDirectory, "fixture-data", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_baseDir);
        var market = Activator.CreateInstance(marketType,
            BindingFlags.Instance | BindingFlags.NonPublic, null, new object[] { _baseDir }, null);
        _market = market;
        var supervisor = new RuntimeSupervisor(_baseDir);
        _page = Activator.CreateInstance(_pageType,
            BindingFlags.Instance | BindingFlags.NonPublic, null, new object[] { market, "4.3.0", supervisor }, null);
        _pageElement = (FrameworkElement)_page;
        _pageElement.SetResourceReference(Control.ForegroundProperty, "Text");
        _pageElement.SetResourceReference(Control.BackgroundProperty, "Bg");
        _cards = (Grid)_pageElement.FindName("Cards");
        _listPanel = (DockPanel)_pageElement.FindName("ListPanel");
        _detailPanel = (DockPanel)_pageElement.FindName("DetailPanel");
        _detailScroll = (ScrollViewer)_pageElement.FindName("DetailScroll");
        _marketScroll = (ScrollViewer)_pageElement.FindName("MarketScroll");
        if (_cards == null || _listPanel == null || _detailPanel == null || _detailScroll == null || _marketScroll == null)
            throw new InvalidOperationException("市场页缺少预期的 XAML 元素");
    }

    private static void FourRowStructure()
    {
        SetCatalog(12);
        Layout(1044, 2000);
        var cards = CardBorders();
        Check(cards.Count == 12, "12 个目录条目生成 12 张卡", cards.Count);

        foreach (var card in cards)
        {
            var body = card.Child as Grid;
            Check(body != null, "卡片内容是 Grid");
            if (body == null) continue;
            Check(body.RowDefinitions.Count == 5, "卡片 4 行内容 + 1 个弹性占位", body.RowDefinitions.Count);

            var title = body.Children.OfType<TextBlock>().Single(t => Grid.GetRow(t) == 0);
            var authorRow = body.Children.OfType<Grid>().Single(t => Grid.GetRow(t) == 1);
            var author = authorRow.Children.OfType<TextBlock>().Single();
            var description = body.Children.OfType<TextBlock>().Single(t => Grid.GetRow(t) == 2);
            Check(title.TextWrapping == TextWrapping.NoWrap && title.TextTrimming == TextTrimming.CharacterEllipsis,
                "标题单行截断");
            Check(author.Text.Contains("·  v1.0.0", StringComparison.Ordinal), "作者行包含版本", author.Text);
            Check(author.TextWrapping == TextWrapping.NoWrap && author.TextTrimming == TextTrimming.CharacterEllipsis,
                "作者+版本单行截断");
            var levelBadge = authorRow.Children.OfType<Border>().Single();
            Check((levelBadge.Child as TextBlock)?.Text?.StartsWith("LV.", StringComparison.Ordinal) == true,
                "版本后显示 LV.X 等级徽标", (levelBadge.Child as TextBlock)?.Text);
            Check(description.TextWrapping == TextWrapping.Wrap && description.TextTrimming == TextTrimming.None,
                "简介允许两行完整显示");
            Check(TextElements(description.Text) <= 30, "简介不超过 30 个文本元素", description.Text);

            var actions = body.Children.OfType<Grid>().Single(g => Grid.GetRow(g) == 4);
            Check(actions.Children.OfType<StackPanel>().Count() == 2, "底行有活动区和主操作区",
                actions.Children.Count);
            var panels = actions.Children.OfType<StackPanel>().ToArray();
            Check(panels[0].ActualWidth + panels[1].ActualWidth <= actions.ActualWidth + 0.5,
                "底行按钮不挤出卡片", $"{panels[0].ActualWidth}+{panels[1].ActualWidth}/{actions.ActualWidth}");
        }

        var heights = cards.Select(c => c.Height).Distinct().ToList();
        Check(heights.Count == 1, "所有卡片标准高度一致", string.Join(",", heights));
        var actualHeights = cards.Select(c => c.ActualHeight).Distinct().ToList();
        Check(actualHeights.Count == 1, "布局后卡片实际高度一致", string.Join(",", actualHeights));
        Check(cards[0].Height >= 170 && cards[0].Height <= 178, "默认卡高接近 174", cards[0].Height);
    }

    private static void OfficialBadgePreservesLayout()
    {
        SetCatalog(2);
        var catalog = (Array)_pageType.GetField("_catalog", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(_page);
        var info = catalog.GetValue(0);
        info.GetType().GetProperty("IsOfficial", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(info, true);
        info.GetType().GetProperty("Name").SetValue(info, "梗 Wiki · 很长的官方插件标题用于验证省略行为");
        PrivateMethod("Render", 0).Invoke(_page, null);
        foreach (var width in new[] { 700.0, 1044.0 })
        {
            Layout(width, 600);
            var cards = CardBorders();
            CheckClose(cards[0].ActualHeight, cards[1].ActualHeight, "官方徽标不改变标准卡高");
            var badges = Descendants(cards[0]).OfType<TextBlock>().Where(text => text.Text == "官方").ToArray();
            Check(badges.Length == 1, "官方卡片显示一个徽标");
            Check(!Descendants(cards[1]).OfType<TextBlock>().Any(text => text.Text == "官方"), "普通卡片不显示徽标");
            var titleRow = ((Grid)cards[0].Child).Children.OfType<Grid>().Single(grid => Grid.GetRow(grid) == 0);
            Check(titleRow.ColumnDefinitions.Count == 2 && titleRow.ColumnDefinitions[1].Width.IsAuto, "徽标预留宽度，标题空间不足时省略");
            Check(titleRow.ActualWidth <= cards[0].ActualWidth, "官方标题不越出卡片");
            var image = new System.Windows.Media.Imaging.RenderTargetBitmap((int)width, 600, 96, 96, System.Windows.Media.PixelFormats.Pbgra32);
            image.Render(_pageElement);
            var encoder = new System.Windows.Media.Imaging.PngBitmapEncoder();
            encoder.Frames.Add(System.Windows.Media.Imaging.BitmapFrame.Create(image));
            using var output = File.Create(Path.Combine(AppContext.BaseDirectory, $"official-market-{width}.png"));
            encoder.Save(output);
        }
        SetCatalog(1);
    }

    private static void CardShowsRequestedSummaryActions()
    {
        SetCatalog(1);
        Layout(1044, 800);
        var labels = Descendants(CardBorders().Single()).OfType<Button>()
            .Select(button => button.Content?.ToString() ?? "").ToList();
        Check(labels.Count == 3, "卡片底行有评论、收藏和安装按钮", string.Join("|", labels));
        Check(labels.Any(label => label.StartsWith("评论", StringComparison.Ordinal)), "卡片保留评论按钮",
            string.Join("|", labels));
        Check(labels.Any(label => label.Contains("收藏", StringComparison.Ordinal)), "卡片恢复收藏按钮",
            string.Join("|", labels));
        Check(labels.Contains("安装"), "卡片保留安装按钮", string.Join("|", labels));
    }

    private static void PluginsDisabledBlocksInstall()
    {
        BuildPage();
        SetCatalog(1);
        Layout(1044, 800);
        var local = (Button)_pageElement.FindName("LocalInstallButton");
        Check(local != null && local.IsEnabled == false, "总开关未知时禁用本地安装");
        var install = Descendants(CardBorders().Single()).OfType<Button>()
            .SingleOrDefault(button => Equals(button.Content, "安装"));
        Check(install != null && install.IsEnabled == false, "总开关未知时禁用卡片安装");
        Check(install?.ToolTip?.ToString().Contains("总开关", StringComparison.Ordinal) == true,
            "禁用安装按钮说明原因", install?.ToolTip);
    }

    private static void CatalogCacheRoundTrip()
    {
        BuildPage();
        SetCatalog(2);
        var catalog = _pageType.GetField("_catalog", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(_page);
        PrivateMethod("SaveCatalogCache", 1).Invoke(_page, new[] { catalog });
        _pageType.GetField("_catalog", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(_page, null);
        var loaded = (Array)PrivateMethod("LoadCatalogCache", 0).Invoke(_page, null);
        Check(loaded.Length == 2, "插件目录缓存可快速回读", loaded.Length);
        Check(loaded.GetValue(0) is not null, "缓存条目保持有效清单");
        var stamp = (DateTime)_pageType.GetField("_catalogCacheStampUtc", BindingFlags.Instance | BindingFlags.NonPublic)
            .GetValue(_page);
        Check(stamp > DateTime.MinValue, "缓存回读记录更新时间");
    }

    private static void LevelCategoriesPinOfficialsOnlyInAll()
    {
        BuildPage();
        SetCatalog(4);
        var catalog = (Array)_pageType.GetField("_catalog", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(_page);
        void SetValue(int index, string name, int api, string kind, int level, bool official)
        {
            var info = catalog.GetValue(index);
            var type = info.GetType();
            type.GetProperty("Name", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)!.SetValue(info, name);
            type.GetProperty("Api", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)!.SetValue(info, api);
            type.GetProperty("Kind", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)!.SetValue(info, kind);
            type.GetProperty("Level", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)!.SetValue(info, level);
            type.GetProperty("IsOfficial", BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(info, official);
        }
        SetValue(0, "普通一级", 5, "plugin", 1, false);
        SetValue(1, "普通二级", 5, "plugin", 2, false);
        SetValue(2, "官方插件", 5, "plugin", 2, true);
        SetValue(3, "人设插件", 1, "persona", 0, false);
        PrivateMethod("Render", 0).Invoke(_page, null);
        Layout(1044, 800);

        var categories = (WrapPanel)_pageElement.FindName("Categories");
        var labels = Descendants(categories).OfType<Button>().Select(button => button.Content?.ToString()).ToArray();
        Check(labels.SequenceEqual(new[] { "全部", "LV.0", "LV.1", "LV.2", "LV.3", "LV.4" }),
            "分类按钮按 LV.0-LV.4 排列", string.Join("|", labels));

        string[] Titles() => CardBorders().Select(card => Descendants(card).OfType<TextBlock>()
            .First(text => Grid.GetRow(text) == 0).Text).ToArray();
        Check(Titles().SequenceEqual(new[] { "官方插件", "普通一级", "普通二级", "人设插件" }),
            "全部视图把官方插件置顶", string.Join("|", Titles()));

        _pageType.GetField("_category", BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(_page, "level:2");
        PrivateMethod("Render", 0).Invoke(_page, null);
        Layout(1044, 800);
        Check(Titles().SequenceEqual(new[] { "普通二级", "官方插件" }),
            "等级分类不做官方置顶，保持目录顺序", string.Join("|", Titles()));

        _pageType.GetField("_category", BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(_page, "level:0");
        PrivateMethod("Render", 0).Invoke(_page, null);
        Layout(1044, 800);
        Check(Titles().SequenceEqual(new[] { "人设插件" }),
            "人设归入 LV.0", string.Join("|", Titles()));
        _pageType.GetField("_category", BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(_page, "");
    }

    private static void InstalledViewKeepsCatalogComments()
    {
        BuildPage();
        var id = "comment-demo";
        var zip = Path.Combine(_baseDir, id + ".zip");
        using (var output = File.Create(zip))
        using (var archive = new ZipArchive(output, ZipArchiveMode.Create))
        {
            var manifest = Encoding.UTF8.GetBytes("""
                {"format":"whale-plugin/1","level":4,"id":"comment-demo","name":"评论演示","author":"测试",
                 "version":"1.0.0","minAppVersion":"4.3.0","description":"测试","runtime":"node-full","entry":"plugin.js",
                 "provides":{"tool.run@1":{"mode":"tool","scope":"manual"}},"calls":[]}
                """);
            using (var entry = archive.CreateEntry("plugin.json").Open()) entry.Write(manifest);
            using (var entry = archive.CreateEntry("plugin.js").Open())
                entry.Write(Encoding.UTF8.GetBytes("exports.providers = {'tool.run@1': input => input};"));
        }
        var market = _market.GetType();
        Check((bool)market.GetMethod("InstallLocal", BindingFlags.Instance | BindingFlags.NonPublic)!
            .Invoke(_market, new object[] { zip, null }), "评论夹具安装");
        var installed = ((Array)market.GetMethod("Installed", BindingFlags.Instance | BindingFlags.NonPublic)!
            .Invoke(_market, null)!).GetValue(0)!;
        installed.GetType().GetProperty("DiscussionIssue", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)!
            .SetValue(installed, 77);
        var catalog = Array.CreateInstance(installed.GetType(), 1);
        catalog.SetValue(installed, 0);
        _pageType.GetField("_catalog", BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(_page, catalog);
        _pageType.GetField("_showInstalled", BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(_page, true);
        _pageType.GetField("_category", BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(_page, "");
        PrivateMethod("Render", 0).Invoke(_page, null);
        Layout(1044, 500);

        var labels = Descendants(CardBorders().Single()).OfType<Button>()
            .Select(button => button.Content?.ToString() ?? "").ToList();
        Check(labels.Any(label => label.StartsWith("评论", StringComparison.Ordinal)),
            "已安装卡片合并市场评论元数据", string.Join("|", labels));
        _pageType.GetField("_showInstalled", BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(_page, false);
    }

    private static void SearchTextIsLeftAligned()
    {
        BuildPage();
        Layout(1044, 500);
        var search = (TextBox)_pageElement.FindName("Search");
        search.Text = "1235";
        search.UpdateLayout();
        var first = search.GetRectFromCharacterIndex(0);
        Check(search.TextAlignment == TextAlignment.Left, "搜索框声明左对齐");
        Check(first.Left < search.ActualWidth / 3, "搜索字符实际位于输入框左侧",
            $"{first.Left:0.0}/{search.ActualWidth:0.0}");
        search.Clear();
    }

    private static void ResponsiveColumns()
    {
        SetCatalog(12);
        Layout(1044, 2000); // Cards 可用宽 984
        CheckClose(_cards.ActualWidth, 984, "1044px 页面时卡片区可用宽");
        ExpectColumns(3, 984, "默认三列");
        Layout(1043, 2000); // 983 -> 两列
        CheckClose(_cards.ActualWidth, 983, "1043px 页面时卡片区可用宽");
        ExpectColumns(2, 983, "降到阈值下变两列");
        Layout(1100, 2000);
        ExpectColumns(3, 1040, "放大回到三列");
        Layout(1660, 2000); // 1600 -> 4 列
        ExpectColumns(4, 1600, "宽窗口四列");
    }

    private static void ResponsiveColumnsByLayoutEvents()
    {
        // 不手动调 ApplyCardGrid：只改窗口尺寸并跑 WPF 布局，验证视口事件真的接线了。
        SetCatalog(12);
        Layout(1044, 2000);
        foreach (var pageWidth in new[] { 1100.0, 1043.0, 700.0, 1660.0, 1044.0 })
        {
            Resize(pageWidth, 2000);
            CheckClose(_cards.ActualWidth, _marketScroll.ViewportWidth,
                $"{pageWidth}px 事件驱动卡片区=视口宽");
            var columns = Math.Max(1, (int)Math.Floor((_cards.ActualWidth + 12) / 332));
            ExpectColumns(columns, _cards.ActualWidth, $"{pageWidth}px 事件驱动列数");
        }
    }

    private static void Resize(double width, double height)
    {
        _pageElement.Width = width;
        _pageElement.Height = height;
        _pageElement.Measure(new Size(width, height));
        _pageElement.Arrange(new Rect(0, 0, width, height));
        _pageElement.UpdateLayout();
    }

    private static void ResizeRoundTrip()
    {
        SetCatalog(12);
        var widths = new[] { 1044.0, 1043.0, 1044.0, 1100.0, 700.0, 1660.0, 1044.0 };
        foreach (var pageWidth in widths)
        {
            Layout(pageWidth, 2000);
            // 滚动条出现时视口会比 page-60 再窄；卡片区必须正好等于真实视口，不能再多减一次。
            CheckClose(_cards.ActualWidth, _marketScroll.ViewportWidth, $"{pageWidth}px 页面卡片区=视口宽");
            var expectedColumns = Math.Max(1, (int)Math.Floor((_cards.ActualWidth + 12) / 332));
            ExpectColumns(expectedColumns, _cards.ActualWidth, $"{pageWidth}px 页面列数");
        }
    }

    private static void ScrollbarWidthIsNotDoubleSubtracted()
    {
        SetCatalog(12);
        Layout(1044, 420); // 内容超出，垂直滚动条出现
        var pageWidth = 1044.0;
        Check(_marketScroll.ScrollableHeight > 0, "内容可滚动", _marketScroll.ScrollableHeight);
        // Cards 宽度由 ScrollViewer 视口给出；不能再手动减一次滚动条宽度。
        Check(_cards.ActualWidth < pageWidth - 60, "滚动条占用了可用宽", _cards.ActualWidth);
        CheckClose(SumColumnWidths(), _cards.ActualWidth, "滚动条出现后列宽合计仍等于实际可用宽");

        var cards = CardBorders();
        var last = cards[^1];
        var right = last.TranslatePoint(new Point(last.ActualWidth, 0), _cards).X;
        Check(right <= _cards.ActualWidth + 0.01, "滚动条出现后最后一张卡不越界", right);
        // 一张卡占满最后一个槽位，不能留下“又减了一次滚动条”的空槽。
        CheckClose(right, _cards.ActualWidth, "最后一张卡填满最后列");
    }

    private static void FewItemsKeepTheirSlot()
    {
        SetCatalog(1);
        Layout(1660, 800); // Cards 1600 -> 4 列；1 条只占第一槽
        var card = CardBorders().Single();
        CheckClose(_cards.ActualWidth, 1600, "少量条目时可用宽");
        ExpectColumns(4, 1600, "少量条目仍按列数排版");
        CheckClose(card.ActualWidth, (1600 - 3 * 12) / 4.0, "少量条目不拉伸卡宽");
        Check(card.ActualWidth < 800, "少量条目不会占半行", card.ActualWidth);
    }

    private static void ZeroItemsShowEmptyState()
    {
        SetCatalog(0);
        Layout(1660, 800);
        Check(_cards.Children.Count == 1 && _cards.Children[0] is TextBlock, "零条目只显示空状态", _cards.Children.Count);
        var message = _cards.Children[0] as TextBlock;
        Check(message != null && Grid.GetColumnSpan(message) == 4, "空状态跨全部列", message == null ? -1 : Grid.GetColumnSpan(message));
    }

    private static void EmojiDescription()
    {
        const string family = "👨‍👩‍👧‍👦";
        var full = string.Concat(Enumerable.Repeat(family, 31)) + "tail";
        SetCatalog(1, full);
        Layout(1044, 1200);
        var card = CardBorders().Single();
        var body = (Grid)card.Child;
        var description = body.Children.OfType<TextBlock>().Single(t => Grid.GetRow(t) == 2);
        Check(TextElements(description.Text) == 30, "emoji 简介截到 30 个文本元素", description.Text);
        Check(description.Text.EndsWith('…'), "emoji 简介带省略号");
        Check(CountOccurrences(description.Text, family) == 29, "emoji 家庭不被劈开",
            CountOccurrences(description.Text, family));
        Check(Equals(description.ToolTip, full), "Tooltip 保留完整简介", description.ToolTip);
    }

    private static void DetailSummaryMatchesPluginPage()
    {
        BuildPage();
        SetCatalog(1);
        Layout(1044, 900);
        var title = Descendants(CardBorders().Single()).OfType<TextBlock>().First(t => Grid.GetRow(t) == 0);
        RaiseLeftUp(title);
        Pump();

        var texts = Descendants(_detailPanel).OfType<TextBlock>()
            .Select(text => text.Text ?? "").ToList();
        Check(texts.Contains("版本：v1.0.0（当前版本：未安装）"), "详情显示目录版本与当前版本",
            string.Join("|", texts.Where(text => text.StartsWith("版本：", StringComparison.Ordinal))));
        Check(texts.Contains("作者：演示作者"), "详情显示作者",
            string.Join("|", texts.Where(text => text.StartsWith("作者：", StringComparison.Ordinal))));
        Check(texts.Contains("上次更新：暂未提供"), "详情显示上次更新",
            string.Join("|", texts.Where(text => text.StartsWith("上次更新：", StringComparison.Ordinal))));
        Check(texts.Contains("README"), "详情显示 README 区", string.Join("|", texts));
        var actions = Descendants(_detailPanel).OfType<Button>()
            .Select(button => button.Content?.ToString() ?? "").ToList();
        Check(actions.Contains("安装") && actions.Contains("设置") && actions.Contains("启用") && actions.Contains("卸载"),
            "详情固定展示安装、设置、启用和卸载按钮", string.Join("|", actions));
        Check(!actions.Any(label => label.Contains("捐赠", StringComparison.Ordinal)),
            "未声明爱发电时不显示捐赠按钮", string.Join("|", actions));
    }

    private static void CardClickExcludesButtons()
    {
        BuildPage();
        SetCatalog(12);
        Layout(1044, 420);
        var card = CardBorders()[0];
        Check(_detailPanel.Visibility == Visibility.Collapsed, "初始不显示详情");

        var button = Descendants(card).OfType<Button>().FirstOrDefault();
        Check(button != null, "卡片里存在按钮");
        SetBooleanField("_busy", true); // 防止按钮动作真的发网络请求
        RaiseLeftUp(button);
        Check(_detailPanel.Visibility == Visibility.Collapsed, "点卡片里的按钮不进入详情");
        SetBooleanField("_busy", false);

        var title = Descendants(card).OfType<TextBlock>().First(t => Grid.GetRow(t) == 0);
        RaiseLeftUp(title);
        Check(_detailPanel.Visibility == Visibility.Visible, "点卡片正文进入详情");
    }

    private static void BackRestoresScroll()
    {
        // 滚动用例独立创建页面，避免前一用例留下的折叠/布局缓存影响滚动前置条件。
        BuildPage();
        SetCatalog(12);
        Layout(1044, 420);
        _marketScroll.ScrollToVerticalOffset(300);
        _pageElement.UpdateLayout();
        Check(_marketScroll.VerticalOffset > 100, "列表已滚动", _marketScroll.VerticalOffset);
        var offset = _marketScroll.VerticalOffset;

        var card = CardBorders()[0];
        var title = Descendants(card).OfType<TextBlock>().First(t => Grid.GetRow(t) == 0);
        RaiseLeftUp(title);
        Check(_detailPanel.Visibility == Visibility.Visible, "进入详情");

        PrivateMethod("OnBack").Invoke(_page, new object[] { _page, new RoutedEventArgs() });
        Pump();
        Check(_detailPanel.Visibility == Visibility.Collapsed, "返回列表");
        Check(Math.Abs(_marketScroll.VerticalOffset - offset) < 1.0, "返回后恢复滚动位置",
            $"{offset} -> {_marketScroll.VerticalOffset}");
    }

    private static void DetailPermissionChoicesDriveEnableAndSettings()
    {
        BuildPage();
        SetBooleanField("_pluginsEnabled", true);
        SetBooleanField("_featureStateKnown", true);
        var id = "permission-demo";
        var zip = Path.Combine(_baseDir, id + ".zip");
        using (var output = File.Create(zip))
        using (var archive = new ZipArchive(output, ZipArchiveMode.Create))
        {
            var manifest = Encoding.UTF8.GetBytes("""
                {"format":"whale-plugin/1","level":2,"id":"permission-demo","name":"权限演示","author":"测试",
                 "version":"1.0.0","minAppVersion":"4.1.5","description":"测试","appEpoch":1,
                 "runtime":"wasm-restricted","entry":"plugin.wasm",
                 "provides":{"tool.run@1":{"mode":"tool","scope":"manual"}},"calls":[]}
                """);
            using (var entry = archive.CreateEntry("plugin.json").Open()) entry.Write(manifest);
            using (var entry = archive.CreateEntry("plugin.wasm").Open())
                entry.Write([0, 97, 115, 109, 1, 0, 0, 0]);
        }

        var marketType = _market.GetType();
        var installedMethod = marketType.GetMethod("InstallLocal", BindingFlags.Instance | BindingFlags.NonPublic);
        Check((bool)installedMethod.Invoke(_market, new object[] { zip, null }), "权限夹具安装");
        var installed = ((Array)marketType.GetMethod("Installed", BindingFlags.Instance | BindingFlags.NonPublic)
            .Invoke(_market, null)).GetValue(0);
        var infoType = installed.GetType();
        var catalog = Array.CreateInstance(infoType, 1);
        catalog.SetValue(installed, 0);
        _pageType.GetField("_catalog", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(_page, catalog);
        PrivateMethod("Render", 0).Invoke(_page, null);

        PrivateMethod("ShowPluginDetail", 1).Invoke(_page, new[] { installed });
        Pump();
        Check(!Descendants(_detailPanel).OfType<CheckBox>().Any(), "详情页不再内嵌权限设置");
        var detailButtons = Descendants(_detailPanel).OfType<Button>()
            .Select(button => button.Content?.ToString() ?? "").ToList();
        Check(detailButtons.Contains("设置"), "详情页出现设置按钮", string.Join("|", detailButtons));
        var enable = Descendants(_detailPanel).OfType<Button>()
            .SingleOrDefault(button => Equals(button.Content, "启用"));
        Check(enable != null, "详情存在启用按钮");
        if (enable == null) return;

        var enabledBeforeSettings = (bool)marketType.GetMethod("Enabled", BindingFlags.Instance | BindingFlags.NonPublic)
            .Invoke(_market, new object[] { id });
        var grantBeforeSettings = marketType.GetMethod("ApprovedGrant", BindingFlags.Instance | BindingFlags.NonPublic)
            .Invoke(_market, new object[] { id });
        Check(!enabledBeforeSettings && grantBeforeSettings == null, "设置前插件未启用且无授权",
            $"enabled={enabledBeforeSettings} grant={grantBeforeSettings != null}");

        enable.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Pump();
        var permissionBoxes = Descendants(_detailPanel).OfType<CheckBox>().ToList();
        Check(permissionBoxes.Count > 0, "设置页显示权限复选框",
            string.Join("|", permissionBoxes.Select(box => box.Tag)));
        var provider = Descendants(_detailPanel).OfType<CheckBox>()
            .SingleOrDefault(box => Equals(box.Tag, "provider:tool.run@1"));
        Check(provider != null, "设置页存在 provider 复选框",
            string.Join("|", permissionBoxes.Select(box => box.Tag)));
        Check(provider?.IsChecked == true && provider?.IsEnabled == true,
            "设置页 provider 复选框默认勾选且可编辑",
            provider == null ? "missing" : $"checked={provider.IsChecked} enabled={provider.IsEnabled}");
        if (provider == null) return;
        provider.IsChecked = false;
        var savePermissions = Descendants(_detailPanel).OfType<Button>()
            .SingleOrDefault(button => Equals(button.Content, "保存权限并启用"));
        Check(savePermissions != null, "设置页有保存权限并启用按钮");
        if (savePermissions == null) return;
        savePermissions.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        var grantPath = Path.Combine(_baseDir, "data", "plugins", id, "grant.json");
        PumpUntil(() => File.Exists(grantPath));
        Check(File.Exists(grantPath), "设置页保存权限后写入授权");
        if (!File.Exists(grantPath)) return;
        using (var grant = JsonDocument.Parse(File.ReadAllBytes(grantPath)))
        {
            Check(grant.RootElement.GetProperty("approvedProviders").GetArrayLength() == 0,
                "用户取消勾选的 provider 不写入授权");
        }

        PrivateMethod("ShowMessageSettings", 1).Invoke(_page, new[] { installed });
        Pump();
        var approved = Descendants(_detailPanel).OfType<CheckBox>()
            .SingleOrDefault(box => Equals(box.Tag, "provider:tool.run@1"));
        Check(approved != null && approved.IsChecked == false,
            "设置页用未勾选复选框显示当前未批准 provider");

        var providerType = _pageType.Assembly.GetType("WhaleLauncher.PluginProvider", throwOnError: true);
        var providesType = typeof(Dictionary<,>).MakeGenericType(typeof(string), providerType);
        var provides = Activator.CreateInstance(providesType);
        var providerCtor = providerType.GetConstructors(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
            .OrderByDescending(c => c.GetParameters().Length).First();
        providesType.GetProperty("Item").SetValue(provides,
            providerCtor.Invoke(new object[] { "tool", "manual", null }), new object[] { "tool.run@1" });
        providesType.GetProperty("Item").SetValue(provides,
            providerCtor.Invoke(new object[] { "enhance", "all", null }), new object[] { "chat.reply@1" });
        var ctor = infoType.GetConstructors(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
            .OrderByDescending(c => c.GetParameters().Length).First();
        var richValues = new Dictionary<string, object>(StringComparer.Ordinal)
        {
            ["Id"] = "permission-rich", ["Name"] = "权限完整演示", ["Author"] = "测试",
            ["Version"] = "1.0.0", ["MinAppVersion"] = "4.1.5", ["Description"] = "测试",
            ["Api"] = 5, ["Kind"] = "plugin", ["Provides"] = provides,
            ["Calls"] = new[] { "status.read@1", "message.submit@1" },
            ["Level"] = 4, ["DataAccess"] = new[] { "chat.history" },
        };
        var rich = ctor.Invoke(ctor.GetParameters().Select(parameter =>
            richValues.TryGetValue(parameter.Name ?? string.Empty, out var bound)
                ? bound
                : parameter.HasDefaultValue ? parameter.DefaultValue
                : parameter.ParameterType.IsValueType ? Activator.CreateInstance(parameter.ParameterType)
                : null).ToArray());
        var chooser = PrivateMethod("CreatePermissionChooser", 4).Invoke(_page,
            new object[] { rich, null, true, "测试权限" });
        var root = (StackPanel)chooser.GetType().GetProperty("Root",
            BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public).GetValue(chooser);
        var call = Descendants(root).OfType<CheckBox>()
            .SingleOrDefault(box => Equals(box.Tag, "call:status.read@1"));
        var disabledCall = Descendants(root).OfType<CheckBox>()
            .SingleOrDefault(box => Equals(box.Tag, "call:message.submit@1"));
        var data = Descendants(root).OfType<CheckBox>()
            .SingleOrDefault(box => Equals(box.Tag, "data:chat.history"));
        var tags = string.Join(",", Descendants(root).OfType<CheckBox>().Select(box => box.Tag));
        Check(call != null && call.IsChecked == true && call.IsEnabled, "初次启用宿主 call 默认勾选",
            (call == null ? "null" : $"{call.IsChecked}/{call.IsEnabled}") + " " + tags);
        Check(disabledCall != null && disabledCall.IsEnabled == false && disabledCall.IsChecked == false,
            "宿主禁用 call 显示为不可授权", tags);
        Check(data != null && data.IsChecked == true && data.IsEnabled, "初次启用 dataAccess 默认勾选",
            (data == null ? "null" : $"{data.IsChecked}/{data.IsEnabled}") + " " + tags);
        var richProvider = Descendants(root).OfType<CheckBox>()
            .SingleOrDefault(box => Equals(box.Tag, "provider:chat.reply@1"));
        Check(richProvider != null && richProvider.IsChecked == true
            && richProvider.Content?.ToString()?.Contains("改写回复草稿", StringComparison.Ordinal) == true,
            "provider 默认保留并显示中文用途", richProvider?.Content);
        Check(Descendants(root).OfType<TextBlock>().Any(text =>
                text.Text.Contains("不能撤销 Node 系统权限", StringComparison.Ordinal)),
            "4 级权限区明确 Node 系统权限不可关闭");
        var selected = chooser.GetType().GetMethod("Selected",
            BindingFlags.Instance | BindingFlags.NonPublic).Invoke(chooser, null);
        var selectedType = selected.GetType();
        Check(((string[])selectedType.GetProperty("Calls").GetValue(selected)).Contains("status.read@1"),
            "call 勾选进入启用选择");
        Check(((string[])selectedType.GetProperty("DataAccess").GetValue(selected)).Contains("chat.history"),
            "dataAccess 勾选进入启用选择");
    }

    /// <summary>
    /// 插件设置里的滑块：只由 settingsSchema 已登记的 minimum + maximum 触发。
    /// 有上下界的数字字段长出「轨道 + 当前值 + 仍可手输的数字框」，其余字段（字符串、只有下界的数字）保持原样；
    /// 拖动写回数字框，保存仍走原有 SetMessageSettings 路径。
    /// </summary>
    private static void SettingsNumericFieldsGetSliders()
    {
        BuildPage();
        var id = "slider-demo";
        var zip = Path.Combine(_baseDir, id + ".zip");
        using (var output = File.Create(zip))
        using (var archive = new ZipArchive(output, ZipArchiveMode.Create))
        {
            var manifest = Encoding.UTF8.GetBytes("""
                {"format":"whale-plugin/1","level":4,"id":"slider-demo","name":"滑块演示","author":"测试",
                 "version":"1.0.0","minAppVersion":"4.1.5","description":"测试","runtime":"node-full","entry":"plugin.js",
                 "provides":{"tool.run@1":{"mode":"tool","scope":"manual"}},"calls":[],
                 "settingsSchema":{"type":"object","properties":{
                   "chance":{"type":"number","title":"回复概率","minimum":0,"maximum":1},
                   "cooldown":{"type":"integer","title":"冷却秒数","minimum":0,"maximum":3600},
                   "retries":{"type":"integer","title":"重试次数","minimum":0},
                   "note":{"type":"string","title":"备注"}},
                 "additionalProperties":false}}
                """);
            using (var entry = archive.CreateEntry("plugin.json").Open()) entry.Write(manifest);
            using (var entry = archive.CreateEntry("plugin.js").Open())
                entry.Write(Encoding.UTF8.GetBytes("exports.providers = {'tool.run@1': input => input};"));
        }

        var marketType = _market.GetType();
        Check((bool)marketType.GetMethod("InstallLocal", BindingFlags.Instance | BindingFlags.NonPublic)
            .Invoke(_market, new object[] { zip, null }), "滑块夹具安装");
        marketType.GetMethod("SetMessageSettings", BindingFlags.Instance | BindingFlags.NonPublic)
            .Invoke(_market, new object[] { id, """{"chance":0.42,"cooldown":300,"note":"hi"}""" });
        var installed = ((Array)marketType.GetMethod("Installed", BindingFlags.Instance | BindingFlags.NonPublic)
            .Invoke(_market, null)).GetValue(0);
        PrivateMethod("ShowMessageSettings", 1).Invoke(_page, new[] { installed });
        Pump();

        var sliders = Descendants(_detailPanel).OfType<Slider>().ToList();
        Check(sliders.Count == 2, "只有上下界齐全的数字字段得到滑块", sliders.Count);
        var chance = sliders.FirstOrDefault(slider => Math.Abs(slider.Maximum - 1) < 1e-9);
        var cooldown = sliders.FirstOrDefault(slider => Math.Abs(slider.Maximum - 3600) < 1e-9);
        Check(chance != null && Math.Abs(chance.Minimum) < 1e-9 && Math.Abs(chance.Value - 0.42) < 1e-9,
            "概率滑块的范围与初值", chance?.Value);
        Check(cooldown != null && Math.Abs(cooldown.Minimum) < 1e-9 && Math.Abs(cooldown.Value - 300) < 1e-9,
            "整数滑块的范围与初值", cooldown?.Value);
        Check(chance != null && chance.Style != null, "滑块套用共用的细滑轨样式");
        Check(chance != null && chance.SmallChange > 0 && chance.SmallChange <= 0.01, "概率滑块的方向键步长",
            chance?.SmallChange);
        if (chance == null) return;

        // 拖动只改数字框里的文本，值仍然从原来那条路径进设置。
        chance.Value = 0.75;
        var boxes = Descendants(_detailPanel).OfType<TextBox>().Select(box => box.Text).ToList();
        Check(boxes.Contains("0.75"), "拖动把取整后的值写回数字框", string.Join("|", boxes));
        Check(Descendants(_detailPanel).OfType<TextBlock>().Any(text => text.Text == "0.75"),
            "滑块右侧同步显示当前值");

        var save = Descendants(_detailPanel).OfType<Button>()
            .SingleOrDefault(button => Equals(button.Content, "保存设置"));
        Check(save != null, "设置面板保留宿主生成的保存按钮");
        save?.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Pump();
        var stored = (string)marketType.GetMethod("MessageSettings", BindingFlags.Instance | BindingFlags.NonPublic)
            .Invoke(_market, new object[] { id });
        Check(stored.Contains("0.75"), "滑块改过的值能保存", stored);
        Check(stored.Contains("\"hi\""), "未改动的字段保持原状", stored);
    }

    /// <summary>
    /// 详情页（含插件设置、权限清单、README）以前是把 ContentControl 直接塞进 DockPanel：
    /// 内容比窗口高就只剩裁掉的下半截，也没有滚动条。这条用例锁住「能上下翻页 + 换页回到顶部」。
    /// </summary>
    private static void DetailPageScrollsVertically()
    {
        BuildPage();
        SetCatalog(6);
        Layout(1044, 420);
        Check(_detailScroll.ScrollableHeight <= 0, "未进入详情时详情页没有可滚内容");

        PrivateMethod("ShowGuide", 1).Invoke(_page, new object[] { "PluginRulesGuide" });
        Pump();
        Layout(1044, 420);
        Check(_detailScroll.ScrollableHeight > 0, "详情内容超出视口时可滚动",
            $"{_detailScroll.ScrollableHeight}/{_detailScroll.ViewportHeight}");
        Check(_detailScroll.ComputedVerticalScrollBarVisibility == Visibility.Visible,
            "详情页出现纵向滚动条", _detailScroll.ComputedVerticalScrollBarVisibility);

        _detailScroll.ScrollToVerticalOffset(120);
        Pump();
        Check(_detailScroll.VerticalOffset > 0, "详情页能滚到下方", _detailScroll.VerticalOffset);

        // 详情内切到另一页（这里是同一份规范文档）应回到顶部，而不是沿用上一页的偏移。
        PrivateMethod("ShowGuide", 1).Invoke(_page, new object[] { "PluginRulesGuide" });
        Pump();
        Check(_detailScroll.VerticalOffset == 0, "换一页详情回到顶部", _detailScroll.VerticalOffset);
    }

    /// <summary>
    /// 设置面板的每种控件形态：多行文本、密钥、颜色、文件/目录、时间/时段、只读提示、单选、数组列表。
    /// 同时验证「控件写回去的还是原设置 JSON」——保存只走 SetMessageSettings。
    /// </summary>
    private static void SettingsFormatsRenderControls()
    {
        BuildPage();
        var id = "format-demo";
        var zip = Path.Combine(_baseDir, id + ".zip");
        using (var output = File.Create(zip))
        using (var archive = new ZipArchive(output, ZipArchiveMode.Create))
        {
            var manifest = Encoding.UTF8.GetBytes("""
                {"format":"whale-plugin/1","level":4,"id":"format-demo","name":"形态演示","author":"测试",
                 "version":"1.0.0","minAppVersion":"4.3.0","description":"测试","runtime":"node-full","entry":"plugin.js",
                 "provides":{"tool.run@1":{"mode":"tool","scope":"manual"}},"calls":[],
                 "settingsSchema":{"type":"object","properties":{
                   "mode":{"type":"string","title":"模式","enum":["fast","safe","auto"]},
                   "prompt":{"type":"string","title":"提示词","format":"multiline","maxLength":20},
                   "apiKey":{"type":"string","title":"密钥","format":"secret"},
                   "accent":{"type":"string","title":"颜色","format":"color"},
                   "logFile":{"type":"string","title":"日志文件","format":"file"},
                   "dataDir":{"type":"string","title":"数据目录","format":"directory"},
                   "dailyAt":{"type":"string","title":"每日时间","format":"time"},
                   "windows":{"type":"string","title":"时段","format":"ranges"},
                   "tip":{"type":"string","title":"只读提示","format":"notice","description":"这是只读提示"},
                   "advanced":{"type":"object","title":"高级","description":"分组卡片示例","properties":{
                     "retries":{"type":"integer","title":"重试次数","minimum":0,"maximum":5}}},
                   "keywords":{"type":"array","title":"关键词","items":{"type":"string"},"maxItems":3},
                   "rules":{"type":"array","title":"规则","maxItems":3,"items":{"type":"object","properties":{
                     "keyword":{"type":"string","title":"关键词"},
                     "weight":{"type":"integer","title":"权重"},
                     "flag":{"type":"boolean","title":"开关"}},
                     "required":["keyword"],"additionalProperties":false}}},
                 "additionalProperties":false}}
                """);
            using (var entry = archive.CreateEntry("plugin.json").Open()) entry.Write(manifest);
            using (var entry = archive.CreateEntry("plugin.js").Open())
                entry.Write(Encoding.UTF8.GetBytes("exports.providers = {'tool.run@1': input => input};"));
        }

        var marketType = _market.GetType();
        Check((bool)marketType.GetMethod("InstallLocal", BindingFlags.Instance | BindingFlags.NonPublic)
            .Invoke(_market, new object[] { zip, null }), "形态夹具安装");
        var installed = ((Array)marketType.GetMethod("Installed", BindingFlags.Instance | BindingFlags.NonPublic)
            .Invoke(_market, null)).GetValue(0);
        PrivateMethod("ShowMessageSettings", 1).Invoke(_page, new[] { installed });
        Pump();

        var boxes = Descendants(_detailPanel).OfType<TextBox>().ToList();
        Check(boxes.Any(box => box.AcceptsReturn), "多行文本用可换行的输入框");
        Check(Descendants(_detailPanel).OfType<PasswordBox>().Count() == 1, "密钥字段用密码框");
        Check(boxes.Any(box => Math.Abs(box.Width - 120) < 0.1), "颜色字段有自己的色值输入框");
        var timeFields = Descendants(_detailPanel).OfType<TimeField>().ToList();
        Check(timeFields.Count == 2, "时间与时段时间都有专用输入框", timeFields.Count);
        Check(timeFields.Any(field => field.Mode == TimeFieldMode.Ranges), "时段框走 Ranges 模式");
        Check(Descendants(_detailPanel).OfType<RadioButton>().Count() >= 3, "少量选项用单选按钮",
            Descendants(_detailPanel).OfType<RadioButton>().Count());
        // 只读提示：有文字、但块里不能出现任何输入控件。
        var notice = Descendants(_detailPanel).OfType<Border>()
            .FirstOrDefault(border => Descendants(border).OfType<TextBlock>()
                .Any(text => text.Text == "这是只读提示"));
        Check(notice != null, "notice 渲染成只读提示块");
        Check(notice != null && !Descendants(notice).OfType<TextBox>().Any(), "提示块里没有输入框");

        // 排版：标签与控件同排（两列 Grid），一层 object 分组渲染成卡片。
        static bool InsideTwoColumnGrid(DependencyObject node)
        {
            for (var parent = System.Windows.Media.VisualTreeHelper.GetParent(node); parent != null;
                parent = System.Windows.Media.VisualTreeHelper.GetParent(parent))
                if (parent is Grid grid && grid.ColumnDefinitions.Count == 2) return true;
            return false;
        }
        var modeLabel = Descendants(_detailPanel).OfType<TextBlock>()
            .FirstOrDefault(text => text.Text != null && text.Text.Contains("模式"));
        Check(modeLabel != null && InsideTwoColumnGrid(modeLabel), "字段标签与控件同排");
        var groupCard = Descendants(_detailPanel).OfType<Border>()
            .FirstOrDefault(border => Descendants(border).OfType<TextBlock>()
                .Any(text => text.Text == "高级"));
        Check(groupCard != null && Descendants(groupCard).OfType<TextBox>().Any(),
            "一层分组渲染成卡片并包含控件");

        // 数组：添加一项后出现一行输入，超过 maxItems 就不再加。
        var add = Descendants(_detailPanel).OfType<Button>().FirstOrDefault(button => Equals(button.Content, "添加一项"));
        Check(add != null, "数组字段有「添加一项」");
        List<Button> RemoveButtons() => Descendants(_detailPanel).OfType<Button>()
            .Where(button => Equals(button.Content, "删除")).ToList();
        add?.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Pump();
        Check(RemoveButtons().Count == 1, "添加后出现一行数组项", RemoveButtons().Count);
        add?.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        add?.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        add?.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Pump();
        Check(RemoveButtons().Count == 3, "超过 maxItems 不再加行", RemoveButtons().Count);
        // 只留一行并填值：空项在保存时会被当成「不能为空」，顺手验证数组取值校验。
        while (RemoveButtons().Count > 1)
        {
            var buttons = RemoveButtons();
            buttons[buttons.Count - 1].RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Pump();
        }
        var rowBox = Descendants(_detailPanel).OfType<TextBox>()
            .LastOrDefault(box => Math.Abs(box.Width - 320) < 0.1 && box.Text.Length == 0);
        Check(rowBox != null, "数组行有输入框");
        if (rowBox != null)
        {
            rowBox.Text = "关键词一";
            Pump();
        }

        // 表格：表头按 items.properties 的 title 出列，添加一行后每列各一个控件。
        var headerTexts = Descendants(_detailPanel).OfType<TextBlock>().Select(text => text.Text).ToList();
        Check(headerTexts.Contains("关键词 *") && headerTexts.Contains("权重") && headerTexts.Contains("开关"),
            "表格表头有列名与必填标记",
            string.Join("|", headerTexts.Where(text => text.Contains("关键词") || text.Contains("权重") || text.Contains("开关"))));
        var addRow = Descendants(_detailPanel).OfType<Button>().FirstOrDefault(button => Equals(button.Content, "添加一行"));
        Check(addRow != null, "表格有「添加一行」");
        addRow?.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Pump();
        Check(Descendants(_detailPanel).OfType<Button>().Count(button => Equals(button.Content, "删除")) >= 2,
            "表格行有删除按钮");
        var keywordCell = Descendants(_detailPanel).OfType<TextBox>()
            .LastOrDefault(box => Math.Abs(box.Width - 160) < 0.1 && box.Text.Length == 0);
        var weightCell = Descendants(_detailPanel).OfType<TextBox>()
            .LastOrDefault(box => Math.Abs(box.Width - 96) < 0.1);
        Check(keywordCell != null && weightCell != null, "表格行有文本列与数字列");
        if (keywordCell != null) keywordCell.Text = "k1";
        if (weightCell != null) weightCell.Text = "5";
        Pump();

        // 多行文本的 maxLength 是硬上限。
        var multiline = boxes.FirstOrDefault(box => box.AcceptsReturn);
        if (multiline != null)
        {
            multiline.Text = new string('长', 30);
            Pump();
            Check(multiline.Text.Length == 20, "多行文本按 maxLength 截断", multiline.Text.Length);
        }

        // 各控件写回的值最终都进设置 JSON。
        var password = Descendants(_detailPanel).OfType<PasswordBox>().FirstOrDefault();
        if (password != null) password.Password = "sk-test";
        var colorBox = Descendants(_detailPanel).OfType<TextBox>()
            .FirstOrDefault(box => Math.Abs(box.Width - 120) < 0.1);
        if (colorBox != null) colorBox.Text = "#a1b2c3";
        var clock = timeFields.FirstOrDefault(field => field.Mode == TimeFieldMode.Clock);
        if (clock != null) clock.Text = "7:30";
        Pump();

        var save = Descendants(_detailPanel).OfType<Button>()
            .SingleOrDefault(button => Equals(button.Content, "保存设置"));
        save?.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Pump();
        var stored = (string)marketType.GetMethod("MessageSettings", BindingFlags.Instance | BindingFlags.NonPublic)
            .Invoke(_market, new object[] { id });
        using (var storedJson = JsonDocument.Parse(stored))
        {
            var root = storedJson.RootElement;
            string Text(string name) => root.TryGetProperty(name, out var item) && item.ValueKind == JsonValueKind.String
                ? item.GetString() : null;
            Check(Text("apiKey") == "sk-test", "密钥写回设置", stored);
            Check(Text("accent") == "#A1B2C3", "颜色归一化后写回设置", Text("accent"));
            Check(Text("dailyAt") == "07:30", "时间归一化后写回设置", Text("dailyAt"));
            Check(root.TryGetProperty("keywords", out var keywords) && keywords.ValueKind == JsonValueKind.Array
                && keywords.GetArrayLength() == 1 && keywords[0].GetString() == "关键词一", "数组项写回设置", stored);
            Check(root.TryGetProperty("rules", out var rules) && rules.ValueKind == JsonValueKind.Array
                && rules.GetArrayLength() == 1 && rules[0].GetProperty("keyword").GetString() == "k1"
                && rules[0].GetProperty("weight").GetInt32() == 5, "表格行写回设置", stored);
            Check(Text("prompt") == new string('长', 20), "多行文本按 maxLength 写回设置", Text("prompt"));
        }
    }

    // ---------- 构造与反射 ----------
    private static MethodInfo PrivateMethod(string name, int parameterCount = -1) =>
        _pageType.GetMethods(BindingFlags.Instance | BindingFlags.NonPublic)
            .Single(m => m.Name == name && (parameterCount < 0 || m.GetParameters().Length == parameterCount));

    private static void SetCatalog(int count, params string[] descriptions)
    {
        var asm = _pageType.Assembly;
        var infoType = asm.GetType("WhaleLauncher.PluginInfo", throwOnError: true);
        var ctor = infoType.GetConstructors(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
            .OrderByDescending(c => c.GetParameters().Length).First();
        var providerType = asm.GetType("WhaleLauncher.PluginProvider", throwOnError: true);
        var dictType = typeof(Dictionary<,>).MakeGenericType(typeof(string), providerType);
        var array = Array.CreateInstance(infoType, count);
        for (var i = 0; i < count; i++)
        {
            var description = descriptions.Length > i ? descriptions[i]
                : "第 " + i + " 个演示插件简介，用来验证卡片四行布局不会因为长文本撑高。";
            var provides = Activator.CreateInstance(dictType);
            var provider = Activator.CreateInstance(providerType,
                BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic, null,
                new object[] { "tool", "manual", null }, null);
            dictType.GetProperty("Item").SetValue(provides, provider, new object[] { "tool.run@1" });
            // 按参数名绑定而不是按位置：PluginInfo 是位置记录，宿主每加一个字段都会让位置对齐失效，
            // 这里再按位置传就会变成「参数个数不符」的伪装失败，看不出是夹具停在旧签名上。
            var values = new Dictionary<string, object>(StringComparer.Ordinal)
            {
                ["Id"] = "demo-" + i,
                ["Name"] = "演示插件 " + i,
                ["Author"] = "演示作者",
                ["Version"] = "1.0.0",
                ["MinAppVersion"] = "4.1.2",
                ["Description"] = description,
                ["Api"] = 5,
                ["Kind"] = "plugin",
                ["Download"] = "https://raw.githubusercontent.com/Banan1cee/whale-girl-plugins/main/packages/demo-" + i + ".zip",
                ["Sha256"] = new string('a', 64),
                ["DiscussionIssue"] = 7,
                ["ExecutionTimeoutMs"] = 30000,
                ["IntervalSeconds"] = 60,
                ["Provides"] = provides,
                ["Calls"] = Array.Empty<string>(),
                ["Level"] = 1,
            };
            var args = ctor.GetParameters().Select(parameter =>
                values.TryGetValue(parameter.Name ?? string.Empty, out var bound)
                    ? bound
                    : parameter.HasDefaultValue ? parameter.DefaultValue
                    : parameter.ParameterType.IsValueType ? Activator.CreateInstance(parameter.ParameterType)
                    : null).ToArray();
            array.SetValue(ctor.Invoke(args), i);
        }
        _pageType.GetField("_catalog", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(_page, array);
        PrivateMethod("Render", 0).Invoke(_page, null);
    }

    private static void Layout(double width, double height)
    {
        _pageElement.Width = width;
        _pageElement.Height = height;
        _pageElement.Measure(new Size(width, height));
        _pageElement.Arrange(new Rect(0, 0, width, height));
        _pageElement.UpdateLayout();
        if (_marketScroll.ViewportWidth > 0)
        {
            // 离屏布局里 ScrollViewer 的事件可能合并；显式按真实视口调一次，内部会按宽度去重。
            PrivateMethod("ApplyCardGrid").Invoke(_page, new object[] { _marketScroll.ViewportWidth });
            _pageElement.UpdateLayout();
        }
    }

    private static void ExpectColumns(int expected, double availableWidth, string what)
    {
        Check(_cards.ColumnDefinitions.Count == expected, what + " 列数",
            _cards.ColumnDefinitions.Count);
        CheckClose(SumColumnWidths(), availableWidth, what + " 列宽合计");
        var cards = CardBorders();
        if (cards.Count > 0)
        {
            var cardWidth = (availableWidth - (expected - 1) * 12) / expected;
            CheckClose(cards[0].ActualWidth, cardWidth, what + " 卡宽");
        }
    }

    private static void RaiseLeftUp(UIElement element)
    {
        if (element == null) return;
        // MouseLeftButtonUp 本身是 Direct 事件；真实的输入系统会沿 MouseUp 的冒泡路径逐层补发。
        // 离屏 harness 里用冒泡的 MouseUp 模拟，才能覆盖卡片 Border 上的处理器。
        element.RaiseEvent(new MouseButtonEventArgs(Mouse.PrimaryDevice, Environment.TickCount, MouseButton.Left)
        {
            RoutedEvent = Mouse.MouseUpEvent,
        });
    }

    private static void SetBooleanField(string name, bool value) =>
        _pageType.GetField(name, BindingFlags.Instance | BindingFlags.NonPublic).SetValue(_page, value);

    private static void Pump()
    {
        var frame = new DispatcherFrame();
        Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle,
            new Action(() => frame.Continue = false));
        Dispatcher.PushFrame(frame);
    }

    private static void PumpUntil(Func<bool> done)
    {
        for (var attempt = 0; attempt < 50 && !done(); attempt++)
        {
            Pump();
            Thread.Sleep(10);
        }
    }

    private static List<Border> CardBorders() =>
        _cards.Children.OfType<Border>().ToList();

    private static double SumColumnWidths()
    {
        var total = 0.0;
        foreach (var column in _cards.ColumnDefinitions) total += column.ActualWidth;
        return total;
    }

    private static IEnumerable<DependencyObject> Descendants(DependencyObject root)
    {
        foreach (var child in LogicalTreeHelper.GetChildren(root))
        {
            if (child is not DependencyObject element) continue;
            yield return element;
            foreach (var descendant in Descendants(element)) yield return descendant;
        }
    }

    private static int TextElements(string text)
    {
        var count = 0;
        var enumerator = StringInfo.GetTextElementEnumerator(text ?? "");
        while (enumerator.MoveNext()) count++;
        return count;
    }

    private static int CountOccurrences(string text, string value)
    {
        var count = 0;
        var index = 0;
        while ((index = text.IndexOf(value, index, StringComparison.Ordinal)) >= 0)
        {
            count++;
            index += value.Length;
        }
        return count;
    }

    private static void Check(bool ok, string what, object actual = null)
    {
        if (ok) { _pass++; return; }
        _fail++;
        Console.WriteLine($"FAIL {what} (actual: {actual})");
    }

    private static void CheckClose(double actual, double expected, string what)
    {
        if (Math.Abs(actual - expected) < 0.01) { _pass++; return; }
        _fail++;
        Console.WriteLine($"FAIL {what}: expected {expected}, actual {actual}");
    }
}
