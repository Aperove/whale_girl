using System;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Threading;
using System.Collections.Generic;

namespace WhaleLauncher
{
    /// <summary>在主窗口内容上显示模态弹层，不创建系统窗口。</summary>
    public static class AppDialog
    {
        public static bool Show(Window owner, string message, string title = "鲸鲸", bool danger = false, bool critical = false)
            => OnUi(() => ShowCore(owner, message, title, danger, "知道了", null, null, null, null, critical: critical));

        public static bool Confirm(Window owner, string message, string title = "鲸鲸",
            bool danger = false, string okText = "确定", string cancelText = "取消", string warningText = null,
            bool critical = false)
            => OnUi(() => ShowCore(owner, message, title, danger, okText, cancelText, warningText, null, null, critical: critical));

        public static string Prompt(Window owner, string message, string title = "鲸鲸", string initial = "",
            string okText = "保存", string cancelText = "取消")
        {
            return OnUi(() =>
            {
                var box = new TextBox { Text = initial ?? string.Empty, Margin = new Thickness(0, 12, 0, 0), Padding = new Thickness(8, 5, 8, 5), MinWidth = 200 };
                box.SetResourceReference(Control.BackgroundProperty, "FieldBg");
                box.SetResourceReference(Control.ForegroundProperty, "Text");
                return ShowCore(owner, message, title, false, okText, cancelText, null, box, box)
                    ? box.Text.Trim() : null;
            });
        }

        public static void ShowText(string title, string text)
        {
            OnUi(() =>
            {
                var box = new TextBox
                {
                    Text = string.IsNullOrEmpty(text) ? "（没有输出）" : text,
                    Style = null,
                    IsReadOnly = true, BorderThickness = new Thickness(0), Padding = new Thickness(16, 14, 16, 14),
                    FontFamily = SystemFonts.MessageFontFamily, FontSize = 12.5,
                    Background = Brushes.Transparent, Foreground = ThemeBrush("Text"),
                    CaretBrush = ThemeBrush("Text"), SelectionBrush = ThemeBrush("Accent"),
                    TextWrapping = TextWrapping.Wrap, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                    HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
                    VerticalContentAlignment = VerticalAlignment.Top, Height = 320, Margin = new Thickness(0),
                    FocusVisualStyle = null,
                };
                var output = new Border
                {
                    Background = ThemeBrush("Surface3"),
                    BorderBrush = ThemeBrush("Line"),
                    BorderThickness = new Thickness(1),
                    CornerRadius = new CornerRadius(10),
                    Margin = new Thickness(0, 14, 0, 0),
                    MaxHeight = 380,
                    Child = box,
                };
                var toolbar = new DockPanel { Margin = new Thickness(0, 0, 0, 8) };
                var copy = new Button
                {
                    Content = "复制内容",
                    Style = Application.Current?.TryFindResource("Ghost") as Style,
                    Padding = new Thickness(12, 4, 12, 4),
                    HorizontalAlignment = HorizontalAlignment.Right,
                };
                DockPanel.SetDock(copy, Dock.Right);
                copy.Click += (_, _) =>
                {
                    try { Clipboard.SetText(box.Text ?? ""); copy.Content = "已复制"; }
                    catch { copy.Content = "复制失败"; }
                };
                toolbar.Children.Add(copy);
                var caption = new TextBlock
                {
                    Text = "运行输出",
                    FontSize = 12,
                    VerticalAlignment = VerticalAlignment.Center,
                };
                caption.SetResourceReference(TextBlock.ForegroundProperty, "Muted");
                toolbar.Children.Add(caption);
                var panel = new StackPanel();
                panel.Children.Add(toolbar);
                panel.Children.Add(output);
                ShowCore(null, null, title, false, "关闭", null, null, panel, null, 760);
                return true;
            });
        }

        private static Brush ThemeBrush(string key)
        {
            if (Application.Current?.TryFindResource(key) is Brush brush) return brush;
            return key switch
            {
                "Accent" => new SolidColorBrush(Color.FromRgb(0x86, 0xAD, 0xFF)),
                "Line" => new SolidColorBrush(Color.FromRgb(0x2A, 0x37, 0x48)),
                "Surface3" => new SolidColorBrush(Color.FromRgb(0x1A, 0x24, 0x31)),
                "Text" => Brushes.White,
                _ => Brushes.Transparent,
            };
        }

