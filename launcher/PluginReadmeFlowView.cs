using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using DocList = System.Windows.Documents.List;

namespace WhaleLauncher
{
    /// <summary>
    /// 只读 FlowDocument 查看器：保留受限 Markdown 排版，同时使用原生文本选择、Ctrl+C 和右键复制。
    /// 图片仍由调用方提供受控加载器；查看器本身不联网。
    /// </summary>
    internal sealed class PluginReadmeView : UserControl
    {
        private static readonly Regex ImagePattern = new Regex(@"!\[([^\]]*)\]\(([^)\s]+)\)", RegexOptions.Compiled);
        private static readonly Regex LinkPattern = new Regex(@"\[([^\]]+)\]\(([^)\s]+)\)", RegexOptions.Compiled);

        private readonly RichTextBox _viewer;
        private readonly FlowDocument _document;
        private readonly List<GifPlayer> _players = new List<GifPlayer>();
        private CancellationTokenSource _generation;
        private Action<string> _openLink;
        private bool _closed;

        public PluginReadmeView()
        {
            _document = new FlowDocument
            {
                PagePadding = new Thickness(0),
                ColumnWidth = double.PositiveInfinity,
                FontFamily = SystemFonts.MessageFontFamily,
                FontSize = 13.5,
                LineHeight = 22,
                TextAlignment = TextAlignment.Left,
                Foreground = ThemeBrush("Text", Color.FromRgb(0xF4, 0xF7, 0xFA)),
            };
            _viewer = new RichTextBox(_document)
            {
                IsReadOnly = true,
                IsReadOnlyCaretVisible = true,
                IsUndoEnabled = false,
                IsDocumentEnabled = true,
                BorderThickness = new Thickness(0),
                Background = Brushes.Transparent,
                Foreground = ThemeBrush("Text", Color.FromRgb(0xF4, 0xF7, 0xFA)),
                SelectionBrush = ThemeBrush("Accent", Color.FromRgb(0x86, 0xAD, 0xFF)),
                CaretBrush = ThemeBrush("Text", Color.FromRgb(0xF4, 0xF7, 0xFA)),
                Padding = new Thickness(0),
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            };
            Content = _viewer;
            IsVisibleChanged += (_, __) => SyncPlayers();
            Unloaded += (_, __) => StopPlayers();
        }

        internal void UseOuterScroll()
        {
            _viewer.VerticalScrollBarVisibility = ScrollBarVisibility.Disabled;
            _viewer.HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled;
        }

        public Task ShowAsync(PluginReadmeContent content)
        {
            BeginGeneration();
            _openLink = content?.OpenLink;
            var markdown = content?.Markdown ?? "";
            if (!string.IsNullOrWhiteSpace(content?.SourceLabel))
            {
                AddNote(content.SourceLabel, dim: true, margin: new Thickness(0, 0, 0, 10));
            }
            if (string.IsNullOrWhiteSpace(markdown))
            {
                AddNote("这份说明是空的。");
                return Task.CompletedTask;
            }
            if (Encoding.UTF8.GetByteCount(markdown) > PluginReadmeLimits.MaxMarkdownBytes)
                AddNote("说明超过 512 KiB 上限，只显示前半部分。");

            var blocks = PluginReadmeMarkdown.Parse(markdown);
            if (blocks.Count == 0)
            {
                AddNote("这份说明没有可显示的内容。");
                return Task.CompletedTask;
            }

            var rendered = 0;
            foreach (var block in blocks)
            {
                if (rendered++ >= PluginReadmeLimits.MaxBlocks)
                {
                    AddNote("内容过多，后面的部分已省略。");
                    break;
                }
                try { RenderBlock(block, content); }
                catch (Exception ex) { AddNote("这一块没能显示：" + ex.Message); }
            }
            return Task.CompletedTask;
        }

        public void Close()
        {
            if (_closed) return;
            _closed = true;
            try { _generation?.Cancel(); } catch { }
            StopPlayers();
            _document.Blocks.Clear();
        }

