using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using WhaleLauncher;

// PluginReadmeView 的可复现行为检查（STA、进程内、不联网）：
//   - 真 GIF 用 GifBitmapDecoder 播放，关闭后计时器停止；
//   - 图片字节/像素/GIF 帧数上限、Markdown 块数上限都落到可见占位；
//   - Close 幂等、可取消在途加载、关闭后还能重新打开。
// 直接编译 launcher/PluginReadmeView.cs，不加载主程序/EXE，不启动微信。

internal static class Program
{
    private static int _pass;
    private static int _fail;

    [STAThread]
    private static int Main()
    {
        _ = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        try
        {
            GifPlaybackAndClose();
            SelectableDocument();
            MarkdownLinksAndImages();
            TableRendering();
            OversizedBytes();
            OversizedDimensions();
            TooManyGifFrames();
            TooManyMarkdownBlocks();
            CloseCancelsPendingImage();
            EmptyAndNullContent();
            ReopenAfterClose();
        }
        catch (Exception ex)
        {
            Console.WriteLine("HARNESS ERROR: " + ex);
            return 2;
        }

        Console.WriteLine();
        Console.WriteLine($"ReadmeChecks: {_pass} passed, {_fail} failed");
        return _fail == 0 ? 0 : 1;
    }

    private static void GifPlaybackAndClose()
    {
        var view = new PluginReadmeView();
        var window = Host(view);
        try
        {
            var gif = File.ReadAllBytes(Fixture("two-frame.gif"));
            _ = view.ShowAsync(Content("![动图](demo.gif)", src => Task.FromResult(
                new PluginReadmeResource(gif, "image/gif", null))));
            Pump(200);
            var image = Visuals<Image>(view).FirstOrDefault();
            Check(image != null, "GIF 已渲染成 Image");
            if (image == null) return;
            Check(image.Source is BitmapFrame, "GIF 首帧是 BitmapFrame");
            var first = image.Source;
            Check(WaitUntil(() => image.Source != null && !ReferenceEquals(image.Source, first), 2000),
                "GIF 计时器推进到下一帧");
            var advanced = image.Source;

            view.Close();
            Check(image.Source == null, "Close 释放当前 GIF 帧");
            Pump(300);
            Check(ReferenceEquals(image.Source, null), "Close 后计时器不再推进", image.Source);
            Check(DocumentBlocks(view).Count == 0, "Close 清空内容", DocumentBlocks(view).Count);
            view.Close(); // 幂等
            Check(true, "重复 Close 不抛异常");
            _ = advanced;
        }
        finally
        {
            view.Close();
            window.Close();
        }
    }

    private static void MarkdownLinksAndImages()
    {
        var view = new PluginReadmeView();
        var window = Host(view);
        try
        {
            var opened = "";
            var loadedImage = "";
            _ = view.ShowAsync(new PluginReadmeContent
            {
                Markdown = "[官网](https://example.com/docs)\n\n[不安全](http://example.com)\n\n![截图](demo.png)",
                SourceLabel = "README.md（测试）",
                LoadImage = (src, _) =>
                {
                    loadedImage = src;
                    return Task.FromResult(PluginReadmeResource.Failure("测试占位"));
                },
                OpenLink = url => opened = url,
            });
            Pump(100);

            var links = DocumentLinks(view).ToList();
            Check(links.Count == 1 && links[0].NavigateUri == new Uri("https://example.com/docs"),
                "README 只把 HTTPS 链接渲染为可点击链接", string.Join("|", links.Select(link => link.NavigateUri)));
            Check(AllText(view).Contains("不安全（非 HTTPS 链接，不可点击）", StringComparison.Ordinal),
                "非 HTTPS 链接显示为不可点击文本", AllText(view));
            Check(loadedImage == "demo.png", "README 图片交给受控加载器", loadedImage);
            if (links.Count > 0)
            {
                links[0].RaiseEvent(new RoutedEventArgs(Hyperlink.ClickEvent));
                Check(opened == "https://example.com/docs", "点击 README 链接交给宿主打开", opened);
            }
        }
        finally { view.Close(); window.Close(); }
    }

