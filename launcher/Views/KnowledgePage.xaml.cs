using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Xml.Linq;

namespace WhaleLauncher.Views
{
    /// <summary>资料文档列表里的一行。</summary>
    public sealed class KnowledgeDocRow
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
        public string Meta { get; set; } = "";
        public string Progress { get; set; } = "";
        public Brush ProgressBrush { get; set; }
    }

    /// <summary>试搜结果里的一行。</summary>
    public sealed class KnowledgeHitRow
    {
        public string Title { get; set; } = "";
        public string Body { get; set; } = "";
        public string Scores { get; set; } = "";
        public string PassText { get; set; } = "";
        public Brush PassBrush { get; set; }
    }

    /// <summary>
    /// 知识库客服：设置项走通用配置保存（内核没启动也能先存），
    /// 导入 / 预览 / 删除 / 向量化 / 试搜只能在内核运行时用（数据和向量都在内核那边）。
    /// </summary>
    public partial class KnowledgePage : UserControl, IRefreshable, IPendingSettings
    {
        private const string KeyPath = "knowledge.embedding.apiKey";
        private const long MaxFileBytes = 30L * 1024 * 1024;

        private sealed class Provider
        {
            public string Id = "";
            public string Label = "";
            public string Model = "";
            public List<string> Models = new List<string>();
            public bool NeedsKey = true;
        }

        // 内核没启动时也要能选服务商：这里放一份最小清单，内核起来后用 /api/knowledge 的 providers 覆盖。
        private static readonly Provider[] FallbackProviders =
        {
            new Provider { Id = "siliconflow", Label = "硅基流动 SiliconFlow（bge-m3 免费）", Model = "BAAI/bge-m3" },
            new Provider { Id = "zhipu", Label = "智谱 embedding-3", Model = "embedding-3" },
            new Provider { Id = "qwen", Label = "通义千问 DashScope text-embedding", Model = "text-embedding-v4" },
            new Provider { Id = "doubao", Label = "豆包 Doubao Embedding（火山方舟）", Model = "doubao-embedding-text-240715" },
            new Provider { Id = "ollama", Label = "本地 Ollama（免 Key）", Model = "bge-m3", NeedsKey = false },
            new Provider { Id = "custom", Label = "自定义 OpenAI 兼容接口", Model = "" },
        };

        private readonly RuntimeSupervisor _sup;
        private readonly ConfigSaver _saver;
        private List<Provider> _providers = FallbackProviders.ToList();
        private bool _providersFromKernel;
        private bool _formsLoaded;
        private bool _filling;      // 回填表单时触发的 SelectionChanged / Click 不算用户修改
        private bool _busy;
        private DateTime _lastLoad = DateTime.MinValue;
        private string _savedProvider = "siliconflow";

        public KnowledgePage(RuntimeSupervisor sup)
        {
            InitializeComponent();
            _sup = sup;
            _saver = new ConfigSaver(sup);
            FillProviders("siliconflow");
            CmbFormat.SelectedIndex = 0;

            // 和其他页一致：失焦 / 勾选 / 选择即保存
            ChkEnabled.Click += async (_, __) => await SaveAnswerAsync();
            ChkStrict.Click += async (_, __) => await SaveAnswerAsync();
            CmbScope.SelectionChanged += async (_, __) => { if (!_filling) await SaveAnswerAsync(); };
            CmbMode.SelectionChanged += async (_, __) => { if (!_filling) await SaveAnswerAsync(); };
            foreach (var box in new TextBox[] { TxtTopK, TxtMaxContext, TxtMinScore, TxtDirectScore, TxtNoHitReply })
                box.LostFocus += async (_, __) => await SaveAnswerAsync();

            CmbProvider.SelectionChanged += async (_, __) => await OnProviderChangedAsync();
            foreach (var box in new TextBox[] { TxtModel, TxtBaseUrl, TxtDims })
                box.LostFocus += async (_, __) => await SaveEmbeddingAsync();
            foreach (var box in new TextBox[] { TxtChunkSize, TxtChunkOverlap })
                box.LostFocus += async (_, __) => await SaveChunkAsync();

            Loaded += async (_, __) => await RefreshAsync(!_formsLoaded);
        }

        /// <summary>周期刷新（MainWindow 定时器驱动）：只刷文档列表和向量化进度，不动表单。</summary>
        public Task RefreshAsync() => RefreshAsync(false);

        public async Task<bool> SavePendingSettingsAsync()
        {
            await _saver.FlushAsync();
            return true;
        }

        private async void OnRefresh(object sender, RoutedEventArgs e)
        {
            _lastLoad = DateTime.MinValue;
            await RefreshAsync(true);
        }

        private async Task RefreshAsync(bool full)
        {
            if (_busy) return;
            if (!full && (DateTime.Now - _lastLoad).TotalSeconds < 2) return;
            _lastLoad = DateTime.Now;
            _busy = true;
            try
            {
                if (full || !_formsLoaded)
                {
                    await LoadFormsAsync();
                    _formsLoaded = true;
                }
                await LoadStatusAsync();
            }
            catch (Exception ex)
            {
                StatusText.Text = "刷新失败：" + Api.FriendlyError(ex);
            }
            finally
            {
                _busy = false;
            }
        }

        // ── 设置回填 ────────────────────────────────────────────
        private async Task LoadFormsAsync()
        {
            var cfg = await _sup.ReadConfigurationAsync("/api/config");
            if (!cfg.Ok || cfg.Prop("config").ValueKind != JsonValueKind.Object)
            {
                AnswerStatus.Text = "读取设置失败：" + Api.Message(cfg);
                return;
            }
            var kb = JsonRead.Prop(cfg.Prop("config"), "knowledge");
            var emb = JsonRead.Prop(kb, "embedding");
            _filling = true;
            try
            {
                if (!ChkEnabled.IsKeyboardFocusWithin) ChkEnabled.IsChecked = JsonRead.Bool(kb, "enabled");
                if (!ChkStrict.IsKeyboardFocusWithin)
                    ChkStrict.IsChecked = JsonRead.Prop(kb, "strict").ValueKind != JsonValueKind.False;
                SelectByTag(CmbScope, Or(JsonRead.Str(kb, "scope"), "all"));
                SelectByTag(CmbMode, Or(JsonRead.Str(kb, "mode"), "hybrid"));
                SetIfIdle(TxtTopK, JsonRead.Int(kb, "topK", 4).ToString(CultureInfo.InvariantCulture));
                SetIfIdle(TxtMaxContext, JsonRead.Int(kb, "maxContextChars", 2400).ToString(CultureInfo.InvariantCulture));
                SetIfIdle(TxtMinScore, FormatScore(JsonRead.Double(kb, "minScore", 0.5)));
                SetIfIdle(TxtDirectScore, FormatScore(JsonRead.Double(kb, "directScore", 0)));
                SetIfIdle(TxtNoHitReply, JsonRead.Str(kb, "noHitReply"));
                SetIfIdle(TxtChunkSize, JsonRead.Int(kb, "chunkSize", 500).ToString(CultureInfo.InvariantCulture));
                SetIfIdle(TxtChunkOverlap, JsonRead.Int(kb, "chunkOverlap", 80).ToString(CultureInfo.InvariantCulture));

                _savedProvider = Or(JsonRead.Str(emb, "provider"), "siliconflow");
                FillProviders(_savedProvider);
                SetIfIdle(TxtModel, JsonRead.Str(emb, "model"));
                SetIfIdle(TxtBaseUrl, JsonRead.Str(emb, "baseUrl"));
                SetIfIdle(TxtDims, JsonRead.Int(emb, "dimensions", 0).ToString(CultureInfo.InvariantCulture));
                UpdateModelHint();
            }
            finally
            {
                _filling = false;
            }
            var secrets = cfg.Prop("secrets");
            var hasKey = JsonRead.Bool(secrets, KeyPath);
            KeyState.Text = hasKey ? "知识库单独的 Key：已设置" : "知识库单独的 Key：未设置";
        }

        private async Task LoadStatusAsync()
        {
            var running = _sup.NodeRunning;
            foreach (var b in new[] { BtnImport, BtnRebuild, BtnRebuildAll, BtnResplit, BtnSearch, BtnTestEmbedding })
                b.IsEnabled = running;
            if (!running)
            {
                DocList.ItemsSource = null;
                EmptyDocs.Text = "内核没有运行：设置可以先保存；导入资料、试搜和测试向量服务要等启动后再用。";
                EmptyDocs.Visibility = Visibility.Visible;
                IndexStatus.Text = "";
                StatusText.Text = "内核未运行 · " + DateTime.Now.ToString("HH:mm:ss");
                return;
            }

            var res = await Api.Get(_sup.Url, "/api/knowledge");
            if (!res.Ok)
            {
                EmptyDocs.Text = "知识库接口没就绪（GET /api/knowledge 失败）：" + Api.Message(res);
                EmptyDocs.Visibility = Visibility.Visible;
                StatusText.Text = "刷新失败";
                return;
            }

            if (!_providersFromKernel) LoadProviders(res.Prop("providers"));

            var rows = new List<KnowledgeDocRow>();
            var docs = res.Prop("docs");
            if (docs.ValueKind == JsonValueKind.Array)
            {
                foreach (var d in docs.EnumerateArray())
                {
                    var count = JsonRead.Int(d, "chunkCount", 0);
                    var embedded = JsonRead.Int(d, "embedded", 0);
                    var faq = JsonRead.Str(d, "kind") == "faq";
                    rows.Add(new KnowledgeDocRow
                    {
                        Id = JsonRead.Str(d, "id"),
                        Name = JsonRead.Str(d, "name"),
                        Meta = (faq ? "问答表 · " + count + " 问" : "长文 · " + count + " 块")
                            + " · " + JsonRead.Int(d, "chars", 0).ToString("N0", CultureInfo.InvariantCulture) + " 字"
                            + " · 更新于 " + FormatTime(JsonRead.Long(d, "updatedAt")),
                        Progress = embedded >= count ? "向量已就绪" : "向量 " + embedded + " / " + count,
                        ProgressBrush = (Brush)FindResource(embedded >= count ? "Ok" : "Warn"),
                    });
                }
            }
            DocList.ItemsSource = rows;
            EmptyDocs.Text = "还没有资料，点「导入文件」开始";
            EmptyDocs.Visibility = rows.Count == 0 ? Visibility.Visible : Visibility.Collapsed;

            var embedding = res.Prop("embedding");
            var indexing = res.Prop("indexing");
            var chunks = JsonRead.Int(res.Root, "chunks", 0);
            var done = JsonRead.Int(res.Root, "embedded", 0);
            IndexStatus.Text = DescribeIndex(rows.Count, chunks, done, embedding, indexing);
            IndexStatus.Foreground = (Brush)FindResource(JsonRead.Str(indexing, "error").Length > 0 ? "Bad" : "Muted");
            KeyState.Text = DescribeKey(embedding, KeyState.Text);

            StatusText.Text = (JsonRead.Bool(res.Root, "enabled") ? "知识库客服：开" : "知识库客服：关")
                + " · " + DateTime.Now.ToString("HH:mm:ss") + " 刷新";
        }

        private static string DescribeIndex(int docs, int chunks, int done, JsonElement embedding, JsonElement indexing)
        {
            if (docs == 0) return "";
            var head = "共 " + docs + " 个文档、" + chunks + " 条；";
            if (JsonRead.Bool(indexing, "running"))
                return head + "正在向量化 " + JsonRead.Int(indexing, "done", 0) + " / " + JsonRead.Int(indexing, "total", 0) + " …";
            var error = JsonRead.Str(indexing, "error");
            if (error.Length > 0)
                return head + "上次向量化失败：" + error + "（没向量的条目仍可按关键词检索，修好后点「补全向量」）";
            if (done >= chunks) return head + "已全部向量化。";
            if (!JsonRead.Bool(embedding, "ready"))
                return head + (chunks - done) + " 条还没有向量：向量服务没配好，现在只能按关键词检索。";
            return head + (chunks - done) + " 条还没有向量，点「补全向量」。";
        }

        private static string DescribeKey(JsonElement embedding, string fallback)
        {
            if (embedding.ValueKind != JsonValueKind.Object) return fallback;
            if (!JsonRead.Bool(embedding, "needsKey")) return "本机服务，不需要 Key";
            switch (JsonRead.Str(embedding, "keySource"))
            {
                case "knowledge": return "Key：使用知识库单独设置的 Key";
                case "saved": return "Key：使用「设置」里为这家服务商保存的 Key";
                case "chat": return "Key：沿用聊天模型的 Key（同一家服务商）";
                default: return "Key：未设置，向量检索不可用（只能按关键词检索）";
            }
        }

        // ── 保存：回答方式 ───────────────────────────────────────
        private async Task SaveAnswerAsync()
        {
            if (!_formsLoaded || _filling) return;
            if (!TxtTopK.TryRead(out var topK)) { AnswerStatus.Text = TxtTopK.ErrorText; return; }
            if (!TxtMaxContext.TryRead(out var maxContext)) { AnswerStatus.Text = TxtMaxContext.ErrorText; return; }
            if (!TryScore(TxtMinScore, "相似度门槛", out var minScore)) return;
            if (!TryScore(TxtDirectScore, "直接回答门槛", out var directScore)) return;
            var res = await _saver.SaveAsync(() => new Dictionary<string, object>
            {
                ["knowledge.enabled"] = ChkEnabled.IsChecked == true,
                ["knowledge.strict"] = ChkStrict.IsChecked == true,
                ["knowledge.scope"] = TagOf(CmbScope, "all"),
                ["knowledge.mode"] = TagOf(CmbMode, "hybrid"),
                ["knowledge.topK"] = topK,
                ["knowledge.maxContextChars"] = maxContext,
                ["knowledge.minScore"] = minScore,
                ["knowledge.directScore"] = directScore,
                ["knowledge.noHitReply"] = (TxtNoHitReply.Text ?? "").Trim(),
            });
            AnswerStatus.Text = res.Ok ? "已保存 " + DateTime.Now.ToString("HH:mm:ss") : "保存失败：" + Api.Message(res);
        }

        private bool TryScore(TextBox box, string label, out double value)
        {
            var text = (box.Text ?? "").Trim();
            if (text.Length == 0) text = "0";
            if ((double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out value)
                 || double.TryParse(text, NumberStyles.Float, CultureInfo.CurrentCulture, out value))
                && value >= 0 && value <= 1)
            {
                box.Text = FormatScore(value);
                return true;
            }
            AnswerStatus.Text = label + "要填 0 到 1 之间的小数，例如 0.5";
            return false;
        }

        // ── 保存：向量服务 ───────────────────────────────────────
        private async Task OnProviderChangedAsync()
        {
            UpdateModelHint();
            if (_filling || !_formsLoaded) return;
            var id = TagOf(CmbProvider, "siliconflow");
            if (id == _savedProvider) return;
            // 换服务商时旧的模型名和地址多半不通用：清空 = 用新服务商的默认值
            if (id != "custom")
            {
                TxtModel.Text = "";
                TxtBaseUrl.Text = "";
            }
            await SaveEmbeddingAsync();
        }

        private async Task SaveEmbeddingAsync()
        {
            if (!_formsLoaded || _filling) return;
            if (!TxtDims.TryRead(out var dims)) { SetEmbeddingStatus(TxtDims.ErrorText, "Bad"); return; }
            var provider = TagOf(CmbProvider, "siliconflow");
            var baseUrl = (TxtBaseUrl.Text ?? "").Trim();
            if (provider == "custom" && baseUrl.Length == 0)
            {
                SetEmbeddingStatus("自定义接口要填接口地址", "Bad");
                return;
            }
            var res = await _saver.SaveAsync(() => new Dictionary<string, object>
            {
                ["knowledge.embedding.provider"] = provider,
                ["knowledge.embedding.model"] = (TxtModel.Text ?? "").Trim(),
                ["knowledge.embedding.baseUrl"] = baseUrl,
                ["knowledge.embedding.dimensions"] = dims,
            });
            if (res.Ok)
            {
                _savedProvider = provider;
                SetEmbeddingStatus("已保存 " + DateTime.Now.ToString("HH:mm:ss") + "；换了服务商或模型的话，已有资料会自动重新向量化", "Muted");
                _lastLoad = DateTime.MinValue;
                await RefreshAsync(false);
                if (_sup.NodeRunning) await Api.PostJson(_sup.Url, "/api/knowledge/rebuild", new { force = false });
            }
            else
            {
                SetEmbeddingStatus("保存失败：" + Api.Message(res), "Bad");
            }
        }

        private async void OnSaveKey(object sender, RoutedEventArgs e)
        {
            var key = PwdKey.Password.Trim();
            if (key.Length == 0) { KeyState.Text = "先输入 Key 再保存"; return; }
            BtnSaveKey.IsEnabled = false;
            try
            {
                var res = await _saver.SaveSecretAsync(KeyPath, () => key);
                if (!res.Ok) { KeyState.Text = "保存失败：" + Api.Message(res); return; }
                PwdKey.Clear();
                KeyState.Text = "知识库单独的 Key：已设置";
                _lastLoad = DateTime.MinValue;
                await RefreshAsync(false);
                if (_sup.NodeRunning) await Api.PostJson(_sup.Url, "/api/knowledge/rebuild", new { force = false });
            }
            finally
            {
                BtnSaveKey.IsEnabled = true;
            }
        }

        private async void OnClearKey(object sender, RoutedEventArgs e)
        {
            if (!AppDialog.Confirm(Window.GetWindow(this), "清除知识库单独设置的向量 Key？清除后会尝试沿用聊天模型或「设置」里同一家服务商的 Key。",
                    "清除 Key", danger: true, okText: "清除"))
                return;
            var res = await _saver.ClearSecretsAsync(new[] { KeyPath });
            KeyState.Text = res.Ok ? "知识库单独的 Key：已清除" : "清除失败：" + Api.Message(res);
            _lastLoad = DateTime.MinValue;
            await RefreshAsync(false);
        }

        private async void OnTestEmbedding(object sender, RoutedEventArgs e)
        {
            BtnTestEmbedding.IsEnabled = false;
            SetEmbeddingStatus("测试中…", "Muted");
            try
            {
                await _saver.FlushAsync();
                var res = await Api.PostJson(_sup.Url, "/api/knowledge/test-embedding", new { }, 45);
                if (res.Ok)
                {
                    SetEmbeddingStatus("连通：" + res.Str("model") + "，" + JsonRead.Int(res.Root, "dimensions", 0) + " 维，耗时 "
                        + JsonRead.Int(res.Root, "ms", 0) + " ms", "Ok");
                }
                else
                {
                    var detail = res.Str("detail");
                    SetEmbeddingStatus("失败：" + Api.Message(res) + (detail.Length > 0 ? "（" + detail + "）" : ""), "Bad");
                }
            }
            finally
            {
                BtnTestEmbedding.IsEnabled = _sup.NodeRunning;
            }
        }

        // ── 保存：分块参数 ───────────────────────────────────────
        private async Task<bool> SaveChunkAsync()
        {
            if (!_formsLoaded || _filling) return false;
            if (!TxtChunkSize.TryRead(out var size)) { StatusText.Text = TxtChunkSize.ErrorText; return false; }
            if (!TxtChunkOverlap.TryRead(out var overlap)) { StatusText.Text = TxtChunkOverlap.ErrorText; return false; }
            if (overlap >= size)
            {
                StatusText.Text = "重叠字数要小于每块字数";
                return false;
            }
            var res = await _saver.SaveAsync(() => new Dictionary<string, object>
            {
                ["knowledge.chunkSize"] = size,
                ["knowledge.chunkOverlap"] = overlap,
            });
            StatusText.Text = res.Ok ? "分块参数已保存（新导入的长文生效；已有文档点「按新参数重切」）" : "保存失败：" + Api.Message(res);
            return res.Ok;
        }

        // ── 文档操作 ────────────────────────────────────────────
        private async void OnImport(object sender, RoutedEventArgs e)
        {
            var file = AppFilePicker.Open("选择知识库资料", ".xlsx;.csv;.tsv;.json;.md;.markdown;.txt");
            if (string.IsNullOrEmpty(file)) return;
            BtnImport.IsEnabled = false;
            StatusText.Text = "正在读取 " + Path.GetFileName(file) + " …";
            try
            {
                var info = new FileInfo(file);
                if (info.Length > MaxFileBytes)
                {
                    StatusText.Text = "文件太大（超过 30 MB），请拆成几个文件再导入";
                    return;
                }
                string content;
                try
                {
                    content = await Task.Run(() => ReadDocument(file));
                }
                catch (Exception ex) when (ex is InvalidDataException || ex is System.Xml.XmlException || ex is IOException)
                {
                    StatusText.Text = "读不了这个文件：" + ex.Message;
                    return;
                }
                if (string.IsNullOrWhiteSpace(content))
                {
                    StatusText.Text = "文件是空的";
                    return;
                }
                var res = await Api.PostJson(_sup.Url, "/api/knowledge/docs", new
                {
                    name = Path.GetFileName(file),
                    content,
                    format = TagOf(CmbFormat, "auto"),
                }, 120);
                if (!res.Ok)
                {
                    StatusText.Text = "导入失败：" + Api.Message(res);
                    return;
                }
                var doc = res.Prop("doc");
                var faq = JsonRead.Str(doc, "kind") == "faq";
                StatusText.Text = "已导入「" + JsonRead.Str(doc, "name") + "」："
                    + (faq ? JsonRead.Int(doc, "chunkCount", 0) + " 组问答" : "切成 " + JsonRead.Int(doc, "chunkCount", 0) + " 块")
                    + "，后台向量化中。点「预览」核对切得对不对。";
                _lastLoad = DateTime.MinValue;
                await RefreshAsync(false);
            }
            finally
            {
                BtnImport.IsEnabled = _sup.NodeRunning;
            }
        }

        private async void OnPreviewDoc(object sender, RoutedEventArgs e)
        {
            if (!(sender is Button btn) || !(btn.Tag is string id) || id.Length == 0) return;
            var res = await Api.PostJson(_sup.Url, "/api/knowledge/doc", new { id, limit = 100 });
            if (!res.Ok) { StatusText.Text = "预览失败：" + Api.Message(res); return; }
            var doc = res.Prop("doc");
            var sb = new StringBuilder();
            var chunks = JsonRead.Prop(doc, "chunks");
            var n = 0;
            if (chunks.ValueKind == JsonValueKind.Array)
            {
                foreach (var c in chunks.EnumerateArray())
                {
                    n++;
                    if (JsonRead.Str(c, "kind") == "faq")
                    {
                        sb.Append('[').Append(n).Append("] 问：").AppendLine(JsonRead.Str(c, "question"));
                        var similar = JsonRead.Strings(c, "similar");
                        if (similar.Count > 0) sb.Append("    相似问：").AppendLine(string.Join(" | ", similar));
                        sb.Append("    答：").AppendLine(JsonRead.Str(c, "answer"));
                    }
                    else
                    {
                        var heading = JsonRead.Str(c, "heading");
                        sb.Append('[').Append(n).Append("] ").AppendLine(heading.Length > 0 ? heading : "（无标题）");
                        sb.AppendLine(JsonRead.Str(c, "text"));
                    }
                    sb.AppendLine();
                }
            }
            var total = JsonRead.Int(doc, "chunkCount", n);
            if (total > n) sb.AppendLine("…… 只显示前 " + n + " 条，共 " + total + " 条");
            AppDialog.ShowText(JsonRead.Str(doc, "name"), sb.Length > 0 ? sb.ToString() : "（没有条目）");
        }

        private async void OnDeleteDoc(object sender, RoutedEventArgs e)
        {
            if (!(sender is Button btn) || !(btn.Tag is string id) || id.Length == 0) return;
            var name = (btn.DataContext as KnowledgeDocRow)?.Name ?? id;
            if (!AppDialog.Confirm(Window.GetWindow(this), "删除「" + name + "」？删除后客户再问相关问题就查不到了。",
                    "删除资料", danger: true, okText: "删除"))
                return;
            btn.IsEnabled = false;
            try
            {
                var res = await Api.PostJson(_sup.Url, "/api/knowledge/docs/delete", new { id });
                StatusText.Text = res.Ok ? "已删除「" + name + "」" : "删除失败：" + Api.Message(res);
                _lastLoad = DateTime.MinValue;
                await RefreshAsync(false);
            }
            finally
            {
                btn.IsEnabled = true;
            }
        }

        private async void OnRebuild(object sender, RoutedEventArgs e) => await RebuildAsync(false);

        private async void OnRebuildAll(object sender, RoutedEventArgs e)
        {
            if (!AppDialog.Confirm(Window.GetWindow(this), "丢掉全部旧向量重新计算？资料多的话要几分钟，期间没向量的条目只按关键词检索。",
                    "全部重建向量", okText: "重建"))
                return;
            await RebuildAsync(true);
        }

        private async Task RebuildAsync(bool force)
        {
            await _saver.FlushAsync();
            var res = await Api.PostJson(_sup.Url, "/api/knowledge/rebuild", new { force });
            StatusText.Text = res.Ok ? "已开始向量化，进度见上方" : "没能开始：" + Api.Message(res);
            _lastLoad = DateTime.MinValue;
            await RefreshAsync(false);
        }

        private async void OnResplit(object sender, RoutedEventArgs e)
        {
            if (!await SaveChunkAsync()) return;
            await _saver.FlushAsync();
            var res = await Api.PostJson(_sup.Url, "/api/knowledge/resplit", new { }, 60);
            StatusText.Text = res.Ok ? "已按新参数重切 " + JsonRead.Int(res.Root, "count", 0) + " 个长文，正在补向量" : "重切失败：" + Api.Message(res);
            _lastLoad = DateTime.MinValue;
            await RefreshAsync(false);
        }

        // ── 试搜 ────────────────────────────────────────────────
        private void OnQueryKeyDown(object sender, KeyEventArgs e)
        {
            if (e.Key != Key.Enter) return;
            e.Handled = true;
            OnSearch(sender, e);
        }

        private async void OnSearch(object sender, RoutedEventArgs e)
        {
            var query = (TxtQuery.Text ?? "").Trim();
            if (query.Length == 0) { SearchStatus.Text = "先输入一句客户可能会问的话"; return; }
            if (!_sup.NodeRunning) { SearchStatus.Text = "内核没有运行"; return; }
            BtnSearch.IsEnabled = false;
            SearchStatus.Text = "搜索中…";
            try
            {
                await _saver.FlushAsync();
                var res = await Api.PostJson(_sup.Url, "/api/knowledge/search", new { query, all = ChkShowAll.IsChecked == true }, 30);
                if (!res.Ok) { SearchStatus.Text = "试搜失败：" + Api.Message(res); HitList.ItemsSource = null; return; }

                var rows = new List<KnowledgeHitRow>();
                var hits = res.Prop("hits");
                if (hits.ValueKind == JsonValueKind.Array)
                {
                    foreach (var h in hits.EnumerateArray())
                    {
                        var faq = JsonRead.Str(h, "kind") == "faq";
                        var heading = JsonRead.Str(h, "heading");
                        var pass = JsonRead.Bool(h, "pass");
                        var scores = "向量 " + FormatScore(JsonRead.Double(h, "vectorScore", 0))
                            + " · 问题 " + FormatScore(JsonRead.Double(h, "questionScore", 0))
                            + " · 关键词 " + FormatScore(JsonRead.Double(h, "keywordScore", 0));
                        var matched = JsonRead.Str(h, "matched");
                        if (matched == "similar") scores += " · 命中相似问";
                        else if (matched == "question") scores += " · 命中问题";
                        if (JsonRead.Bool(h, "exact")) scores += " · 原话完全一致";
                        rows.Add(new KnowledgeHitRow
                        {
                            Title = (faq ? "问：" + JsonRead.Str(h, "question") : (heading.Length > 0 ? heading : "长文片段"))
                                + "（" + JsonRead.Str(h, "docName") + "）",
                            Body = ClipText(faq ? JsonRead.Str(h, "answer") : JsonRead.Str(h, "text"), 300),
                            Scores = scores,
                            PassText = pass ? "采用" : "未过门槛",
                            PassBrush = (Brush)FindResource(pass ? "Ok" : "Dim"),
                        });
                    }
                }
                HitList.ItemsSource = rows;

                var mode = res.Str("mode") switch { "hybrid" => "混合检索", "vector" => "向量检索", _ => "关键词检索" };
                var outcome = res.Str("outcome") switch
                {
                    "direct" => "会直接发出第一条的标准答案（不经过模型）",
                    "fallback" => "没查到可用资料，会发「查不到时的固定回复」",
                    "model_no_hit" => "没查到可用资料，会让模型婉拒或请客户换个说法",
                    _ => "会把「采用」的资料交给模型组织回答",
                };
                var vectorError = res.Str("vectorError");
                SearchStatus.Text = mode + " · " + JsonRead.Int(res.Root, "ms", 0) + " ms · " + outcome
                    + (vectorError.Length > 0 ? "\n向量检索没用上：" + vectorError : "")
                    + (rows.Count == 0 ? "\n一条也没查到" : "");
            }
            finally
            {
                BtnSearch.IsEnabled = _sup.NodeRunning;
            }
        }

        // ── 读文件 ──────────────────────────────────────────────
        /// <summary>
        /// 文本按 BOM → 严格 UTF-8 → GB18030 依次尝试：商家从 Excel 另存的 CSV 多半是 GBK，
        /// 直接按 UTF-8 读会整篇乱码，而且检索不报错、只是永远查不到，很难排查。
        /// </summary>
        internal static string ReadDocument(string path)
        {
            if (string.Equals(Path.GetExtension(path), ".xlsx", StringComparison.OrdinalIgnoreCase))
                return XlsxToCsv(path);
            return DecodeText(File.ReadAllBytes(path));
        }

        internal static string DecodeText(byte[] bytes)
        {
            if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF)
                return Encoding.UTF8.GetString(bytes, 3, bytes.Length - 3);
            if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE)
                return Encoding.Unicode.GetString(bytes, 2, bytes.Length - 2);
            if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF)
                return Encoding.BigEndianUnicode.GetString(bytes, 2, bytes.Length - 2);
            try
            {
                return new UTF8Encoding(false, true).GetString(bytes);
            }
            catch (DecoderFallbackException)
            {
                Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
                return Encoding.GetEncoding("GB18030").GetString(bytes);
            }
        }

        /// <summary>
        /// Excel 第一张工作表 → CSV 文本（内核按问答表读）。xlsx 是 zip + XML，
        /// 用自带的 ZipArchive 读就够，不为这一处引入 Excel 组件或第三方包。
        /// </summary>
        internal static string XlsxToCsv(string path)
        {
            XNamespace ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
            XNamespace rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
            XNamespace pkg = "http://schemas.openxmlformats.org/package/2006/relationships";
            using var zip = ZipFile.OpenRead(path);

            var shared = new List<string>();
            var sst = zip.GetEntry("xl/sharedStrings.xml");
            if (sst != null)
            {
                using var s = sst.Open();
                foreach (var si in XDocument.Load(s).Root.Elements(ns + "si"))
                {
                    // rPh 是日文注音，不是单元格内容
                    shared.Add(string.Concat(si.Descendants(ns + "t")
                        .Where(t => !t.Ancestors(ns + "rPh").Any())
                        .Select(t => t.Value)));
                }
            }

            var sheetPath = "xl/worksheets/sheet1.xml";
            var wb = zip.GetEntry("xl/workbook.xml");
            var rels = zip.GetEntry("xl/_rels/workbook.xml.rels");
            if (wb != null && rels != null)
            {
                string rid;
                using (var s = wb.Open())
                    rid = (string)XDocument.Load(s).Root.Element(ns + "sheets")?.Elements(ns + "sheet").FirstOrDefault()?.Attribute(rel + "id");
                if (!string.IsNullOrEmpty(rid))
                {
                    using var s = rels.Open();
                    var target = (string)XDocument.Load(s).Root.Elements(pkg + "Relationship")
                        .FirstOrDefault(r => (string)r.Attribute("Id") == rid)?.Attribute("Target");
                    if (!string.IsNullOrEmpty(target))
                        sheetPath = target.StartsWith("/") ? target.TrimStart('/') : "xl/" + target;
                }
            }
            var sheet = zip.GetEntry(sheetPath) ?? throw new InvalidDataException("没找到第一张工作表");

            var sb = new StringBuilder();
            using (var s = sheet.Open())
            {
                foreach (var row in XDocument.Load(s).Descendants(ns + "row"))
                {
                    var cells = new List<string>();
                    foreach (var c in row.Elements(ns + "c"))
                    {
                        var col = ColumnIndex((string)c.Attribute("r"), cells.Count);
                        while (cells.Count < col) cells.Add("");
                        if (col < cells.Count) continue;
                        cells.Add(CellText(c, ns, shared));
                    }
                    while (cells.Count > 0 && cells[cells.Count - 1].Trim().Length == 0) cells.RemoveAt(cells.Count - 1);
                    if (cells.Count == 0) continue;
                    sb.Append(string.Join(",", cells.Select(CsvField))).Append('\n');
                }
            }
            return sb.ToString();
        }

        private static string CellText(XElement c, XNamespace ns, List<string> shared)
        {
            var type = (string)c.Attribute("t") ?? "";
            var v = (string)c.Element(ns + "v") ?? "";
            switch (type)
            {
                case "s":
                    return int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out var i) && i >= 0 && i < shared.Count
                        ? shared[i] : "";
                case "inlineStr":
                    return string.Concat(c.Descendants(ns + "t").Select(t => t.Value));
                case "b":
                    return v == "1" ? "是" : "否";
                default:
                    return v;
            }
        }

        private static int ColumnIndex(string reference, int fallback)
        {
            if (string.IsNullOrEmpty(reference)) return fallback;
            var col = 0;
            foreach (var ch in reference)
            {
                if (ch >= 'A' && ch <= 'Z') col = col * 26 + (ch - 'A' + 1);
                else if (ch >= 'a' && ch <= 'z') col = col * 26 + (ch - 'a' + 1);
                else break;
            }
            return col > 0 ? col - 1 : fallback;
        }

        private static string CsvField(string value)
        {
            value ??= "";
            return value.IndexOfAny(new[] { ',', '"', '\n', '\r' }) >= 0
                ? "\"" + value.Replace("\"", "\"\"") + "\""
                : value;
        }

        // ── 小工具 ──────────────────────────────────────────────
        private void SetEmbeddingStatus(string text, string brushKey)
        {
            EmbeddingStatus.Text = text ?? "";
            EmbeddingStatus.Foreground = (Brush)FindResource(brushKey);
        }

        private void FillProviders(string selected)
        {
            var was = _filling;
            _filling = true;
            try
            {
                CmbProvider.Items.Clear();
                foreach (var p in _providers)
                    CmbProvider.Items.Add(new ComboBoxItem { Content = p.Label, Tag = p.Id });
                SelectByTag(CmbProvider, selected);
                if (CmbProvider.SelectedIndex < 0 && CmbProvider.Items.Count > 0) CmbProvider.SelectedIndex = 0;
            }
            finally
            {
                _filling = was;
            }
        }

        private void LoadProviders(JsonElement list)
        {
            if (list.ValueKind != JsonValueKind.Array) return;
            var next = new List<Provider>();
            foreach (var p in list.EnumerateArray())
            {
                var id = JsonRead.Str(p, "id");
                if (id.Length == 0) continue;
                next.Add(new Provider
                {
                    Id = id,
                    Label = Or(JsonRead.Str(p, "label"), id),
                    Model = JsonRead.Str(p, "model"),
                    Models = JsonRead.Strings(p, "models"),
                    NeedsKey = JsonRead.Bool(p, "needsKey"),
                });
            }
            if (next.Count == 0) return;
            _providers = next;
            _providersFromKernel = true;
            FillProviders(TagOf(CmbProvider, _savedProvider));
            UpdateModelHint();
        }

        private void UpdateModelHint()
        {
            var id = TagOf(CmbProvider, "siliconflow");
            var p = _providers.FirstOrDefault(x => x.Id == id);
            if (p == null) { ModelHint.Text = ""; return; }
            var hint = p.Model.Length > 0 ? "默认模型：" + p.Model : "自定义接口要自己填模型名";
            var others = p.Models.Where(m => m != p.Model).ToList();
            if (others.Count > 0) hint += "；也可以填：" + string.Join("、", others);
            if (!p.NeedsKey) hint += "；不需要 Key";
            ModelHint.Text = hint;
        }

        private static void SelectByTag(ComboBox box, string tag)
        {
            for (var i = 0; i < box.Items.Count; i++)
            {
                if (box.Items[i] is ComboBoxItem item && item.Tag as string == tag)
                {
                    box.SelectedIndex = i;
                    return;
                }
            }
        }

        private static string TagOf(ComboBox box, string fallback)
            => box.SelectedItem is ComboBoxItem item && item.Tag is string tag && tag.Length > 0 ? tag : fallback;

        private static void SetIfIdle(TextBox box, string value)
        {
            if (!box.IsKeyboardFocusWithin) box.Text = value ?? "";
        }

        private static string Or(string value, string fallback) => string.IsNullOrEmpty(value) ? fallback : value;

        private static string FormatScore(double value) => value.ToString("0.###", CultureInfo.InvariantCulture);

        private static string ClipText(string text, int max)
        {
            text ??= "";
            return text.Length > max ? text.Substring(0, max - 1) + "…" : text;
        }

        private static string FormatTime(long ms)
        {
            if (ms <= 0) return "—";
            try { return DateTimeOffset.FromUnixTimeMilliseconds(ms).LocalDateTime.ToString("MM-dd HH:mm"); }
            catch { return "—"; }
        }
    }
}