        private void BeginGeneration()
        {
            _closed = false;
            try { _generation?.Cancel(); } catch { }
            _generation?.Dispose();
            _generation = new CancellationTokenSource();
            StopPlayers();
            _document.Blocks.Clear();
        }

        private void RenderBlock(PluginReadmeBlock block, PluginReadmeContent content)
        {
            switch (block.Kind)
            {
                case PluginReadmeBlockKind.Heading:
                    AddParagraph(block.Text, block.Level <= 2 ? 22 : 18,
                        FontWeights.SemiBold, new Thickness(0, block.Level <= 2 ? 14 : 10, 0, 6));
                    break;
                case PluginReadmeBlockKind.Code:
                {
                    var paragraph = Paragraph(block.Text, new Thickness(0, 4, 0, 9));
                    paragraph.FontFamily = MonoFont();
                    paragraph.FontSize = 12;
                    paragraph.LineHeight = 20;
                    paragraph.Background = ThemeBrush("Surface3", Color.FromRgb(0x1A, 0x24, 0x31));
                    paragraph.Padding = new Thickness(12, 9, 12, 9);
                    _document.Blocks.Add(paragraph);
                    break;
                }
                case PluginReadmeBlockKind.List:
                {
                    var list = new DocList
                    {
                        MarkerStyle = block.Ordered ? TextMarkerStyle.Decimal : TextMarkerStyle.Disc,
                        Margin = new Thickness(18, 2, 0, 8),
                        Padding = new Thickness(0),
                    };
                    foreach (var item in block.Items)
                    {
                        var paragraph = Paragraph(item, new Thickness(0, 1, 0, 2));
                        list.ListItems.Add(new ListItem(paragraph));
                    }
                    _document.Blocks.Add(list);
                    break;
                }
                case PluginReadmeBlockKind.Table:
                    RenderTable(block);
                    break;
                default:
                    RenderParagraphWithImages(block.Text, content);
                    break;
            }
        }

        private void RenderTable(PluginReadmeBlock block)
        {
            if (block.Headers.Count == 0) return;
            var table = new Table
            {
                CellSpacing = 0,
                Margin = new Thickness(0, 5, 0, 12),
            };
            for (var i = 0; i < block.Headers.Count; i++) table.Columns.Add(new TableColumn());
            var group = new TableRowGroup();
            table.RowGroups.Add(group);
            AddTableRow(group, block.Headers, header: true);
            foreach (var row in block.Rows) AddTableRow(group, row, header: false);
            _document.Blocks.Add(table);
        }

        private void AddTableRow(TableRowGroup group, IReadOnlyList<string> values, bool header)
        {
            var row = new TableRow();
            for (var i = 0; i < values.Count; i++)
            {
                var paragraph = Paragraph(values[i], new Thickness(0));
                if (header) paragraph.FontWeight = FontWeights.SemiBold;
                var cell = new TableCell
                {
                    Background = header ? ThemeBrush("ChipBg", Color.FromRgb(0x12, 0x1A, 0x24)) : Brushes.Transparent,
                    BorderBrush = ThemeBrush("Line", Color.FromRgb(0x2C, 0x33, 0x3A)),
                    BorderThickness = new Thickness(0, 0, 1, 1),
                    Padding = new Thickness(8, 6, 8, 6),
                };
                cell.Blocks.Add(paragraph);
                row.Cells.Add(cell);
            }
            group.Rows.Add(row);
        }

        private void RenderParagraphWithImages(string text, PluginReadmeContent content)
        {
            var last = 0;
            foreach (Match match in ImagePattern.Matches(text))
            {
                var before = text.Substring(last, match.Index - last).Trim();
                if (before.Length > 0)
                    _document.Blocks.Add(Paragraph(before, new Thickness(0, 2, 0, 7)));
                RenderImage(match.Groups[1].Value.Trim(), match.Groups[2].Value.Trim(), content);
                last = match.Index + match.Length;
            }
            var tail = text.Substring(last).Trim();
            if (tail.Length > 0)
                _document.Blocks.Add(Paragraph(tail, new Thickness(0, 2, 0, 7)));
        }