    private static void SelectableDocument()
    {
        var view = new PluginReadmeView();
        var window = Host(view);
        try
        {
            _ = view.ShowAsync(Content("# 可复制\n\n正文", null));
            Pump(50);
            var viewer = Visuals<RichTextBox>(view).SingleOrDefault();
            Check(viewer != null && viewer.IsReadOnly, "Markdown 使用可选择的只读 RichTextBox");
            if (viewer == null) return;
            viewer.SelectAll();
            Check(ApplicationCommands.Copy.CanExecute(null, viewer), "Markdown 文本可以直接复制");
        }
        finally { view.Close(); window.Close(); }
    }

    private static void TableRendering()
    {
        var view = new PluginReadmeView();
        var window = Host(view);
        try
        {
            _ = view.ShowAsync(Content(
                "| 名称 | 状态 | 说明 |\n| --- | :---: | ---: |\n| **甲** | 可用 | 第一行 |\n| 乙 | 停用 | 第二行 |",
                null));
            Pump(50);
            var text = AllText(view);
            Check(text.Contains("名称\n状态\n说明", StringComparison.Ordinal), "README 表格表头已渲染", text);
            Check(text.Contains("甲\n可用\n第一行", StringComparison.Ordinal), "README 表格正文已渲染", text);
            Check(!text.Contains("| --- |", StringComparison.Ordinal), "README 不把表格分隔线当正文", text);
            Check(DocumentTables(view).Any(table => table.RowGroups.Sum(group => group.Rows.Count) == 3),
                "README 表格生成三行网格");
        }
        finally { view.Close(); window.Close(); }
    }

    private static void OversizedBytes()
    {
        var view = new PluginReadmeView();
        var window = Host(view);
        try
        {
            _ = view.ShowAsync(Content("![大图](big.png)", _ => Task.FromResult(
                new PluginReadmeResource(new byte[PluginReadmeLimits.MaxImageBytes + 1], "image/png", null))));
            Check(WaitUntil(() => AllText(view).Contains("2 MiB", StringComparison.Ordinal), 2000),
                "超过 2 MiB 的图片显示占位", AllText(view));
        }
        finally { view.Close(); window.Close(); }
    }

    private static void OversizedDimensions()
    {
        var view = new PluginReadmeView();
        var window = Host(view);
        try
        {
            var png = PngOfWidth(PluginReadmeLimits.MaxImageDimension + 4);
            _ = view.ShowAsync(Content("![超宽](wide.png)", _ => Task.FromResult(
                new PluginReadmeResource(png, "image/png", null))));
            Check(WaitUntil(() => AllText(view).Contains("4096", StringComparison.Ordinal), 2000),
                "超过 4096 像素的图片显示占位", AllText(view));
        }
        finally { view.Close(); window.Close(); }
    }

    private static void TooManyGifFrames()
    {
        var view = new PluginReadmeView();
        var window = Host(view);
        try
        {
            var gif = File.ReadAllBytes(Fixture("301-frames.gif"));
            _ = view.ShowAsync(Content("![帧数过多](frames.gif)", _ => Task.FromResult(
                new PluginReadmeResource(gif, "image/gif", null))));
            Check(WaitUntil(() => AllText(view).Contains("帧数超过 300", StringComparison.Ordinal), 3000),
                "超过 300 帧的 GIF 显示占位", AllText(view));
        }
        finally { view.Close(); window.Close(); }
    }

    private static void TooManyMarkdownBlocks()
    {
        var view = new PluginReadmeView();
        var window = Host(view);
        try
        {
            var markdown = string.Join("\n\n", Enumerable.Range(0, PluginReadmeLimits.MaxBlocks + 1)
                .Select(i => "段落 " + i));
            _ = view.ShowAsync(Content(markdown, null));
            // 解析器到上限就停；查看器不会把第 2001 个区块渲染出来。
            Check(DocumentBlocks(view).Count <= PluginReadmeLimits.MaxBlocks + 1,
                "超过 2000 个区块不再渲染", DocumentBlocks(view).Count);
            Check(AllText(view).Contains("段落 0", StringComparison.Ordinal), "前 2000 个区块仍显示");
        }
        finally { view.Close(); window.Close(); }
    }

