using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace WhaleLauncher.Views
{
    /// <summary>
    /// 插件详情里的声明式设置面板：只由已安装清单的 settingsSchema 生成，不扩展包格式。
    ///
    /// 契约（与 task-22 报备一致）：
    /// - 不读取包内其他文件，不提供 XAML/HTML/脚本/WebView、任意能力或文件/网络入口。
    /// - 字段只来自 settingsSchema 已允许的关键字与标量类型；保存仍走既有 SetMessageSettings，
    ///   不新增权限、不改变授权语义。
    /// - 未修改的字段保持原状（缺失仍缺失、空值仍空值、未知但允许的字段原样保留）。
    /// - 唯一按钮是既有 tool.run@1 手动入口，由调用方传入与原来完全相同的 /api/plugins/run 路径。
    /// - schema 不可渲染或现有设置不符合 schema 时 TryCreate 返回 false，调用方回退原有 JSON 编辑器。
    /// </summary>
    internal sealed class PluginDetailPanel : StackPanel
    {
        private readonly PluginSettingsDocument _document;
        private readonly Func<string, Task<string>> _save;
        private readonly Func<string, Task<string>> _run;
        private readonly TextBlock _status;
        private bool _building;
        private const double LabelColumnWidth = 148;

        // 「提示 + 清除」放在同一行：每个字段单独占一行按钮会让长表单翻倍。
        private WrapPanel _hintHost;
        private PluginSettingNode _hintHostNode;
        private PluginSettingNode _currentNode;

        private PluginDetailPanel(PluginInfo info, PluginSettingsDocument document,
            Func<string, Task<string>> save, Func<string, Task<string>> run)
        {
            _document = document;
            _save = save;
            _run = run;
            Margin = new Thickness(0, 8, 0, 8);
            Children.Add(new TextBlock
            {
                Text = string.IsNullOrEmpty(document.Root.Title)
                    ? "插件设置（按清单 settingsSchema 生成）"
                    : PluginMarket.SafeText(document.Root.Title, document.TitleLimit),
                Style = Res("H2"), TextWrapping = TextWrapping.Wrap,
            });
            if (!string.IsNullOrEmpty(document.Root.Description))
                Children.Add(Small(PluginMarket.SafeText(document.Root.Description, document.DescriptionLimit)));
            Children.Add(Small("未修改的字段保持原状；保存按插件声明的 schema 校验，已启用插件会按现有规则更新授权代次。"));
            if (HasFormat(document.Root, PluginSettingFormat.Secret))
                Children.Add(Small("此插件声明了密钥类字段：值以明文保存在本机插件设置文件里，不进聊天记录、不上传。"));
            _building = true;
            BuildObject(document.Root, this, 0);
            _building = false;

            var buttons = new WrapPanel { Margin = new Thickness(0, 10, 0, 0) };
            var saveButton = new Button { Content = "保存设置", Style = Res("Primary"), Margin = new Thickness(0, 0, 8, 0) };
            saveButton.Click += async (_, _) => await SaveAsync(saveButton);
            buttons.Children.Add(saveButton);
            Children.Add(buttons);

            _status = new TextBlock { Style = Res("Small"), TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 6, 0, 0) };
            Children.Add(_status);

            if (info.Provides?.ContainsKey("tool.run@1") == true) AddRunBlock();
        }

        internal static bool TryCreate(PluginInfo info, string settingsJson,
            Func<string, Task<string>> save, Func<string, Task<string>> run,
            out PluginDetailPanel panel, out string reason)
        {
            panel = null;
            reason = null;
            if (info?.IsUnified != true) { reason = "不是统一协议插件"; return false; }
            if (info.SettingsSchema is not JsonElement schema || schema.ValueKind != JsonValueKind.Object)
            {
                reason = "插件清单没有 settingsSchema";
                return false;
            }
            if (!PluginSettingsDocument.TryParse(schema, settingsJson, out var document, out reason)) return false;
            if (save == null) { reason = "缺少设置保存入口"; return false; }
            panel = new PluginDetailPanel(info, document, save, run);
            return true;
        }

        private void BuildObject(PluginSettingNode node, Panel parent, int depth)
        {
            // 根对象不画外框：它的直接字段就是面板主体。
            if (node.Name.Length == 0)
            {
                foreach (var child in node.Children)
                {
                    if (child.Kind == PluginSettingKind.Object) BuildObject(child, parent, depth);
                    else BuildScalar(child, parent, depth);
                }
                return;
            }
            if (depth == 0)
            {
                // 一层分组画成卡片：标题 + 说明 + 字段行，字段多时比一长条好读。
                var card = new Border
                {
                    Style = Res("Card"), Margin = new Thickness(0, 0, 0, 12),
                    Padding = new Thickness(16, 12, 16, 4),
                };
                var body = new StackPanel();
                card.Child = body;
                AddGroupHeading(node, body);
                if (node.Children.Count == 0) body.Children.Add(Small("（这个分组没有可声明的字段）"));
                foreach (var child in node.Children)
                {
                    if (child.Kind == PluginSettingKind.Object) BuildObject(child, body, depth + 1);
                    else BuildScalar(child, body, depth + 1);
                }
                parent.Children.Add(card);
                return;
            }
            // 二层及以上不再套卡片，只加一行小节标题，避免卡片里长卡片。
            AddGroupHeading(node, parent);
            if (node.Children.Count == 0) parent.Children.Add(Small("（这个分组没有可声明的字段）"));
            foreach (var child in node.Children)
            {
                if (child.Kind == PluginSettingKind.Object) BuildObject(child, parent, depth + 1);
                else BuildScalar(child, parent, depth + 1);
            }
        }

        private void AddGroupHeading(PluginSettingNode node, Panel parent)
        {
            parent.Children.Add(new TextBlock
            {
                Text = PluginMarket.SafeText(node.TitleOrName, _document.TitleLimit),
                Style = Res("H2"), TextWrapping = TextWrapping.Wrap,
                Margin = new Thickness(0, 2, 0, 2),
            });
            if (!string.IsNullOrEmpty(node.Description))
                parent.Children.Add(Small(PluginMarket.SafeText(node.Description, _document.DescriptionLimit)));
        }

        private void BuildScalar(PluginSettingNode node, Panel parent, int depth)
        {
            // notice 是纯展示块：没有输入控件，也不该带「（未设置）」这种控件语义。
            if (node.Kind == PluginSettingKind.String && node.Format == PluginSettingFormat.Notice)
            {
                parent.Children.Add(NoticeBlock(node, depth));
                return;
            }
            _hintHost = null;
            _hintHostNode = null;
            _currentNode = node;
            var grid = FieldRow(node, out var cell);
            parent.Children.Add(grid);

            switch (node.Kind)
            {
                case PluginSettingKind.String when node.HasEnum:
                    BuildEnum(node, cell, depth);
                    break;
                case PluginSettingKind.String:
                    BuildString(node, cell);
                    break;
                case PluginSettingKind.Integer:
                case PluginSettingKind.Number:
                    BuildNumber(node, cell);
                    break;
                case PluginSettingKind.Boolean:
                    BuildBoolean(node, cell);
                    break;
                case PluginSettingKind.Array:
                    BuildArray(node, cell);
                    break;
            }
        }

        /// <summary>
        /// 一行字段：标签左、控件右，跟设置页的 Row 排法一致；
        /// 说明、提示、错误都在控件那一列，纵向对齐不用左右来回找。
        /// </summary>
        private Grid FieldRow(PluginSettingNode node, out StackPanel cell)
        {
            var grid = new Grid { Margin = new Thickness(0, 0, 0, 12) };
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(LabelColumnWidth) });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var label = new TextBlock
            {
                Text = FieldLabel(node), Style = Res("Label"), TextWrapping = TextWrapping.Wrap,
                VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, 4, 12, 0),
            };
            grid.Children.Add(label);
            cell = new StackPanel { VerticalAlignment = VerticalAlignment.Top };
            Grid.SetColumn(cell, 1);
            grid.Children.Add(cell);
            if (!string.IsNullOrEmpty(node.Description))
                cell.Children.Add(Small(PluginMarket.SafeText(node.Description, _document.DescriptionLimit)));
            return grid;
        }

        private string FieldLabel(PluginSettingNode node) =>
            Label(node, _document.TitleLimit) + (node.Current == null && !node.Touched ? "（未设置）" : "");

        /// <summary>
        /// notice：只读提示条。内容仍然来自 title / description，宿主自己画外框，
        /// 所以插件既没法伪装成按钮，也没法在提示里放输入口。
        /// </summary>
        private Border NoticeBlock(PluginSettingNode node, int depth)
        {
            var body = new StackPanel();
            if (!string.IsNullOrEmpty(node.Title) || !string.IsNullOrEmpty(node.Name))
                body.Children.Add(new TextBlock
                {
                    Text = PluginMarket.SafeText(
                        string.IsNullOrEmpty(node.Title) ? node.Name : node.Title, _document.TitleLimit),
                    Style = Res("Label"), TextWrapping = TextWrapping.Wrap,
                });
            if (!string.IsNullOrEmpty(node.Description))
                body.Children.Add(Small(PluginMarket.SafeText(node.Description, _document.DescriptionLimit)));
            var border = new Border
            {
                Child = body, Margin = new Thickness(0, 0, 0, 12), Padding = new Thickness(12, 10, 12, 10),
                CornerRadius = new CornerRadius(8), BorderThickness = new Thickness(1),
            };
            border.SetResourceReference(Border.BackgroundProperty, "ChipBg");
            border.SetResourceReference(Border.BorderBrushProperty, "Line");
            return border;
        }

        private void BuildBoolean(PluginSettingNode node, Panel row)
        {
            var check = new CheckBox
            {
                Content = "启用",
                IsThreeState = !node.Required,
                IsChecked = node.BooleanValue,
                Margin = new Thickness(0, 4, 0, 0), HorizontalAlignment = HorizontalAlignment.Left,
            };
            check.Click += (_, _) =>
            {
                if (_building) return;
                node.Touched = true;
                node.BooleanValue = check.IsChecked;
                node.Unset = check.IsChecked == null;
            };
            row.Children.Add(check);
        }

        private void BuildNumber(PluginSettingNode node, Panel row)
        {
            // 先建数字框（唯一取值来源），再按需在它上面补一条滑块：
            // 有 minimum + maximum 才给滑块，没有上下界的数字仍然只有一个输入框。
            var box = new TextBox
            {
                Text = node.Text, Width = 180, HorizontalAlignment = HorizontalAlignment.Left,
                Margin = new Thickness(0, 4, 0, 0), ToolTip = "数字；清空表示未设置",
            };
            var sliderType = node.Kind == PluginSettingKind.Integer ? "integer" : "number";
            var hasSlider = PluginSliderSpec.TryCreate(sliderType, node.Minimum, node.Maximum, node.Step, out var spec, out _);
            var readout = hasSlider ? AddSlider(node, row, box, spec) : null;
            TextBlock hint = null;
            box.TextChanged += (_, _) =>
            {
                if (_building) return;
                node.Touched = true;
                node.Text = box.Text;
                // 数字无法用空串表达有效值：清空即「未设置」，不会替用户写成 0。
                node.Unset = box.Text.Trim().Length == 0;
                SetHint(hint, NumberProblem(node, box.Text));
            };
            if (!hasSlider) row.Children.Add(box); // 有滑块时数字框已经在滑块那一行里
            hint = AddHint(row); // 提示行放在控件下面：先有控件，用户才知道在说哪一行
            SetHint(hint, NumberProblem(node, node.Text)); // 初值也先提示一次，但不产生 Touched
            AddUnsetButton(node, row, () =>
            {
                box.Text = "";
                SetHint(hint, null);
                if (readout != null) readout.Text = "未设置";
            });
        }

        /// <summary>数字框的即时提示：只报告不修改，值本身仍由保存时的 Validate 兜底。</summary>
        private static string NumberProblem(PluginSettingNode node, string text)
        {
            var raw = (text ?? "").Trim();
            if (raw.Length == 0) return null;
            double value;
            if (node.Kind == PluginSettingKind.Integer)
            {
                if (!long.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var integer))
                    return "需要整数";
                value = integer;
            }
            else if (!double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out value)
                || !double.IsFinite(value))
            {
                return "需要数字";
            }
            if (node.Minimum is double minimum && value < minimum) return "不能小于 " + FormatBound(minimum);
            if (node.Maximum is double maximum && value > maximum) return "不能大于 " + FormatBound(maximum);
            return null;
        }

        private static string FormatBound(double value) =>
            value == Math.Truncate(value) && Math.Abs(value) < 1e15
                ? ((long)value).ToString(CultureInfo.InvariantCulture)
                : value.ToString(CultureInfo.InvariantCulture);

        private void BuildString(PluginSettingNode node, Panel row)
        {
            switch (node.Format)
            {
                case PluginSettingFormat.Multiline: BuildMultiline(node, row); return;
                case PluginSettingFormat.Secret: BuildSecret(node, row); return;
                case PluginSettingFormat.Color: BuildColor(node, row); return;
                case PluginSettingFormat.File: BuildPath(node, row, directory: false); return;
                case PluginSettingFormat.Directory: BuildPath(node, row, directory: true); return;
                case PluginSettingFormat.Time: BuildTime(node, row, TimeFieldMode.Clock); return;
                case PluginSettingFormat.Ranges: BuildTime(node, row, TimeFieldMode.Ranges); return;
                default: BuildPlainText(node, row); return;
            }
        }

        private void BuildPlainText(PluginSettingNode node, Panel row)
        {
            var box = new TextBox
            {
                Text = node.Text, Width = 320, HorizontalAlignment = HorizontalAlignment.Left,
                Margin = new Thickness(0, 4, 0, 0),
            };
            TextBlock hint = null;
            box.TextChanged += (_, _) =>
            {
                if (_building) return;
                node.Touched = true;
                node.Unset = false;
                node.Text = box.Text;
                SetHint(hint, LengthProblem(node, box.Text));
            };
            row.Children.Add(box);
            hint = AddHint(row);
            SetHint(hint, LengthProblem(node, node.Text));
            AddUnsetButton(node, row, () =>
            {
                box.Text = "";
                SetHint(hint, null);
            });
        }

        private static string LengthProblem(PluginSettingNode node, string text)
        {
            var count = CountText(text);
            if (node.MaxLength >= 0 && count > node.MaxLength) return "最多 " + node.MaxLength + " 字 · 当前 " + count;
            if (node.MinLength >= 0 && count > 0 && count < node.MinLength) return "至少 " + node.MinLength + " 字 · 当前 " + count;
            return null;
        }

        private void BuildMultiline(PluginSettingNode node, Panel row)
        {
            var box = new TextBox
            {
                Text = node.Text, Width = 420, HorizontalAlignment = HorizontalAlignment.Left,
                AcceptsReturn = true, TextWrapping = TextWrapping.Wrap,
                MinHeight = 72, MaxHeight = 200, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                Margin = new Thickness(0, 4, 0, 0),
            };
            TextBlock hint = null;
            box.TextChanged += (_, _) =>
            {
                if (_building) return;
                // maxLength 是硬上限：多行里静默超长会让用户以为保存成功，超了就截断并显示计数。
                if (node.MaxLength >= 0 && CountText(box.Text) > node.MaxLength)
                {
                    var caret = box.CaretIndex;
                    box.Text = TruncateText(box.Text, node.MaxLength);
                    box.CaretIndex = Math.Min(caret, box.Text.Length);
                    return;
                }
                node.Touched = true;
                node.Unset = box.Text.Length == 0;
                node.Text = box.Text;
                SetHint(hint, LengthProblem(node, box.Text), bad: LengthProblem(node, box.Text) != null);
                if (LengthProblem(node, box.Text) == null && node.MaxLength >= 0)
                    SetHint(hint, CountText(box.Text) + " / " + node.MaxLength, bad: false);
            };
            row.Children.Add(box);
            hint = AddHint(row);
            SetHint(hint, node.MaxLength >= 0 ? CountText(node.Text) + " / " + node.MaxLength : null,
                bad: LengthProblem(node, node.Text) != null);
            AddUnsetButton(node, row, () =>
            {
                box.Text = "";
                SetHint(hint, node.MaxLength >= 0 ? "0 / " + node.MaxLength : null, bad: false);
            });
        }

        private void BuildSecret(PluginSettingNode node, Panel row)
        {
            var password = new PasswordBox
            {
                Width = 320, HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 4, 0, 0),
                Password = node.Text,
            };
            var plain = new TextBox
            {
                Text = node.Text, Width = 320, HorizontalAlignment = HorizontalAlignment.Left,
                Margin = new Thickness(0, 4, 0, 0), Visibility = Visibility.Collapsed,
            };
            var toggle = Ghost("显示", () => { });
            toggle.Click += (_, _) =>
            {
                var show = plain.Visibility != Visibility.Visible;
                plain.Visibility = show ? Visibility.Visible : Visibility.Collapsed;
                password.Visibility = show ? Visibility.Collapsed : Visibility.Visible;
                toggle.Content = show ? "隐藏" : "显示";
                if (show) plain.Focus();
            };
            var host = Horizontal(new Thickness(0, 4, 0, 0));
            host.Children.Add(password);
            host.Children.Add(plain);
            host.Children.Add(toggle);
            row.Children.Add(host);
            var hint = AddHint(row);
            SetHint(hint, PluginSettingFormats.Hint(PluginSettingFormat.Secret), bad: false);

            void Apply(string text)
            {
                if (_building) return;
                node.Touched = true;
                node.Text = text;
                node.Unset = text.Length == 0;
            }

            password.PasswordChanged += (_, _) =>
            {
                if (plain.Text != password.Password) plain.Text = password.Password;
                Apply(password.Password);
            };
            plain.TextChanged += (_, _) =>
            {
                if (password.Password != plain.Text) password.Password = plain.Text;
                Apply(plain.Text);
            };
            AddUnsetButton(node, row, () =>
            {
                password.Password = "";
                plain.Text = "";
            });
        }

        private void BuildColor(PluginSettingNode node, Panel row)
        {
            var swatch = new Border
            {
                Width = 26, Height = 22, CornerRadius = new CornerRadius(6), BorderThickness = new Thickness(1),
                Margin = new Thickness(0, 4, 8, 0), VerticalAlignment = VerticalAlignment.Center,
            };
            swatch.SetResourceReference(Border.BorderBrushProperty, "CardBorder");
            var box = new TextBox
            {
                Text = node.Text, Width = 120, HorizontalAlignment = HorizontalAlignment.Left,
                Margin = new Thickness(0, 4, 8, 0),
            };
            var hint = (TextBlock)null;
            var pick = Ghost("选择…", () => { });
            pick.Click += (_, _) =>
            {
                var initial = PluginSettingFormats.TryNormalizeColor(box.Text, out var hex)
                    ? ParseHexColor(hex)
                    : Colors.White;
                var dialog = new ColorPickerWindow("插件颜色", initial, (Style)FindResource("BudgetSlider"));
                if (AppDialog.ShowContent("调色", dialog, 430, "确定", "取消"))
                    box.Text = Appearance.ToHex(dialog.SelectedColor);
            };
            box.TextChanged += (_, _) =>
            {
                if (_building) return;
                var raw = box.Text.Trim();
                var ok = PluginSettingFormats.TryNormalizeColor(raw, out var hex);
                swatch.Background = ok ? new SolidColorBrush(ParseHexColor(hex)) : null;
                node.Touched = true;
                node.Text = raw;
                node.Unset = raw.Length == 0;
                SetHint(hint, raw.Length == 0 ? null : ok ? null : "需要 #RRGGBB");
            };
            var host = Horizontal(new Thickness(0, 4, 0, 0));
            host.Children.Add(swatch);
            host.Children.Add(box);
            host.Children.Add(pick);
            row.Children.Add(host);
            hint = AddHint(row);
            if (PluginSettingFormats.TryNormalizeColor(node.Text, out var current))
                swatch.Background = new SolidColorBrush(ParseHexColor(current));
            AddUnsetButton(node, row, () =>
            {
                box.Text = "";
                swatch.Background = null;
                SetHint(hint, null);
            });
        }

        private void BuildPath(PluginSettingNode node, Panel row, bool directory)
        {
            var box = new TextBox
            {
                Text = node.Text, Width = 420, HorizontalAlignment = HorizontalAlignment.Left,
                Margin = new Thickness(0, 4, 8, 0),
            };
            var browse = Ghost("选择…", () => { });
            browse.Click += (_, _) =>
            {
                var picked = directory
                    ? AppFilePicker.OpenFolder("选择目录", box.Text)
                    : AppFilePicker.Open("选择文件", "");
                if (!string.IsNullOrWhiteSpace(picked)) box.Text = picked;
            };
            var host = Horizontal(new Thickness(0, 4, 0, 0));
            host.Children.Add(box);
            host.Children.Add(browse);
            row.Children.Add(host);
            var hint = AddHint(row);
            SetHint(hint, PluginSettingFormats.Hint(
                directory ? PluginSettingFormat.Directory : PluginSettingFormat.File), bad: false);
            box.TextChanged += (_, _) =>
            {
                if (_building) return;
                node.Touched = true;
                node.Text = box.Text;
                node.Unset = box.Text.Trim().Length == 0;
            };
            AddUnsetButton(node, row, () => { box.Text = ""; });
        }

        private void BuildTime(PluginSettingNode node, Panel row, TimeFieldMode mode)
        {
            var field = new TimeField
            {
                Text = node.Text, Width = mode == TimeFieldMode.Ranges ? 420 : 160,
                HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 4, 0, 0),
                Mode = mode, AllowEmpty = !node.Required,
                Label = string.IsNullOrEmpty(node.Title) ? node.Name : node.Title,
            };
            if (mode == TimeFieldMode.Ranges)
            {
                field.AcceptsReturn = true;
                field.TextWrapping = TextWrapping.Wrap;
                field.MinHeight = 64;
                field.VerticalScrollBarVisibility = ScrollBarVisibility.Auto;
            }
            var hint = (TextBlock)null;
            void Refresh(bool normalize)
            {
                if (normalize && field.TryRead(out var normalized) && normalized.Length > 0 && normalized != field.Text)
                {
                    field.Text = normalized; // 触发的 TextChanged 会再进来一次，这里直接返回
                    return;
                }
                node.Touched = true;
                node.Text = field.Text;
                node.Unset = field.Text.Trim().Length == 0;
                SetHint(hint, field.TryRead(out _) ? null : field.ErrorText);
            }
            field.TextChanged += (_, _) =>
            {
                if (_building) return;
                Refresh(false);
            };
            field.LostFocus += (_, _) =>
            {
                if (!_building) Refresh(true);
            };
            row.Children.Add(field);
            hint = AddHint(row);
            SetHint(hint, PluginSettingFormats.Hint(
                mode == TimeFieldMode.Ranges ? PluginSettingFormat.Ranges : PluginSettingFormat.Time), bad: false);
            AddUnsetButton(node, row, () => { field.Text = ""; });
        }

        private void BuildArray(PluginSettingNode node, Panel row)
        {
            if (node.HasTable)
            {
                BuildTable(node, row);
                return;
            }
            var rows = new StackPanel();
            var hint = (TextBlock)null;
            void Report()
            {
                var count = node.ArrayTexts.Count;
                if (node.MinItems is int minimum && count < minimum)
                {
                    SetHint(hint, "至少要 " + minimum + " 项 · 当前 " + count);
                    return;
                }
                if (node.MaxItems is int maximum && count > maximum)
                {
                    SetHint(hint, "最多 " + maximum + " 项 · 当前 " + count);
                    return;
                }
                SetHint(hint, count == 0 ? null : "共 " + count + " 项", bad: false);
            }
            void Rebuild()
            {
                rows.Children.Clear();
                for (var index = 0; index < node.ArrayTexts.Count; index++)
                    rows.Children.Add(ArrayRow(node, index, Rebuild));
                Report();
            }
            var add = Ghost("添加一项", () => { });
            add.Click += (_, _) =>
            {
                if (node.MaxItems is int maximum && node.ArrayTexts.Count >= maximum)
                {
                    SetHint(hint, "最多 " + maximum + " 项");
                    return;
                }
                node.Touched = true;
                node.Unset = false;
                node.ArrayTexts.Add(DefaultItemText(node));
                Rebuild();
            };
            row.Children.Add(rows);
            row.Children.Add(add);
            hint = AddHint(row);
            AddUnsetButton(node, row, () =>
            {
                node.ArrayTexts.Clear();
                Rebuild();
            });
            Rebuild();
        }

        private FrameworkElement ArrayRow(PluginSettingNode node, int index, Action rebuild)
        {
            var host = Horizontal(new Thickness(0, 4, 0, 0));
            host.Children.Add(new TextBlock
            {
                Text = (index + 1).ToString(CultureInfo.InvariantCulture) + ".",
                Style = Res("Small"), VerticalAlignment = VerticalAlignment.Center, MinWidth = 22,
            });
            FrameworkElement editor;
            if (node.HasItemEnum)
            {
                var combo = new ComboBox { Width = 200, VerticalAlignment = VerticalAlignment.Center };
                foreach (var choice in node.ItemEnumValues)
                    combo.Items.Add(PluginMarket.SafeText(DisplayEnum(choice), 80));
                var position = -1;
                for (var candidate = 0; candidate < node.ItemEnumValues.Length; candidate++)
                    if (string.Equals(node.ItemEnumValues[candidate].GetRawText(), node.ArrayTexts[index], StringComparison.Ordinal))
                    {
                        position = candidate;
                        break;
                    }
                combo.SelectedIndex = position;
                combo.SelectionChanged += (_, _) =>
                {
                    if (_building || combo.SelectedIndex < 0) return;
                    node.Touched = true;
                    node.Unset = false;
                    node.ArrayTexts[index] = node.ItemEnumValues[combo.SelectedIndex].GetRawText();
                };
                editor = combo;
            }
            else if (node.ItemKind == PluginSettingKind.Boolean)
            {
                var check = new CheckBox
                {
                    Content = "启用", IsChecked = node.ArrayTexts[index] == "true",
                    VerticalAlignment = VerticalAlignment.Center,
                };
                check.Click += (_, _) =>
                {
                    if (_building) return;
                    node.Touched = true;
                    node.Unset = false;
                    node.ArrayTexts[index] = check.IsChecked == true ? "true" : "false";
                };
                editor = check;
            }
            else
            {
                var box = new TextBox { Text = node.ArrayTexts[index], Width = 320, Margin = new Thickness(0, 0, 8, 0) };
                box.TextChanged += (_, _) =>
                {
                    if (_building) return;
                    node.Touched = true;
                    node.Unset = false;
                    node.ArrayTexts[index] = box.Text;
                };
                editor = box;
            }
            host.Children.Add(editor);
            if (index > 0) host.Children.Add(Ghost("上移", () => { Swap(node.ArrayTexts, index, index - 1); rebuild(); }));
            if (index < node.ArrayTexts.Count - 1)
                host.Children.Add(Ghost("下移", () => { Swap(node.ArrayTexts, index, index + 1); rebuild(); }));
            host.Children.Add(Ghost("删除", () =>
            {
                node.Touched = true;
                node.ArrayTexts.RemoveAt(index);
                node.Unset = node.ArrayTexts.Count == 0;
                rebuild();
            }));
            return host;
        }

        private static string DefaultItemText(PluginSettingNode node)
        {
            if (node.HasItemEnum) return node.ItemEnumValues.Length > 0 ? node.ItemEnumValues[0].GetRawText() : "";
            return node.ItemKind == PluginSettingKind.Boolean ? "false" : "";
        }

        /// <summary>
        /// 表格：items 是一层对象时，一行就是一条记录，列顺序来自 items.properties。
        /// 单元格只收标量，所以这里不用管列宽编辑、合并单元格那些；想放图/嵌套那些仍然回退原始 JSON 编辑器。
        /// </summary>
        private void BuildTable(PluginSettingNode node, Panel row)
        {
            var rows = new StackPanel { Margin = new Thickness(0, 4, 0, 0) };
            var hint = (TextBlock)null;
            void Report()
            {
                var count = node.TableRows.Count;
                if (node.MinItems is int minimum && count < minimum)
                {
                    SetHint(hint, "至少要 " + minimum + " 行 · 当前 " + count);
                    return;
                }
                if (node.MaxItems is int maximum && count > maximum)
                {
                    SetHint(hint, "最多 " + maximum + " 行 · 当前 " + count);
                    return;
                }
                SetHint(hint, count == 0 ? null : "共 " + count + " 行", bad: false);
            }
            void Rebuild()
            {
                rows.Children.Clear();
                rows.Children.Add(TableHeader(node));
                for (var index = 0; index < node.TableRows.Count; index++)
                    rows.Children.Add(TableRow(node, index, Rebuild));
                Report();
            }
            var add = Ghost("添加一行", () => { });
            add.Click += (_, _) =>
            {
                if (node.MaxItems is int maximum && node.TableRows.Count >= maximum)
                {
                    SetHint(hint, "最多 " + maximum + " 行");
                    return;
                }
                node.Touched = true;
                node.Unset = false;
                var cells = new string[node.ItemColumns.Count];
                for (var index = 0; index < cells.Length; index++) cells[index] = DefaultCellText(node.ItemColumns[index]);
                node.TableRows.Add(cells);
                Rebuild();
            };
            row.Children.Add(rows);
            row.Children.Add(add);
            hint = AddHint(row);
            AddUnsetButton(node, row, () =>
            {
                node.TableRows.Clear();
                Rebuild();
            });
            Rebuild();
        }

        private StackPanel TableHeader(PluginSettingNode node)
        {
            var header = Horizontal(new Thickness(0, 0, 0, 4));
            foreach (var column in node.ItemColumns)
                header.Children.Add(new TextBlock
                {
                    Text = column.TitleOrName + (column.Required ? " *" : ""),
                    Style = Res("Small"), Width = CellWidth(column), Margin = new Thickness(0, 0, 6, 0),
                    TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center,
                });
            return header;
        }

        private FrameworkElement TableRow(PluginSettingNode node, int index, Action rebuild)
        {
            var host = Horizontal(new Thickness(0, 0, 0, 4));
            for (var cell = 0; cell < node.ItemColumns.Count; cell++)
            {
                var column = node.ItemColumns[cell];
                var position = cell;
                FrameworkElement editor;
                if (column.HasEnum)
                {
                    var combo = new ComboBox { Width = CellWidth(column), Margin = new Thickness(0, 0, 6, 0) };
                    foreach (var choice in column.EnumValues)
                        combo.Items.Add(PluginMarket.SafeText(DisplayEnum(choice), 40));
                    combo.SelectedIndex = EnumIndex(column.EnumValues, node.TableRows[index][position]);
                    combo.SelectionChanged += (_, _) =>
                    {
                        if (_building || combo.SelectedIndex < 0) return;
                        node.Touched = true;
                        node.Unset = false;
                        node.TableRows[index][position] = column.EnumValues[combo.SelectedIndex].GetRawText();
                    };
                    editor = combo;
                }
                else if (column.Kind == PluginSettingKind.Boolean)
                {
                    var check = new CheckBox
                    {
                        Content = "是", Width = CellWidth(column), VerticalAlignment = VerticalAlignment.Center,
                        Margin = new Thickness(0, 0, 6, 0), IsChecked = node.TableRows[index][position] == "true",
                    };
                    check.Click += (_, _) =>
                    {
                        if (_building) return;
                        node.Touched = true;
                        node.Unset = false;
                        node.TableRows[index][position] = check.IsChecked == true ? "true" : "false";
                    };
                    editor = check;
                }
                else
                {
                    var box = new TextBox
                    {
                        Text = node.TableRows[index][position], Width = CellWidth(column),
                        Margin = new Thickness(0, 0, 6, 0),
                        ToolTip = column.Kind == PluginSettingKind.String ? null : "数字",
                    };
                    box.TextChanged += (_, _) =>
                    {
                        if (_building) return;
                        node.Touched = true;
                        node.Unset = false;
                        node.TableRows[index][position] = box.Text;
                    };
                    editor = box;
                }
                host.Children.Add(editor);
            }
            if (index > 0)
                host.Children.Add(Ghost("上移", () => { SwapRows(node.TableRows, index, index - 1); rebuild(); }));
            if (index < node.TableRows.Count - 1)
                host.Children.Add(Ghost("下移", () => { SwapRows(node.TableRows, index, index + 1); rebuild(); }));
            host.Children.Add(Ghost("删除", () =>
            {
                node.Touched = true;
                node.TableRows.RemoveAt(index);
                node.Unset = node.TableRows.Count == 0;
                rebuild();
            }));
            return host;
        }

                private static double CellWidth(PluginSettingNode column) => column.Kind switch
        {
            PluginSettingKind.Boolean => 64,
            PluginSettingKind.Integer or PluginSettingKind.Number => 96,
            _ when column.HasEnum => 120,
            _ => 160,
        };

        private static string DefaultCellText(PluginSettingNode column)
        {
            if (column.HasEnum) return column.EnumValues.Length > 0 ? column.EnumValues[0].GetRawText() : "";
            return column.Kind == PluginSettingKind.Boolean ? "false" : "";
        }

        private static int EnumIndex(JsonElement[] values, string raw)
        {
            for (var index = 0; index < values.Length; index++)
                if (string.Equals(values[index].GetRawText(), raw, StringComparison.Ordinal)) return index;
            return -1;
        }

        private static void SwapRows(List<string[]> rows, int left, int right)
            => (rows[left], rows[right]) = (rows[right], rows[left]);

        private static void Swap(List<string> items, int left, int right)
            => (items[left], items[right]) = (items[right], items[left]);

        /// <summary>
        /// 有上下界的数字字段补一条滑块：轨道 + 当前值 + 仍可手输的精确数字框。
        ///
        /// 只认 schema 里已有的 minimum / maximum 两个关键字，所以不扩展包格式、不改共享注册表，
        /// 老版本插件（没写上下界）渲染出来和以前完全一样。
        /// 值仍然只从数字框进出：拖动把取整后的文本写进数字框，后面的校验、序列化、保存全走原路径。
        /// </summary>
        private TextBlock AddSlider(PluginSettingNode node, Panel parent, TextBox box, PluginSliderSpec spec)
        {
            var hasValue = spec.TryParse(node.Text, out var parsed);
            var readout = new TextBlock
            {
                Text = hasValue ? spec.Format(parsed) : "未设置",
                Style = Res("Small"), MinWidth = 64, VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(10, 0, 0, 0),
            };
            var slider = new Slider
            {
                Minimum = spec.Minimum, Maximum = spec.Maximum,
                // 方向键按 span/200 走，拖动本来就按小数位取整：不做轨道吸附，免得多数整数取不到。
                SmallChange = spec.Step, LargeChange = spec.Step * 10, TickFrequency = spec.Step,
                Width = 260, HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Center,
                ToolTip = "范围 " + spec.Format(spec.Minimum) + " – " + spec.Format(spec.Maximum)
                    + "；方向键按 " + spec.Format(spec.Step) + " 调，精确值仍可在数字框输入",
            };
            var style = TryFindResource("BudgetSlider") as Style;
            if (style != null) slider.Style = style;
            slider.Value = hasValue ? spec.Clamp(parsed) : spec.Minimum;
            var syncing = false;
            slider.ValueChanged += (_, e) =>
            {
                if (_building || syncing) return;
                var text = spec.Format(e.NewValue);
                readout.Text = text;
                syncing = true;
                // 写进数字框等于复用原有取值/取整/校验路径，滑块本身不持有第二份状态。
                box.Text = text;
                syncing = false;
            };
            box.TextChanged += (_, _) =>
            {
                if (spec.TryParse(box.Text, out var typed))
                {
                    readout.Text = spec.Format(typed);
                    syncing = true;
                    slider.Value = spec.Clamp(typed);
                    syncing = false;
                    return;
                }
                readout.Text = box.Text.Trim().Length == 0 ? "未设置" : "需要数字";
            };
            var host = new StackPanel
            {
                Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Left,
                Margin = new Thickness(0, 6, 0, 0),
            };
            host.Children.Add(slider);
            host.Children.Add(readout);
            // 精确值直接在滑块右侧改，不用再单开一行数字框。
            box.Width = 96;
            box.Margin = new Thickness(12, 0, 0, 0);
            box.VerticalAlignment = VerticalAlignment.Center;
            host.Children.Add(box);
            parent.Children.Add(host);
            return readout;
        }

        private void BuildEnum(PluginSettingNode node, Panel parent, int depth)
        {
            // 选项不多时用单选按钮：下拉要点两下、也看不出全部候选；多了再退回下拉。
            if (node.EnumValues.Length <= 4)
            {
                var host = new WrapPanel { Margin = new Thickness(0, 4, 0, 0) };
                var group = "plugin-enum-" + Guid.NewGuid().ToString("N");
                if (!node.Required)
                    host.Children.Add(EnumRadio(node, "（未设置）", group, node.EnumIndex < 0, () =>
                    {
                        node.Unset = true;
                        node.EnumIndex = -1;
                    }));
                for (var index = 0; index < node.EnumValues.Length; index++)
                {
                    var position = index;
                    host.Children.Add(EnumRadio(node,
                        PluginMarket.SafeText(DisplayEnum(node.EnumValues[index]), 80), group,
                        node.EnumIndex == index, () =>
                        {
                            node.Unset = false;
                            node.EnumIndex = position;
                        }));
                }
                parent.Children.Add(host);
                return;
            }
            var combo = new ComboBox { Width = 260, HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 4, 0, 0) };
            if (!node.Required) combo.Items.Add("（未设置）");
            foreach (var value in node.EnumValues)
                combo.Items.Add(PluginMarket.SafeText(DisplayEnum(value), 80));
            var offset = node.Required ? 0 : 1;
            var selected = node.EnumIndex >= 0 ? node.EnumIndex + offset : -1;
            combo.SelectedIndex = selected >= 0 ? selected : (node.Required ? -1 : 0);
            combo.SelectionChanged += (_, _) =>
            {
                if (_building) return;
                node.Touched = true;
                var index = combo.SelectedIndex;
                if (!node.Required && index == 0)
                {
                    node.Unset = true;
                    node.EnumIndex = -1;
                    return;
                }
                var valueIndex = index - offset;
                node.Unset = false;
                node.EnumIndex = valueIndex >= 0 && valueIndex < node.EnumValues.Length ? valueIndex : -1;
            };
            parent.Children.Add(combo);
        }

        private RadioButton EnumRadio(PluginSettingNode node, string text, string group, bool selected, Action apply)
        {
            var radio = new RadioButton
            {
                Content = text, GroupName = group, IsChecked = selected,
                Margin = new Thickness(0, 0, 16, 4), VerticalContentAlignment = VerticalAlignment.Center,
            };
            radio.Checked += (_, _) =>
            {
                if (_building) return;
                node.Touched = true;
                apply();
            };
            return radio;
        }

        private void AddUnsetButton(PluginSettingNode node, Panel parent, Action clear)
        {
            if (node.Required) return;
            var button = new Button
            {
                Content = "清除（未设置）", Style = Res("Ghost"),
                Margin = new Thickness(0, 4, 0, 0), HorizontalAlignment = HorizontalAlignment.Left,
                ToolTip = "保存后这一项会回到「未设置」，不会写成空串或 0。",
            };
            button.Click += (_, _) =>
            {
                _building = true;
                node.Touched = true;
                node.Unset = true;
                clear();
                _building = false;
                ShowStatus("保存后这一项将回到「未设置」。");
            };
            // 已经给这个字段加了提示行时，清除按钮并到同一行，别为它单开一行。
            if (_hintHost != null && ReferenceEquals(_hintHostNode, node))
            {
                button.Padding = new Thickness(8, 2, 8, 2);
                button.Margin = new Thickness(12, 0, 0, 0);
                button.MinHeight = 0;
                _hintHost.Children.Add(button);
                _hintHost = null;
                _hintHostNode = null;
                return;
            }
            parent.Children.Add(button);
        }

        private async Task SaveAsync(Button button)
        {
            try
            {
                var json = _document.Serialize(out var errors);
                if (errors.Count > 0)
                {
                    ShowStatus("无法保存：" + errors[0]);
                    return;
                }
                button.IsEnabled = false;
                var message = await _save(json.ToJsonString());
                ShowStatus(string.IsNullOrWhiteSpace(message) ? "设置已保存。" : message);
            }
            catch (Exception ex)
            {
                ShowStatus("保存失败：" + ex.Message);
            }
            finally
            {
                button.IsEnabled = true;
            }
        }

        private void AddRunBlock()
        {
            Children.Add(new TextBlock { Text = "手动运行", Style = Res("H2"), Margin = new Thickness(0, 16, 0, 0) });
            Children.Add(Small("复用原有 tool.run@1 手动入口：需要内核已启动、插件总开关与插件授权均已就绪。"));
            var input = new TextBox
            {
                Text = "{}", AcceptsReturn = true, MinHeight = 70, TextWrapping = TextWrapping.Wrap,
                Margin = new Thickness(0, 6, 0, 0),
            };
            var result = new TextBox
            {
                IsReadOnly = true, AcceptsReturn = true, MinHeight = 100, TextWrapping = TextWrapping.Wrap,
                Margin = new Thickness(0, 6, 0, 0), VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            };
            Children.Add(input);
            var actions = new WrapPanel { Margin = new Thickness(0, 6, 0, 0) };
            var run = new Button { Content = "运行一次", Style = Res("Primary") };
            run.Click += async (_, _) =>
            {
                try
                {
                    run.IsEnabled = false;
                    result.Text = await _run(input.Text);
                    ShowStatus("运行完成");
                }
                catch (Exception ex)
                {
                    ShowStatus("运行失败：" + ex.Message);
                }
                finally
                {
                    run.IsEnabled = true;
                }
            };
            actions.Children.Add(run);
            Children.Add(actions);
            Children.Add(result);
        }

        private void ShowStatus(string text)
        {
            if (_status != null) _status.Text = text ?? "";
        }

        private static string Label(PluginSettingNode node, int titleLimit) =>
            PluginMarket.SafeText(string.IsNullOrEmpty(node.Title) ? node.Name : node.Title, titleLimit)
            + (node.Required ? "（必填）" : "");

        private static string DisplayEnum(JsonElement value) => value.ValueKind switch
        {
            JsonValueKind.String => value.GetString() ?? "",
            JsonValueKind.True => "true",
            JsonValueKind.False => "false",
            _ => value.GetRawText(),
        };

        private Style Res(string key) => TryFindResource(key) as Style;

        private TextBlock Small(string text) => new()
        {
            Text = text, Style = Res("Small"), TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, 6, 0, 0),
        };

        /// <summary>字段下方的即时提示行：默认用警告色，正常态（计数/范围说明）由 SetHint 换成次要色。</summary>
        private TextBlock AddHint(Panel row)
        {
            var hint = new TextBlock
            {
                Style = Res("Small"), TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center,
            };
            hint.SetResourceReference(TextBlock.ForegroundProperty, "Bad");
            var host = new WrapPanel { Margin = new Thickness(0, 2, 0, 0) };
            host.Children.Add(hint);
            row.Children.Add(host);
            _hintHost = host;
            _hintHostNode = _currentNode;
            return hint;
        }

        private static void SetHint(TextBlock hint, string text, bool bad = true)
        {
            hint.Text = text ?? "";
            hint.SetResourceReference(TextBlock.ForegroundProperty, bad ? "Bad" : "Muted");
        }

        private Button Ghost(string text, Action click)
        {
            var button = new Button
            {
                Content = text, Style = Res("Ghost"), Margin = new Thickness(0, 0, 8, 0),
                HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Center,
            };
            button.Click += (_, _) => click();
            return button;
        }

        private static StackPanel Horizontal(Thickness margin) => new()
        {
            Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Left, Margin = margin,
        };

        private static int CountText(string text) => (text ?? "").EnumerateRunes().Count();

        /// <summary>按 Unicode 文本元素截断：按 char 截会把 emoji 劈成半个代理项。</summary>
        private static string TruncateText(string text, int limit)
        {
            var builder = new System.Text.StringBuilder();
            var count = 0;
            foreach (var rune in (text ?? "").EnumerateRunes())
            {
                if (count++ >= limit) break;
                builder.Append(rune.ToString());
            }
            return builder.ToString();
        }

        private static Color ParseHexColor(string hex) => Color.FromRgb(
            Convert.ToByte(hex.Substring(1, 2), 16),
            Convert.ToByte(hex.Substring(3, 2), 16),
            Convert.ToByte(hex.Substring(5, 2), 16));

        /// <summary>schema 里有没有某个 format 的字段：用来在面板顶部给一次性的隐私提示。</summary>
        private static bool HasFormat(PluginSettingNode node, PluginSettingFormat format)
        {
            if (node.Kind == PluginSettingKind.String && node.Format == format) return true;
            return node.Children.Any(child => HasFormat(child, format));
        }
    }

    internal enum PluginSettingKind { Object, String, Integer, Number, Boolean, Array }

    /// <summary>
    /// 宿主 settingsSchema 策略：直接复用嵌入的共享注册表（WhaleLauncher.PluginProtocolRegistry.json），
    /// 不在启动器里另抄一份 supportedKeywords / allowedTypes / maxDepth。
    /// </summary>
    internal sealed class PluginSchemaPolicy
    {
        internal HashSet<string> Keywords { get; } = new(StringComparer.Ordinal);
        internal HashSet<string> Types { get; } = new(StringComparer.Ordinal);
        internal HashSet<string> Formats { get; } = new(StringComparer.Ordinal);
        internal Dictionary<string, int> AnnotationLimits { get; } = new(StringComparer.Ordinal);
        internal List<(int Low, int High)> ForbiddenRanges { get; } = new();
        internal int MaxDepth { get; private set; }

        internal static bool TryCreate(JsonElement policy, out PluginSchemaPolicy result, out string reason)
        {
            result = null;
            reason = null;
            if (policy.ValueKind != JsonValueKind.Object
                || !policy.TryGetProperty("supportedKeywords", out var keywords) || keywords.ValueKind != JsonValueKind.Array
                || !policy.TryGetProperty("allowedTypes", out var types) || types.ValueKind != JsonValueKind.Array
                || !policy.TryGetProperty("formats", out var formats) || formats.ValueKind != JsonValueKind.Array
                || !policy.TryGetProperty("maxDepth", out var depth) || depth.ValueKind != JsonValueKind.Number
                || !depth.TryGetInt32(out var max) || max < 1
                || !policy.TryGetProperty("annotations", out var annotations) || annotations.ValueKind != JsonValueKind.Object
                || !annotations.TryGetProperty("forbiddenRanges", out var forbidden) || forbidden.ValueKind != JsonValueKind.Array)
            {
                reason = "宿主 settingsSchema 策略不可用";
                return false;
            }
            var value = new PluginSchemaPolicy { MaxDepth = max };
            foreach (var item in keywords.EnumerateArray())
                if (item.ValueKind == JsonValueKind.String) value.Keywords.Add(item.GetString());
            foreach (var item in types.EnumerateArray())
                if (item.ValueKind == JsonValueKind.String) value.Types.Add(item.GetString());
            foreach (var item in formats.EnumerateArray())
                if (item.ValueKind == JsonValueKind.String) value.Formats.Add(item.GetString());
            foreach (var name in new[] { "title", "description" })
            {
                if (!annotations.TryGetProperty(name, out var limit) || limit.ValueKind != JsonValueKind.Number
                    || !limit.TryGetInt32(out var bound) || bound < 0)
                {
                    reason = "宿主 settingsSchema 注解策略不可用";
                    return false;
                }
                value.AnnotationLimits[name] = bound;
            }
            foreach (var range in forbidden.EnumerateArray())
            {
                if (range.ValueKind != JsonValueKind.Array || range.GetArrayLength() != 2
                    || !range[0].TryGetInt32(out var low) || !range[1].TryGetInt32(out var high) || low > high)
                {
                    reason = "宿主 settingsSchema 注解策略不可用";
                    return false;
                }
                value.ForbiddenRanges.Add((low, high));
            }
            if (value.Keywords.Count == 0 || value.Types.Count == 0 || value.Formats.Count == 0)
            {
                reason = "宿主 settingsSchema 策略不可用";
                return false;
            }
            result = value;
            return true;
        }

        /// <summary>null = 可展示；与 Node / CLI / 安装校验同一策略。</summary>
        internal string AnnotationProblem(string name, string text)
        {
            if (!AnnotationLimits.TryGetValue(name, out var limit)) return name + " 注解策略不可用";
            if (name == "title" && string.IsNullOrWhiteSpace(text)) return "title 不能为空";
            var count = 0;
            foreach (var rune in text.EnumerateRunes())
            {
                count++;
                if (ForbiddenRanges.Any(range => rune.Value >= range.Low && rune.Value <= range.High))
                    return name + " 不能包含控制字符";
            }
            return count > limit ? name + " 不能超过 " + limit + " 个字符" : null;
        }
    }

    /// <summary>
    /// settingsSchema 驱动的纯数据模型（不含 WPF，便于单独验证）：
    /// 解析既有设置 + schema，记录控件状态，序列化时只改用户动过的字段。
    /// 未知但允许的字段从原始 JSON 深拷贝保留；缺失与空值分离。
    /// </summary>
    internal sealed class PluginSettingsDocument
    {
        private readonly JsonObject _source;
        private readonly JsonElement _schema;
        private readonly PluginSchemaPolicy _policy;

        internal PluginSettingNode Root { get; }
        internal int TitleLimit => _policy.AnnotationLimits["title"];
        internal int DescriptionLimit => _policy.AnnotationLimits["description"];

        private PluginSettingsDocument(JsonObject source, JsonElement schema, PluginSchemaPolicy policy, PluginSettingNode root)
        {
            _source = source;
            _schema = schema;
            _policy = policy;
            Root = root;
        }

        /// <summary>复用 csproj 已嵌入的共享注册表，不另抄 settingsSchema 策略。</summary>
        internal static bool TryParse(JsonElement schema, string settingsJson,
            out PluginSettingsDocument document, out string reason)
        {
            document = null;
            if (!TryLoadPolicy(out var policy, out reason)) return false;
            return TryParse(schema, settingsJson, policy, out document, out reason);
        }

        private static bool TryLoadPolicy(out PluginSchemaPolicy policy, out string reason)
        {
            policy = null;
            reason = null;
            try
            {
                using var stream = typeof(PluginSettingsDocument).Assembly
                    .GetManifestResourceStream("WhaleLauncher.PluginProtocolRegistry.json");
                if (stream == null) { reason = "缺少共享插件协议注册表"; return false; }
                using var registry = JsonDocument.Parse(stream);
                if (!registry.RootElement.TryGetProperty("settingsSchema", out var settingsSchema))
                {
                    reason = "共享注册表缺少 settingsSchema 策略";
                    return false;
                }
                return PluginSchemaPolicy.TryCreate(settingsSchema, out policy, out reason);
            }
            catch (Exception ex) when (ex is IOException or JsonException)
            {
                reason = "读取共享插件协议注册表失败";
                return false;
            }
        }

        internal static bool TryParse(JsonElement schema, string settingsJson, PluginSchemaPolicy policy,
            out PluginSettingsDocument document, out string reason)
        {
            document = null;
            reason = null;
            if (policy == null)
            {
                reason = "宿主 settingsSchema 策略不可用";
                return false;
            }
            if (schema.ValueKind != JsonValueKind.Object || Text(schema, "type") != "object")
            {
                reason = "settingsSchema 根节点必须是 object";
                return false;
            }
            if (!Supported(schema, policy, 0))
            {
                reason = "settingsSchema 含有面板不支持的写法";
                return false;
            }
            JsonObject source;
            try
            {
                using var parsed = JsonDocument.Parse(string.IsNullOrWhiteSpace(settingsJson) ? "{}" : settingsJson);
                if (parsed.RootElement.ValueKind != JsonValueKind.Object)
                {
                    reason = "当前设置不是 JSON 对象";
                    return false;
                }
                source = JsonNode.Parse(parsed.RootElement.GetRawText()) as JsonObject;
            }
            catch (JsonException)
            {
                reason = "当前设置不是合法 JSON";
                return false;
            }
            if (source == null)
            {
                reason = "当前设置不是 JSON 对象";
                return false;
            }

            var root = new PluginSettingNode
            {
                Name = "", Label = "", Kind = PluginSettingKind.Object, Required = true,
                Current = source.DeepClone(), Path = "",
                Title = Text(schema, "title") ?? "", Description = Text(schema, "description") ?? "",
            };
            if (schema.TryGetProperty("properties", out var properties))
            {
                var required = RequiredNames(schema);
                foreach (var field in properties.EnumerateObject())
                    root.Children.Add(BuildNode(field.Name, field.Value, source, required.Contains(field.Name), 1, field.Name));
            }
            // 现有设置不符合 schema 时不在面板里猜默认值，直接让调用方回退原始编辑器。
            var errors = new List<string>();
            Validate(schema, source, "", errors, 0, policy);
            if (errors.Count > 0)
            {
                reason = "当前设置不符合插件 schema：" + errors[0];
                return false;
            }
            document = new PluginSettingsDocument(source, schema, policy, root);
            return true;
        }

        private static PluginSettingNode BuildNode(string name, JsonElement schema, JsonObject parent,
            bool required, int depth, string path)
        {
            var kind = KindOf(Text(schema, "type"));
            var node = new PluginSettingNode
            {
                Name = name, Label = name, Kind = kind, Required = required, Path = path,
                Title = Text(schema, "title") ?? "", Description = Text(schema, "description") ?? "",
            };
            JsonNode existing = null;
            if (parent != null) parent.TryGetPropertyValue(name, out existing);
            node.Current = existing?.DeepClone();
            if (kind == PluginSettingKind.Object)
            {
                var childParent = node.Current as JsonObject;
                if (schema.TryGetProperty("properties", out var properties))
                {
                    var requiredNames = RequiredNames(schema);
                    foreach (var field in properties.EnumerateObject())
                        node.Children.Add(BuildNode(field.Name, field.Value, childParent, requiredNames.Contains(field.Name),
                            depth + 1, path + "." + field.Name));
                }
            }
            else if (schema.TryGetProperty("enum", out var choices))
            {
                node.EnumValues = choices.EnumerateArray().Select(item => item.Clone()).ToArray();
            }
            if (kind is PluginSettingKind.Integer or PluginSettingKind.Number)
            {
                // Supported() 已经保证 minimum / maximum / step 只在数字字段上、且是有限正数，这里只取值。
                if (schema.TryGetProperty("minimum", out var lower) && lower.ValueKind == JsonValueKind.Number)
                    node.Minimum = lower.GetDouble();
                if (schema.TryGetProperty("maximum", out var upper) && upper.ValueKind == JsonValueKind.Number)
                    node.Maximum = upper.GetDouble();
                if (schema.TryGetProperty("step", out var step) && step.ValueKind == JsonValueKind.Number)
                    node.Step = step.GetDouble();
            }
            else if (kind == PluginSettingKind.String)
            {
                if (schema.TryGetProperty("format", out var format) && format.ValueKind == JsonValueKind.String
                    && PluginSettingFormats.TryParse(format.GetString(), out var parsed)) node.Format = parsed;
                if (schema.TryGetProperty("minLength", out var minLength) && minLength.TryGetInt32(out var minLengthValue))
                    node.MinLength = minLengthValue;
                if (schema.TryGetProperty("maxLength", out var maxLength) && maxLength.TryGetInt32(out var maxLengthValue))
                    node.MaxLength = maxLengthValue;
            }
            else if (kind == PluginSettingKind.Array)
            {
                if (schema.TryGetProperty("minItems", out var minItems) && minItems.TryGetInt32(out var minItemsValue))
                    node.MinItems = minItemsValue;
                if (schema.TryGetProperty("maxItems", out var maxItems) && maxItems.TryGetInt32(out var maxItemsValue))
                    node.MaxItems = maxItemsValue;
                if (schema.TryGetProperty("items", out var itemSchema))
                {
                    node.ItemKind = KindOf(Text(itemSchema, "type"));
                    if (node.ItemKind == PluginSettingKind.Object)
                    {
                        // 表格：一行就是 items 里的一个对象，列 = items.properties 的顺序。
                        var requiredCells = RequiredNames(itemSchema);
                        if (itemSchema.TryGetProperty("properties", out var cells) && cells.ValueKind == JsonValueKind.Object)
                            foreach (var cell in cells.EnumerateObject())
                                node.ItemColumns.Add(BuildNode(cell.Name, cell.Value, null,
                                    requiredCells.Contains(cell.Name), depth + 2, path + "[]." + cell.Name));
                    }
                    else if (itemSchema.TryGetProperty("enum", out var itemChoices))
                    {
                        node.ItemEnumValues = itemChoices.EnumerateArray().Select(item => item.Clone()).ToArray();
                    }
                }
            }
            InitState(node);
            return node;
        }

        private static void InitState(PluginSettingNode node)
        {
            node.Text = "";
            node.BooleanValue = null;
            node.EnumIndex = -1;
            if (node.Kind == PluginSettingKind.Array)
            {
                // 数组的每一项只是「一行」，值统一等到序列化时再按 items 类型转回 JSON。
                if (node.Current is JsonArray array)
                {
                    if (node.HasTable)
                        foreach (var item in array) node.TableRows.Add(TableRowText(node, item));
                    else
                        foreach (var item in array) node.ArrayTexts.Add(ItemText(node, item));
                }
                return;
            }
            if (node.Current is not JsonValue value) return;
            switch (node.Kind)
            {
                case PluginSettingKind.String:
                    if (value.TryGetValue<string>(out var text)) node.Text = text;
                    break;
                case PluginSettingKind.Integer:
                case PluginSettingKind.Number:
                    node.Text = value.ToJsonString();
                    break;
                case PluginSettingKind.Boolean:
                    if (value.TryGetValue<bool>(out var flag)) node.BooleanValue = flag;
                    break;
            }
            if (node.HasEnum)
            {
                for (var index = 0; index < node.EnumValues.Length; index++)
                    if (JsonNode.DeepEquals(node.Current, JsonNode.Parse(node.EnumValues[index].GetRawText())))
                    {
                        node.EnumIndex = index;
                        break;
                    }
            }
        }

        /// <summary>数组一项在界面上的文本；枚举项保留原始 JSON 文本，保存时按同一份枚举还原。</summary>
        private static string ItemText(PluginSettingNode node, JsonNode item)
        {
            if (node.HasItemEnum) return item?.ToJsonString() ?? "";
            return node.ItemKind switch
            {
                PluginSettingKind.Boolean => item is JsonValue flag && flag.TryGetValue<bool>(out var state) && state ? "true" : "false",
                PluginSettingKind.String => item is JsonValue text && text.TryGetValue<string>(out var rendered) ? rendered : "",
                _ => item?.ToJsonString() ?? "",
            };
        }

        /// <summary>表格一行的界面文本，按列顺序对齐；缺的列留空，由 required 在保存时判。</summary>
        private static string[] TableRowText(PluginSettingNode node, JsonNode item)
        {
            var cells = new string[node.ItemColumns.Count];
            for (var index = 0; index < node.ItemColumns.Count; index++)
            {
                var column = node.ItemColumns[index];
                cells[index] = item is JsonObject row && row.TryGetPropertyValue(column.Name, out var cell)
                    ? CellText(column, cell)
                    : "";
            }
            return cells;
        }

        private static string CellText(PluginSettingNode column, JsonNode cell) => column.Kind switch
        {
            PluginSettingKind.Boolean => cell is JsonValue flag && flag.TryGetValue<bool>(out var state) && state ? "true" : "false",
            PluginSettingKind.String when column.HasEnum => cell?.ToJsonString() ?? "",
            PluginSettingKind.String => cell is JsonValue text && text.TryGetValue<string>(out var rendered) ? rendered : "",
            _ => cell?.ToJsonString() ?? "",
        };

        /// <summary>把一行文本按 items 的类型转回 JSON；失败时给出可读原因，不静默丢项。</summary>
        internal static bool TryItemValue(PluginSettingNode node, string text, out JsonNode value, out string error)
            => TryScalarText(node.ItemKind, node.ItemEnumValues, text, out value, out error);

        /// <summary>表格单元格：列是标量节点，复用同一套文本转 JSON 规则。</summary>
        internal static bool TryCellValue(PluginSettingNode column, string text, out JsonNode value, out string error)
            => TryScalarText(column.Kind, column.EnumValues, text, out value, out error);

        private static bool TryScalarText(PluginSettingKind kind, JsonElement[] enumValues, string text,
            out JsonNode value, out string error)
        {
            value = null;
            error = null;
            var raw = (text ?? "").Trim();
            if (enumValues.Length > 0)
            {
                foreach (var choice in enumValues)
                {
                    try
                    {
                        if (JsonNode.DeepEquals(JsonNode.Parse(choice.GetRawText()), JsonNode.Parse(raw)))
                        {
                            value = JsonNode.Parse(raw);
                            return true;
                        }
                    }
                    catch (JsonException)
                    {
                        error = "不是合法 JSON";
                        return false;
                    }
                }
                error = "不是可选值";
                return false;
            }
            switch (kind)
            {
                case PluginSettingKind.Boolean:
                    if (raw is "true" or "false")
                    {
                        value = JsonValue.Create(raw == "true");
                        return true;
                    }
                    error = "需要 true 或 false";
                    return false;
                case PluginSettingKind.Integer:
                    if (long.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var integer))
                    {
                        value = JsonValue.Create(integer);
                        return true;
                    }
                    error = "需要整数";
                    return false;
                case PluginSettingKind.Number:
                    if (double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var number)
                        && double.IsFinite(number))
                    {
                        value = JsonValue.Create(number);
                        return true;
                    }
                    error = "需要数字";
                    return false;
                default:
                    if (raw.Length == 0)
                    {
                        error = "不能为空";
                        return false;
                    }
                    value = JsonValue.Create(raw);
                    return true;
            }
        }

        /// <summary>用户改动后的设置 JSON；错误通过 errors 返回，不静默改值。</summary>
        internal JsonObject Serialize(out List<string> errors)
        {
            errors = new List<string>();
            var result = (JsonObject)_source.DeepClone();
            ApplyObject(Root, result, errors);
            if (errors.Count == 0) Validate(_schema, result, "", errors, 0, _policy);
            return result;
        }

        private static void ApplyObject(PluginSettingNode node, JsonObject target, List<string> errors)
        {
            foreach (var child in node.Children)
            {
                if (child.Kind == PluginSettingKind.Object)
                {
                    var existing = target[child.Name] as JsonObject;
                    var copy = existing?.DeepClone() as JsonObject ?? new JsonObject();
                    ApplyObject(child, copy, errors);
                    if (copy.Count > 0 || existing != null) target[child.Name] = copy;
                    continue;
                }
                if (!child.Touched) continue;
                if (child.Unset)
                {
                    target.Remove(child.Name);
                    continue;
                }
                if (!TryValue(child, out var value, errors)) continue;
                target[child.Name] = value;
            }
        }

        private static bool TryValue(PluginSettingNode node, out JsonNode value, List<string> errors)
        {
            value = null;
            switch (node.Kind)
            {
                case PluginSettingKind.String:
                    if (node.HasEnum)
                    {
                        if (node.EnumIndex < 0 || node.EnumIndex >= node.EnumValues.Length)
                        {
                            errors.Add(node.Path + "：请选择一个枚举值");
                            return false;
                        }
                        value = JsonNode.Parse(node.EnumValues[node.EnumIndex].GetRawText());
                        return true;
                    }
                    // 带 format 的字符串在保存时归一化：9:00 → 09:00、#a1b2c3 → #A1B2C3，
                    // 这样运行时拿到的永远是同一种写法，不必各个插件自己容错。
                    if (node.Format == PluginSettingFormat.Time)
                    {
                        if (!PluginSettingFormats.TryNormalizeClock(node.Text, out var clock))
                        {
                            errors.Add(node.Path + "：时间要填 24 小时制，如 23:00");
                            return false;
                        }
                        value = JsonValue.Create(clock);
                        return true;
                    }
                    if (node.Format == PluginSettingFormat.Ranges)
                    {
                        if (!PluginSettingFormats.TryNormalizeRanges(node.Text, out var ranges))
                        {
                            errors.Add(node.Path + "：时段要填 09:00-12:00，每行一个");
                            return false;
                        }
                        value = JsonValue.Create(ranges);
                        return true;
                    }
                    if (node.Format == PluginSettingFormat.Color)
                    {
                        if (!PluginSettingFormats.TryNormalizeColor(node.Text, out var color))
                        {
                            errors.Add(node.Path + "：颜色需为 #RRGGBB");
                            return false;
                        }
                        value = JsonValue.Create(color);
                        return true;
                    }
                    value = JsonValue.Create(node.Text ?? "");
                    return true;
                case PluginSettingKind.Integer:
                {
                    if (!long.TryParse(node.Text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var number))
                    {
                        errors.Add(node.Path + "：需要整数");
                        return false;
                    }
                    value = JsonValue.Create(number);
                    return true;
                }
                case PluginSettingKind.Number:
                {
                    if (!double.TryParse(node.Text, NumberStyles.Float, CultureInfo.InvariantCulture, out var number)
                        || !double.IsFinite(number))
                    {
                        errors.Add(node.Path + "：需要数字");
                        return false;
                    }
                    value = JsonValue.Create(number);
                    return true;
                }
                case PluginSettingKind.Boolean:
                    if (node.BooleanValue is not bool flag)
                    {
                        errors.Add(node.Path + "：需要 true 或 false");
                        return false;
                    }
                    value = JsonValue.Create(flag);
                    return true;
                case PluginSettingKind.Array:
                {
                    var array = new JsonArray();
                    if (node.HasTable)
                    {
                        for (var index = 0; index < node.TableRows.Count; index++)
                        {
                            var row = new JsonObject();
                            for (var cell = 0; cell < node.ItemColumns.Count; cell++)
                            {
                                var column = node.ItemColumns[cell];
                                var text = node.TableRows[index][cell];
                                if (text.Trim().Length == 0)
                                {
                                    // 可选列留空 = 这一格不写；必填列的空值交给 schema 校验报错。
                                    if (!column.Required) continue;
                                }
                                if (!TryCellValue(column, text, out var cellValue, out var error))
                                {
                                    errors.Add(node.Path + " 第 " + (index + 1) + " 行「" + column.TitleOrName + "」：" + error);
                                    return false;
                                }
                                row[column.Name] = cellValue;
                            }
                            array.Add(row);
                        }
                        value = array;
                        return true;
                    }
                    for (var index = 0; index < node.ArrayTexts.Count; index++)
                    {
                        if (!TryItemValue(node, node.ArrayTexts[index], out var item, out var error))
                        {
                            errors.Add(node.Path + " 第 " + (index + 1) + " 项：" + error);
                            return false;
                        }
                        array.Add(item);
                    }
                    value = array;
                    return true;
                }
                default:
                    errors.Add(node.Path + "：不支持的类型");
                    return false;
            }
        }

        private static void Validate(JsonElement schema, JsonNode value, string path, List<string> errors, int depth, PluginSchemaPolicy policy)
        {
            if (depth > policy.MaxDepth)
            {
                errors.Add(path + "：层级过深");
                return;
            }
            var type = Text(schema, "type");
            if (!MatchesType(value, type))
            {
                errors.Add(Label(path) + "：类型应为 " + type);
                return;
            }
            if (schema.TryGetProperty("enum", out var choices)
                && !choices.EnumerateArray().Any(item => JsonNode.DeepEquals(value, JsonNode.Parse(item.GetRawText()))))
            {
                errors.Add(Label(path) + "：不在可选值内");
                return;
            }
            if (type == "object")
            {
                var obj = value as JsonObject;
                if (obj == null) return;
                var properties = schema.TryGetProperty("properties", out var props) ? props : default;
                var known = new HashSet<string>(StringComparer.Ordinal);
                if (properties.ValueKind == JsonValueKind.Object)
                {
                    foreach (var field in properties.EnumerateObject())
                    {
                        known.Add(field.Name);
                        if (obj.TryGetPropertyValue(field.Name, out var child))
                            Validate(field.Value, child, path + "." + field.Name, errors, depth + 1, policy);
                        else if (RequiredNames(schema).Contains(field.Name))
                            errors.Add(Label(path + "." + field.Name) + "：必填项缺失");
                    }
                }
                var allowExtra = !schema.TryGetProperty("additionalProperties", out var additional)
                    || additional.ValueKind != JsonValueKind.False;
                if (!allowExtra)
                    foreach (var field in obj)
                        if (!known.Contains(field.Key)) errors.Add(Label(path + "." + field.Key) + "：schema 不允许该字段");
                return;
            }
            if (type == "array")
            {
                if (value is not JsonArray array) return;
                if (schema.TryGetProperty("minItems", out var minItems) && array.Count < minItems.GetInt32())
                    errors.Add(Label(path) + "：至少要 " + minItems.GetInt32() + " 项");
                if (schema.TryGetProperty("maxItems", out var maxItems) && array.Count > maxItems.GetInt32())
                    errors.Add(Label(path) + "：最多 " + maxItems.GetInt32() + " 项");
                if (schema.TryGetProperty("items", out var items))
                    for (var index = 0; index < array.Count; index++)
                        Validate(items, array[index], path + "[" + (index + 1) + "]", errors, depth + 1, policy);
                return;
            }
            if (type == "string")
            {
                var text = value is JsonValue json && json.TryGetValue<string>(out var stringValue) ? stringValue : null;
                if (text == null) return;
                var length = text.EnumerateRunes().Count();
                if (schema.TryGetProperty("minLength", out var min) && length < min.GetInt32())
                    errors.Add(Label(path) + "：长度不足 " + min.GetInt32());
                if (schema.TryGetProperty("maxLength", out var max) && length > max.GetInt32())
                    errors.Add(Label(path) + "：长度超过 " + max.GetInt32());
                // 颜色只认 #RRGGBB：调色窗和主题色都是这个格式，放开别的写法会让两处解析分叉。
                if (Text(schema, "format") == "color" && !PluginSettingFormats.TryNormalizeColor(text, out _))
                    errors.Add(Label(path) + "：颜色需为 #RRGGBB");
                return;
            }
            if (type is "integer" or "number")
            {
                if (value is not JsonValue number || !number.TryGetValue<double>(out var parsed)) return;
                if (type == "integer")
                {
                    if (!number.TryGetValue<long>(out var integer))
                    {
                        errors.Add(Label(path) + "：需要整数");
                        return;
                    }
                    if (schema.TryGetProperty("minimum", out var min) && integer < min.GetDouble())
                        errors.Add(Label(path) + "：小于最小值 " + min.GetDouble().ToString(CultureInfo.InvariantCulture));
                    if (schema.TryGetProperty("maximum", out var max) && integer > max.GetDouble())
                        errors.Add(Label(path) + "：大于最大值 " + max.GetDouble().ToString(CultureInfo.InvariantCulture));
                }
                else
                {
                    if (schema.TryGetProperty("minimum", out var numberMin) && parsed < numberMin.GetDouble())
                        errors.Add(Label(path) + "：小于最小值 " + numberMin.GetDouble().ToString(CultureInfo.InvariantCulture));
                    if (schema.TryGetProperty("maximum", out var numberMax) && parsed > numberMax.GetDouble())
                        errors.Add(Label(path) + "：大于最大值 " + numberMax.GetDouble().ToString(CultureInfo.InvariantCulture));
                }
            }
        }

        private static bool Supported(JsonElement schema, PluginSchemaPolicy policy, int depth)
        {
            if (depth > policy.MaxDepth || schema.ValueKind != JsonValueKind.Object) return false;
            if (schema.EnumerateObject().Any(field => !policy.Keywords.Contains(field.Name))) return false;
            if (!schema.TryGetProperty("type", out var type) || type.ValueKind != JsonValueKind.String
                || !policy.Types.Contains(type.GetString())) return false;
            var kind = type.GetString();
            // 这里是渲染器自身能力：宿主以后登记了表格（array of object）等形态，本面板也只会回退原始编辑器。
            if (kind is not ("object" or "string" or "integer" or "number" or "boolean" or "array")) return false;
            foreach (var name in new[] { "title", "description" })
                if (schema.TryGetProperty(name, out var annotation))
                {
                    if (annotation.ValueKind != JsonValueKind.String) return false;
                    if (policy.AnnotationProblem(name, annotation.GetString() ?? "") != null) return false;
                }
            if (kind == "object")
            {
                if (schema.TryGetProperty("properties", out var properties))
                {
                    if (properties.ValueKind != JsonValueKind.Object) return false;
                    foreach (var field in properties.EnumerateObject())
                        if (!Supported(field.Value, policy, depth + 1)) return false;
                }
                if (schema.TryGetProperty("required", out var required)
                    && (required.ValueKind != JsonValueKind.Array
                        || required.EnumerateArray().Any(item => item.ValueKind != JsonValueKind.String))) return false;
                if (schema.TryGetProperty("additionalProperties", out var additional)
                    && additional.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return false;
                return !schema.TryGetProperty("enum", out _);
            }
            if (schema.TryGetProperty("properties", out _) || schema.TryGetProperty("required", out _)
                || schema.TryGetProperty("additionalProperties", out _)) return false;
            // format 只影响控件形态，名单以共享注册表为准；渲染器不认识的写法一律回退，不猜。
            if (schema.TryGetProperty("format", out var format)
                && (kind != "string" || format.ValueKind != JsonValueKind.String
                    || !PluginSettingFormats.TryParse(format.GetString(), out _)
                    || !policy.Formats.Contains(format.GetString() ?? ""))) return false;
            if (schema.TryGetProperty("step", out var step)
                && (kind is not ("integer" or "number") || step.ValueKind != JsonValueKind.Number
                    || !double.IsFinite(step.GetDouble()) || step.GetDouble() <= 0)) return false;
            foreach (var bound in new[] { "minItems", "maxItems" })
                if (schema.TryGetProperty(bound, out var count)
                    && (kind != "array" || !count.TryGetInt32(out var number) || number < 0)) return false;
            if (schema.TryGetProperty("minItems", out var minCount) && schema.TryGetProperty("maxItems", out var maxCount)
                && minCount.GetInt32() > maxCount.GetInt32()) return false;
            if (kind == "array")
            {
                if (!schema.TryGetProperty("items", out var items) || items.ValueKind != JsonValueKind.Object
                    || !Supported(items, policy, depth + 1)) return false;
                var itemType = Text(items, "type");
                if (itemType == "object")
                {
                    // 表格：一行是一层对象，单元格只收标量且不带 format，避免渲染和提示两边不一致。
                    if (!items.TryGetProperty("properties", out var cells) || cells.ValueKind != JsonValueKind.Object) return false;
                    foreach (var cell in cells.EnumerateObject())
                        if (Text(cell.Value, "type") is not ("string" or "integer" or "number" or "boolean")
                            || cell.Value.TryGetProperty("format", out _)) return false;
                    return true;
                }
                if (items.TryGetProperty("format", out _)) return false;
                return itemType is "string" or "integer" or "number" or "boolean";
            }
            if (schema.TryGetProperty("items", out _) || schema.TryGetProperty("minItems", out _)
                || schema.TryGetProperty("maxItems", out _)) return false;
            if (schema.TryGetProperty("enum", out var choices)
                && (choices.ValueKind != JsonValueKind.Array || choices.GetArrayLength() == 0
                    || choices.EnumerateArray().Any(item => !MatchesType(JsonNode.Parse(item.GetRawText()), kind)))) return false;
            var numeric = kind is "integer" or "number";
            foreach (var bound in new[] { "minimum", "maximum" })
                if (schema.TryGetProperty(bound, out var value)
                    && (!numeric || value.ValueKind != JsonValueKind.Number || !double.IsFinite(value.GetDouble()))) return false;
            foreach (var bound in new[] { "minLength", "maxLength" })
                if (schema.TryGetProperty(bound, out var value)
                    && (kind != "string" || value.ValueKind != JsonValueKind.Number
                        || !value.TryGetInt32(out var length) || length < 0)) return false;
            if (schema.TryGetProperty("minimum", out var lower) && schema.TryGetProperty("maximum", out var upper)
                && lower.GetDouble() > upper.GetDouble()) return false;
            return true;
        }

        private static HashSet<string> RequiredNames(JsonElement schema)
        {
            var names = new HashSet<string>(StringComparer.Ordinal);
            if (schema.TryGetProperty("required", out var required) && required.ValueKind == JsonValueKind.Array)
                foreach (var item in required.EnumerateArray())
                    if (item.ValueKind == JsonValueKind.String) names.Add(item.GetString());
            return names;
        }

        private static PluginSettingKind KindOf(string type) => type switch
        {
            "object" => PluginSettingKind.Object,
            "integer" => PluginSettingKind.Integer,
            "number" => PluginSettingKind.Number,
            "boolean" => PluginSettingKind.Boolean,
            "array" => PluginSettingKind.Array,
            _ => PluginSettingKind.String,
        };

        private static bool MatchesType(JsonNode value, string type) => type switch
        {
            "object" => value is JsonObject,
            "string" => value is JsonValue text && text.TryGetValue<string>(out _),
            "boolean" => value is JsonValue flag && flag.TryGetValue<bool>(out _),
            "integer" => value is JsonValue number && number.TryGetValue<long>(out _),
            "number" => value is JsonValue number && number.TryGetValue<double>(out var parsed) && double.IsFinite(parsed),
            "array" => value is JsonArray,
            _ => false,
        };

        private static string Text(JsonElement value, string key) =>
            value.TryGetProperty(key, out var item) && item.ValueKind == JsonValueKind.String ? item.GetString() : null;

        private static string Label(string path) => string.IsNullOrEmpty(path) ? "设置" : path.TrimStart('.');
    }

    internal sealed class PluginSettingNode
    {
        internal string Name = "";
        internal string Label = "";
        internal string Path = "";
        internal string Title = "";
        internal string Description = "";
        internal PluginSettingKind Kind;
        internal bool Required;
        internal JsonNode Current;
        internal List<PluginSettingNode> Children = new();
        internal JsonElement[] EnumValues = [];
        internal bool HasEnum => EnumValues.Length > 0;

        // 数字字段的上下界：只用于决定「给不给滑块」和滑块范围，值本身仍按原路径校验。
        internal double? Minimum;
        internal double? Maximum;
        internal double? Step;

        // string 字段的渲染形态与长度上限（长度仍是保存时校验的那条规则，这里只用于实时提示）。
        internal PluginSettingFormat Format = PluginSettingFormat.Text;
        internal int MinLength = -1;
        internal int MaxLength = -1;

        // array 字段：单列列表，每项按 ItemKind 解析，选项型项的文本保留原始 JSON。
        internal int? MinItems;
        internal int? MaxItems;
        internal PluginSettingKind ItemKind = PluginSettingKind.String;
        internal JsonElement[] ItemEnumValues = [];
        internal bool HasItemEnum => ItemEnumValues.Length > 0;
        internal List<string> ArrayTexts = new();

        // 表格（items 是一层对象）：列顺序来自 items.properties，每行按列存文本。
        internal List<PluginSettingNode> ItemColumns = new();
        internal List<string[]> TableRows = new();
        internal bool HasTable => ItemKind == PluginSettingKind.Object && ItemColumns.Count > 0;

        // 控件状态：未 Touched 的字段在序列化时保持原状。
        internal bool Touched;
        internal bool Unset;
        internal string Text = "";
        internal bool? BooleanValue;
        internal int EnumIndex = -1;

        /// <summary>界面标题：优先作者写的 title，没写就用字段名。</summary>
        internal string TitleOrName => string.IsNullOrEmpty(Title) ? Name : Title;
    }
}