        private Paragraph Paragraph(string text, Thickness margin,
            double fontSize = 13.5, FontWeight? weight = null)
        {
            var paragraph = new Paragraph
            {
                Margin = margin,
                FontSize = fontSize,
                LineHeight = Math.Max(20, fontSize + 7),
            };
            if (weight.HasValue) paragraph.FontWeight = weight.Value;
            AppendInline(paragraph.Inlines, text);
            return paragraph;
        }

        private void AddParagraph(string text, double fontSize, FontWeight weight, Thickness margin)
            => _document.Blocks.Add(Paragraph(text, margin, fontSize, weight));

        private void AddNote(string text, bool dim = false, Thickness? margin = null)
        {
            var paragraph = Paragraph(text, margin ?? new Thickness(0, 5, 0, 5), 12);
            paragraph.Foreground = dim
                ? ThemeBrush("Muted", Color.FromRgb(0x98, 0xA6, 0xB8))
                : ThemeBrush("Text2", Color.FromRgb(0xC3, 0xCD, 0xDA));
            _document.Blocks.Add(paragraph);
        }

        private void RenderImage(string alt, string target, PluginReadmeContent content)
        {
            var caption = string.IsNullOrWhiteSpace(alt) ? "图片" : alt;
            var host = new Border
            {
                Background = ThemeBrush("Surface3", Color.FromRgb(0x18, 0x1C, 0x20)),
                BorderBrush = ThemeBrush("Line", Color.FromRgb(0x2C, 0x33, 0x3A)),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(8),
                Padding = new Thickness(10, 8, 10, 8),
                Margin = new Thickness(0, 4, 0, 10),
                HorizontalAlignment = HorizontalAlignment.Left,
                MaxWidth = 720,
                Child = new TextBlock
                {
                    Text = "正在加载图片…（" + caption + "）",
                    TextWrapping = TextWrapping.Wrap,
                    Opacity = 0.75,
                    FontSize = 12,
                    FontFamily = SystemFonts.MessageFontFamily,
                },
            };
            _document.Blocks.Add(new BlockUIContainer(host));
            _ = LoadImageAsync(target, caption, host, content);
        }

        private async Task LoadImageAsync(string target, string caption, Border host, PluginReadmeContent content)
        {
            var token = _generation;
            try
            {
                var loader = content?.LoadImage;
                if (loader == null)
                {
                    ShowImagePlaceholder(host, caption, "这个页面没有提供图片加载器。");
                    return;
                }
                if (string.IsNullOrWhiteSpace(target))
                {
                    ShowImagePlaceholder(host, caption, "图片地址是空的。");
                    return;
                }
                var resource = await loader(target, token?.Token ?? CancellationToken.None);
                if (token == null || token.IsCancellationRequested || _closed) return;
                if (resource == null || string.IsNullOrWhiteSpace(resource.Error) == false)
                {
                    ShowImagePlaceholder(host, caption, resource?.Error ?? "没有拿到图片数据。");
                    return;
                }
                var bytes = resource.Bytes;
                if (bytes == null || bytes.Length == 0)
                {
                    ShowImagePlaceholder(host, caption, "图片数据是空的。");
                    return;
                }
                if (bytes.Length > PluginReadmeLimits.MaxImageBytes)
                {
                    ShowImagePlaceholder(host, caption, "图片超过 2 MiB 上限，已跳过。");
                    return;
                }
                if (IsGif(bytes)) ShowGif(bytes, caption, host);
                else ShowStill(bytes, caption, host);
            }
            catch (OperationCanceledException) { }
            catch (Exception ex)
            {
                if (token == null || token.IsCancellationRequested || _closed) return;
                ShowImagePlaceholder(host, caption, "图片无法显示：" + ex.Message);
            }
        }

        private void ShowStill(byte[] bytes, string caption, Border host)
        {
            var bitmap = new BitmapImage();
            using (var stream = new MemoryStream(bytes, false))
            {
                bitmap.BeginInit();
                bitmap.CacheOption = BitmapCacheOption.OnLoad;
                bitmap.StreamSource = stream;
                bitmap.EndInit();
            }
            if (TooLarge(bitmap.PixelWidth, bitmap.PixelHeight))
            {
                ShowImagePlaceholder(host, caption, "图片尺寸超过 4096×4096 上限，已跳过。");
                return;
            }
            bitmap.Freeze();
            host.Padding = new Thickness(4);
            host.Child = new Image
            {
                Source = bitmap,
                Stretch = Stretch.Uniform,
                MaxWidth = 704,
                MaxHeight = 480,
                ToolTip = caption,
            };
        }