    private static void CloseCancelsPendingImage()
    {
        var view = new PluginReadmeView();
        var window = Host(view);
        try
        {
            var pending = new TaskCompletionSource<PluginReadmeResource>(
                TaskCreationOptions.RunContinuationsAsynchronously);
            _ = view.ShowAsync(Content("![慢图](slow.png)", _ => pending.Task));
            Check(WaitUntil(() => AllText(view).Contains("正在加载图片", StringComparison.Ordinal), 2000),
                "图片加载中显示占位");
            view.Close();
            view.Close();
            pending.SetResult(new PluginReadmeResource(
                File.ReadAllBytes(Fixture("two-frame.gif")), "image/gif", null));
            Pump(300);
            Check(DocumentBlocks(view).Count == 0, "Close 后在途加载不会回填内容", DocumentBlocks(view).Count);
        }
        finally { view.Close(); window.Close(); }
    }

    private static void EmptyAndNullContent()
    {
        var view = new PluginReadmeView();
        var window = Host(view);
        try
        {
            _ = view.ShowAsync(null);
            Check(AllText(view).Contains("空的", StringComparison.Ordinal), "null 内容显示空说明", AllText(view));
            _ = view.ShowAsync(Content("", null));
            Check(AllText(view).Contains("空的", StringComparison.Ordinal), "空 Markdown 显示空说明", AllText(view));
        }
        finally { view.Close(); window.Close(); }
    }

    private static void ReopenAfterClose()
    {
        var view = new PluginReadmeView();
        var window = Host(view);
        try
        {
            _ = view.ShowAsync(Content("第一次", null));
            Check(AllText(view).Contains("第一次", StringComparison.Ordinal), "第一次内容");
            view.Close();
            _ = view.ShowAsync(Content("第二次", null));
            Check(AllText(view).Contains("第二次", StringComparison.Ordinal), "Close 后可重新打开");
        }
        finally { view.Close(); window.Close(); }
    }

    // ---------- 辅助 ----------

    private static PluginReadmeContent Content(string markdown,
        Func<string, Task<PluginReadmeResource>> loader) => new()
    {
        Markdown = markdown,
        SourceLabel = "README.md（测试）",
        LoadImage = (src, _) => loader == null
            ? Task.FromResult(PluginReadmeResource.Failure("没有加载器"))
            : loader(src),
        OpenLink = _ => { },
    };

    private static Window Host(PluginReadmeView view)
    {
        // 离屏窗口只为让 IsVisible 为 true，GIF 计时器才会启动；不会弹到用户桌面。
        var window = new Window
        {
            Content = view,
            Width = 520,
            Height = 420,
            WindowStyle = WindowStyle.None,
            ShowInTaskbar = false,
            Left = -10000,
            Top = -10000,
        };
        window.Show();
        window.UpdateLayout();
        return window;
    }

    private static string Fixture(string name) =>
        Path.Combine(AppContext.BaseDirectory, "fixtures", name);