        public static bool ShowContent(string title, UIElement content, double width = 620, string okText = "关闭", string cancelText = null)
            => OnUi(() => ShowCore(null, null, title, false, okText, cancelText, null, content, null, width, allowTheme: false));

        private static T OnUi<T>(Func<T> action)
        {
            var app = Application.Current;
            if (app == null || app.Dispatcher.CheckAccess()) return action();
            return app.Dispatcher.Invoke(action);
        }

        private static bool ShowCore(Window owner, string message, string title, bool danger,
            string okText, string cancelText, string warningText, UIElement extra, TextBox input, double width = 480,
            bool allowTheme = true, bool critical = false)
        {
            var window = Application.Current?.MainWindow ?? owner;
            if (window?.Content is not Grid root || !window.IsVisible) return false;

            // 普通提示 / 确认才跟随主题包。授权（critical / danger）、更新（warningText）、
            // 安全与不可逆确认，以及自带内容的弹层（恢复记忆、发言范围）都不跟主题：
            // 卡片上挂一份内置资源，弹窗子树里的颜色、字体字号、圆角、内边距、
            // 按钮 hover 态全部在局部命中，不会从主题包继承任何东西。
            var themed = allowTheme && !critical && !danger
                && string.IsNullOrWhiteSpace(warningText) && Appearance.HasTheme;
            var spacing = themed ? Appearance.SpacingScale : 1.0;
            var corner = themed ? Appearance.DialogCornerRadius : 14;

            var frame = new DispatcherFrame();
            bool result = false;
            var overlay = new Grid { Background = new SolidColorBrush(Color.FromArgb(174, 0, 0, 0)), Focusable = true };
            KeyboardNavigation.SetTabNavigation(overlay, KeyboardNavigationMode.Cycle);
            Grid.SetRowSpan(overlay, Math.Max(1, root.RowDefinitions.Count));
            Grid.SetColumnSpan(overlay, Math.Max(1, root.ColumnDefinitions.Count));
            Panel.SetZIndex(overlay, int.MaxValue);
            var card = new Border
            {
                Width = width,
                MaxWidth = Math.Max(200, window.ActualWidth - 48),
                MaxHeight = Math.Max(200, window.ActualHeight - 48),
                CornerRadius = new CornerRadius(corner),
                BorderThickness = new Thickness(1),
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center,
                Effect = new DropShadowEffect
                {
                    Color = Colors.Black,
                    BlurRadius = 30,
                    ShadowDepth = 10,
                    Opacity = 0.42,
                    RenderingBias = RenderingBias.Performance,
                },
            };
            if (!themed && Appearance.HasTheme)
            {
                var safe = new ResourceDictionary();
                foreach (var pair in Appearance.DialogSafeResources()) safe[pair.Key] = pair.Value;
                card.Resources = safe;
                // 字体不设的话会从 MainWindow 继承主题字体；这里显式回到内置字体和基准字号。
                // TextBlock 走 TextElement 的继承属性，Button/TextBox 走 Control 的，两条都设。
                var safeFont = new FontFamily(Appearance.DefaultFontFamily);
                System.Windows.Documents.TextElement.SetFontFamily(card, safeFont);
                System.Windows.Documents.TextElement.SetFontSize(card, Appearance.DefaultFontSize);
                card.SetValue(Control.FontFamilyProperty, safeFont);
                card.SetValue(Control.FontSizeProperty, Appearance.DefaultFontSize);
            }
            card.SetResourceReference(Border.BackgroundProperty, "CardBg");
            card.SetResourceReference(Border.BorderBrushProperty, "CardBorder");
            if (themed && Appearance.HasThemeDialogColors)
            {
                card.Background = new SolidColorBrush(Appearance.DialogSurfaceColor);
                card.BorderBrush = new SolidColorBrush(Appearance.DialogBorderColor);
            }
            var panel = new StackPanel { Margin = new Thickness(24, 22 * spacing, 24, 20 * spacing) };
            var layout = new DockPanel();
            card.Child = layout;
            var scroll = new ScrollViewer { Content = panel, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
            overlay.Children.Add(card);
            var header = new Grid { Margin = new Thickness(24, 18 * spacing, 24, 0) };
            header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(4) });
            header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            DockPanel.SetDock(header, Dock.Top);
            layout.Children.Add(header);
            var marker = new Border
            {
                Width = 4,
                Height = 26,
                CornerRadius = new CornerRadius(2),
                HorizontalAlignment = HorizontalAlignment.Left,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 12, 0),
            };
            marker.SetResourceReference(Border.BackgroundProperty, danger ? "Bad" : "Accent");
            header.Children.Add(marker);
            var close = new Button { Content = "×", FontSize = 19, Padding = new Thickness(9, 0, 9, 0), Style = Application.Current?.TryFindResource("Ghost") as Style, ToolTip = "关闭" };
            System.Windows.Automation.AutomationProperties.SetName(close, "关闭弹窗");
            Grid.SetColumn(close, 2);
            header.Children.Add(close);
            var head = new TextBlock { Text = string.IsNullOrWhiteSpace(title) ? "鲸鲸" : title, FontSize = 16, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center };
            head.SetResourceReference(TextBlock.ForegroundProperty, "Text");
            Grid.SetColumn(head, 1);
            header.Children.Add(head);
            if (!string.IsNullOrWhiteSpace(warningText))
            {
                var warning = new TextBlock { Text = warningText, FontSize = 14, FontWeight = FontWeights.Bold, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 12, 0, 0) };
                warning.SetResourceReference(TextBlock.ForegroundProperty, "Bad");
                panel.Children.Add(warning);
            }
            if (!string.IsNullOrEmpty(message))
            {
                var body = new TextBlock { Text = message, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 12, 0, 0), LineHeight = 22 };
                body.SetResourceReference(TextBlock.ForegroundProperty, "Text2");
                panel.Children.Add(body);
            }
            if (extra != null) panel.Children.Add(extra);
            var row = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 20, 0, 0) };
            void Finish(bool accepted) { result = accepted; frame.Continue = false; }
            close.Click += (_, _) => Finish(false);
            if (cancelText != null)
            {
                var cancel = new Button { Content = cancelText, Style = Application.Current?.TryFindResource("Ghost") as Style, Padding = new Thickness(18, 6, 18, 6) };
                cancel.Click += (_, _) => Finish(false);
                row.Children.Add(cancel);
            }
            var ok = new Button { Content = okText, Style = Application.Current?.TryFindResource("Primary") as Style, Padding = new Thickness(18, 6, 18, 6), Margin = new Thickness(cancelText == null ? 0 : 10, 0, 0, 0) };
            if (danger) ok.SetResourceReference(Control.ForegroundProperty, "Bad");
            ok.Click += (_, _) => Finish(true);
            row.Children.Add(ok);
            row.Margin = new Thickness(24, 12 * spacing, 24, 20 * spacing);
            DockPanel.SetDock(row, Dock.Bottom);
            layout.Children.Add(row);
            layout.Children.Add(scroll);
            overlay.PreviewKeyDown += (_, e) =>
            {
                if (e.Key == Key.Escape) { Finish(false); e.Handled = true; }
                else if (e.Key == Key.Enter && input != null && Keyboard.FocusedElement == input) { Finish(true); e.Handled = true; }
            };
            EventHandler closed = (_, _) => Finish(false);
            window.Closed += closed;
            var previousFocus = Keyboard.FocusedElement;
            var previous = new List<(UIElement element, bool enabled, Effect effect)>();
            foreach (UIElement child in root.Children)
            {
                previous.Add((child, child.IsEnabled, child.Effect));
                child.SetCurrentValue(UIElement.IsEnabledProperty, false);
                child.SetCurrentValue(UIElement.EffectProperty, new BlurEffect { Radius = 8 });
            }
            root.Children.Add(overlay);
            overlay.Loaded += (_, _) => { if (input != null) { input.Focus(); input.SelectAll(); } else ok.Focus(); };
            try { Dispatcher.PushFrame(frame); }
            finally
            {
                root.Children.Remove(overlay);
                if (extra != null) panel.Children.Remove(extra);
                foreach (var item in previous) { item.element.SetCurrentValue(UIElement.EffectProperty, item.effect); item.element.SetCurrentValue(UIElement.IsEnabledProperty, item.enabled); }
                window.Closed -= closed;
                if (previousFocus is IInputElement focus) Keyboard.Focus(focus);
            }
            return result;
        }
    }
}