        private void ShowGif(byte[] bytes, string caption, Border host)
        {
            GifBitmapDecoder decoder;
            using (var stream = new MemoryStream(bytes, false))
            {
                decoder = new GifBitmapDecoder(stream,
                    BitmapCreateOptions.PreservePixelFormat | BitmapCreateOptions.IgnoreImageCache,
                    BitmapCacheOption.OnLoad);
            }
            var frames = decoder.Frames;
            if (frames.Count == 0 || frames.Count > PluginReadmeLimits.MaxGifFrames)
            {
                ShowImagePlaceholder(host, caption, frames.Count == 0 ? "GIF 里没有可用的帧。" : "GIF 帧数超过 300 上限，已跳过。");
                return;
            }
            for (var i = 0; i < frames.Count; i++)
            {
                if (!TooLarge(frames[i].PixelWidth, frames[i].PixelHeight)) continue;
                ShowImagePlaceholder(host, caption, "GIF 帧尺寸超过 4096×4096 上限，已跳过。");
                return;
            }
            var image = new Image
            {
                Stretch = Stretch.Uniform,
                MaxWidth = 704,
                MaxHeight = 480,
                ToolTip = caption + "（GIF）",
                Source = frames[0],
            };
            host.Padding = new Thickness(4);
            host.Child = image;
            var player = new GifPlayer
            {
                Image = image,
                Frames = frames,
                Delays = ReadGifDelays(frames),
                Index = 0,
            };
            player.Timer = new DispatcherTimer(DispatcherPriority.Background, Dispatcher)
            {
                Interval = TimeSpan.FromMilliseconds(player.Delays[0]),
            };
            player.Timer.Tick += (_, __) => Advance(player);
            _players.Add(player);
            if (IsVisible) player.Timer.Start();
        }

        private void Advance(GifPlayer player)
        {
            if (_closed || player.Frames.Count == 0) return;
            player.Index = (player.Index + 1) % player.Frames.Count;
            try { player.Image.Source = player.Frames[player.Index]; } catch { return; }
            player.Timer.Interval = TimeSpan.FromMilliseconds(player.Delays[player.Index]);
        }

        private static int[] ReadGifDelays(ReadOnlyCollection<BitmapFrame> frames)
        {
            var delays = new int[frames.Count];
            for (var i = 0; i < frames.Count; i++)
            {
                var delay = PluginReadmeLimits.DefaultGifDelayMs;
                try
                {
                    if (frames[i].Metadata is BitmapMetadata metadata
                        && metadata.GetQuery("/grctlext/Delay") is ushort value && value > 0)
                        delay = Math.Clamp(value * 10, 20, 1000);
                }
                catch { }
                delays[i] = delay;
            }
            return delays;
        }

        private void SyncPlayers()
        {
            if (_closed) return;
            foreach (var player in _players)
            {
                try
                {
                    if (IsVisible)
                    {
                        if (!player.Timer.IsEnabled) player.Timer.Start();
                    }
                    else player.Timer.Stop();
                }
                catch { }
            }
        }

        private void StopPlayers()
        {
            foreach (var player in _players)
            {
                try { player.Timer.Stop(); } catch { }
                try { player.Image.Source = null; } catch { }
                try { player.Frames = null; } catch { }
            }
            _players.Clear();
        }

        private void ShowImagePlaceholder(Border host, string caption, string reason)
        {
            if (host == null) return;
            host.Padding = new Thickness(10, 8, 10, 8);
            host.Child = new TextBlock
            {
                Text = "［图片未显示］" + caption + "\n" + reason,
                TextWrapping = TextWrapping.Wrap,
                Opacity = 0.75,
                FontSize = 12,
                FontFamily = SystemFonts.MessageFontFamily,
            };
        }