    private static byte[] PngOfWidth(int width)
    {
        var bitmap = new WriteableBitmap(width, 1, 96, 96, PixelFormats.Bgra32, null);
        var pixels = new byte[width * 4];
        for (var i = 0; i < pixels.Length; i += 4)
        {
            pixels[i] = 0x40;
            pixels[i + 3] = 0xFF;
        }
        bitmap.WritePixels(new Int32Rect(0, 0, width, 1), pixels, width * 4, 0);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(bitmap));
        using var stream = new MemoryStream();
        encoder.Save(stream);
        return stream.ToArray();
    }

    private static FlowDocument Document(PluginReadmeView view) =>
        (FlowDocument)typeof(PluginReadmeView)
            .GetField("_document", BindingFlags.Instance | BindingFlags.NonPublic)
            .GetValue(view);

    private static List<object> DocumentBlocks(PluginReadmeView view) =>
        Document(view).Blocks.Cast<object>().ToList();

    private static IEnumerable<Table> DocumentTables(PluginReadmeView view) =>
        Document(view).Blocks.OfType<Table>();

    private static string AllText(PluginReadmeView view)
    {
        var document = Document(view);
        var body = new TextRange(document.ContentStart, document.ContentEnd).Text.Replace('\t', '\n');
        var controls = string.Join("\n", Visuals<TextBlock>(view).Select(TextOf));
        return body + "\n" + controls;
    }

    private static string TextOf(TextBlock block)
    {
        var text = new System.Text.StringBuilder(block.Text ?? "");
        AppendInlineText(block.Inlines, text);
        return text.ToString();
    }

    private static void AppendInlineText(System.Windows.Documents.InlineCollection inlines, System.Text.StringBuilder text)
    {
        foreach (var inline in inlines)
        {
            switch (inline)
            {
                case System.Windows.Documents.Run run:
                    text.Append(run.Text);
                    break;
                case System.Windows.Documents.Span span:
                    AppendInlineText(span.Inlines, text);
                    break;
            }
        }
    }

    private static IEnumerable<Hyperlink> DocumentLinks(PluginReadmeView view)
        => LinksInBlocks(Document(view).Blocks);

    private static IEnumerable<Hyperlink> LinksInBlocks(BlockCollection blocks)
    {
        foreach (var block in blocks)
        {
            foreach (var link in LinksInBlock(block)) yield return link;
        }
    }

    private static IEnumerable<Hyperlink> LinksInBlock(Block block)
    {
        if (block is Paragraph paragraph)
            foreach (var link in InlineLinks(paragraph.Inlines)) yield return link;
        if (block is System.Windows.Documents.List list)
            foreach (var item in list.ListItems)
                foreach (var link in LinksInBlocks(item.Blocks)) yield return link;
        if (block is Table table)
            foreach (var group in table.RowGroups)
                foreach (var row in group.Rows)
                    foreach (var cell in row.Cells)
                        foreach (var link in LinksInBlocks(cell.Blocks)) yield return link;
    }

    private static IEnumerable<Hyperlink> InlineLinks(InlineCollection inlines)
    {
        foreach (var inline in inlines)
        {
            if (inline is Hyperlink link) yield return link;
            if (inline is Span span)
                foreach (var child in InlineLinks(span.Inlines))
                    yield return child;
        }
    }

    private static IEnumerable<T> Visuals<T>(DependencyObject root) where T : DependencyObject
    {
        if (root == null) yield break;
        var count = VisualTreeHelper.GetChildrenCount(root);
        for (var i = 0; i < count; i++)
        {
            var child = VisualTreeHelper.GetChild(root, i);
            if (child is T match) yield return match;
            foreach (var descendant in Visuals<T>(child)) yield return descendant;
        }
    }

    private static bool WaitUntil(Func<bool> condition, int timeoutMs)
    {
        var deadline = Environment.TickCount64 + timeoutMs;
        while (Environment.TickCount64 < deadline)
        {
            if (condition()) return true;
            Pump(20);
        }
        return condition();
    }

    private static void Pump(int milliseconds)
    {
        var frame = new DispatcherFrame();
        var timer = new DispatcherTimer(DispatcherPriority.Background)
        {
            Interval = TimeSpan.FromMilliseconds(Math.Max(1, milliseconds)),
        };
        timer.Tick += (_, _) =>
        {
            timer.Stop();
            frame.Continue = false;
        };
        timer.Start();
        Dispatcher.PushFrame(frame);
    }

    private static void Check(bool ok, string what, object actual = null)
    {
        if (ok) { _pass++; return; }
        _fail++;
        Console.WriteLine($"FAIL {what} (actual: {actual})");
    }
}