        private static bool IsGif(byte[] bytes)
            => bytes.Length >= 3 && bytes[0] == (byte)'G' && bytes[1] == (byte)'I' && bytes[2] == (byte)'F';

        private static bool TooLarge(int width, int height)
            => width <= 0 || height <= 0
                || width > PluginReadmeLimits.MaxImageDimension
                || height > PluginReadmeLimits.MaxImageDimension
                || (long)width * height > PluginReadmeLimits.MaxImagePixels;

        private static FontFamily MonoFont()
        {
            try { return new FontFamily("Consolas, Cascadia Mono, Courier New"); }
            catch { return new FontFamily("Courier New"); }
        }

        private Brush ThemeBrush(string resourceKey, Color fallback)
        {
            try
            {
                if (TryFindResource(resourceKey) is Brush brush) return brush;
            }
            catch { }
            var solid = new SolidColorBrush(fallback);
            solid.Freeze();
            return solid;
        }

        private void AppendInline(InlineCollection inlines, string text)
        {
            if (inlines == null || string.IsNullOrEmpty(text)) return;
            AppendInlineInto(inlines, text, 0);
        }

        private void AppendInlineInto(InlineCollection inlines, string text, int depth)
        {
            if (inlines == null || string.IsNullOrEmpty(text)) return;
            if (depth > 3)
            {
                inlines.Add(new Run(text));
                return;
            }
            var buffer = new StringBuilder();
            void FlushText()
            {
                if (buffer.Length == 0) return;
                inlines.Add(new Run(buffer.ToString()));
                buffer.Clear();
            }
            for (var i = 0; i < text.Length;)
            {
                var ch = text[i];
                if (ch == '`')
                {
                    var end = text.IndexOf('`', i + 1);
                    if (end > i + 1)
                    {
                        FlushText();
                        inlines.Add(new Run(text.Substring(i + 1, end - i - 1))
                        {
                            FontFamily = MonoFont(),
                            FontSize = 12,
                        });
                        i = end + 1;
                        continue;
                    }
                }
                if (ch == '*' && i + 1 < text.Length && text[i + 1] == '*')
                {
                    var end = text.IndexOf("**", i + 2, StringComparison.Ordinal);
                    if (end > i + 2)
                    {
                        FlushText();
                        var bold = new Bold();
                        AppendInlineInto(bold.Inlines, text.Substring(i + 2, end - i - 2), depth + 1);
                        inlines.Add(bold);
                        i = end + 2;
                        continue;
                    }
                }
                if (ch == '*')
                {
                    var end = text.IndexOf('*', i + 1);
                    if (end > i + 1)
                    {
                        FlushText();
                        var italic = new Italic();
                        AppendInlineInto(italic.Inlines, text.Substring(i + 1, end - i - 1), depth + 1);
                        inlines.Add(italic);
                        i = end + 1;
                        continue;
                    }
                }
                if (ch == '[')
                {
                    var link = LinkPattern.Match(text, i);
                    if (link.Success && link.Index == i)
                    {
                        FlushText();
                        AddLink(inlines, link.Groups[1].Value, link.Groups[2].Value);
                        i += link.Length;
                        continue;
                    }
                }
                buffer.Append(ch);
                i++;
            }
            FlushText();
        }

        private void AddLink(InlineCollection inlines, string label, string url)
        {
            if (Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps)
            {
                var link = new Hyperlink(new Run(label)) { NavigateUri = uri, ToolTip = url };
                link.Click += (_, __) => { try { _openLink?.Invoke(url); } catch { } };
                inlines.Add(link);
                return;
            }
            inlines.Add(new Run(label + "（非 HTTPS 链接，不可点击）")
            {
                Foreground = ThemeBrush("Muted", Color.FromRgb(0x9A, 0xA3, 0xAD)),
            });
        }

        private sealed class GifPlayer
        {
            public Image Image;
            public ReadOnlyCollection<BitmapFrame> Frames;
            public int[] Delays;
            public int Index;
            public DispatcherTimer Timer;
        }
    }
}
