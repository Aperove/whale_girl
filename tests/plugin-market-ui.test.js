'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

function read(file) {
  return fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
}

test('插件入口固定在市场，设置卡片内管理统一协议插件与人设', () => {
  const main = read('launcher/MainWindow.xaml.cs');
  const page = read('launcher/Views/PluginMarketPage.xaml.cs');
  assert.match(main, /case "插件市场": return new PluginMarketPage/);
  assert.doesNotMatch(main, /RefreshPluginNav|StartsWith\("plugin:"/);
  assert.match(page, /AddButton\(actions, "设置"/);
  assert.match(page, /ShowMessageSettings\(info\)/);
  assert.match(page, /await ShowPersonaSettings\(info\)/);
  assert.match(page, /AppDialog\.Confirm\(Window\.GetWindow\(this\), "将这份人设应用到当前鲸鲸？"/);
  // 旧 Page 类型的工具运行页已经下线，新协议只在插件卡片设置里手动运行 tool.run@1。
  assert.doesNotMatch(page, /new PluginToolPage/);
});

test('市场右侧可打开随启动器打包的规范', () => {
  assert.match(read('launcher/Views/PluginMarketPage.xaml'), /Content="插件市场规范".*Click="OnRulesGuide"/);
  assert.match(read('launcher/WhaleLauncher.csproj'), /LogicalName="WhaleLauncher\.PluginRulesGuide\.md"/);
  const rules = read('docs/插件市场规范.md');
  assert.match(rules, /普通用户/);
  assert.match(rules, /不是沙箱/);
});

test('内置文章和插件文档使用 Markdown 视图，搜索框文字左对齐', () => {
  const app = read('launcher/App.xaml');
  const xaml = read('launcher/Views/PluginMarketPage.xaml');
  const page = read('launcher/Views/PluginMarketPage.xaml.cs');
  const readme = read('launcher/PluginReadmeFlowView.cs');
  assert.match(app, /SystemFonts\.MessageFontFamily/);
  assert.match(app, /TextAlignment" Value="Left"/);
  assert.match(app, /HorizontalContentAlignment" Value="Left"/);
  assert.match(readme, /new RichTextBox\(_document\)/);
  assert.match(readme, /IsReadOnly = true/);
  assert.doesNotMatch(readme, /复制全文|Clipboard\.SetText/);
  assert.match(xaml, /x:Name="Search" Style="\{x:Null\}"[^>]*TextAlignment="Left"[^>]*HorizontalContentAlignment="Left"/);
  const showGuide = page.slice(page.indexOf('private async void ShowGuide'), page.indexOf('private TextBlock Small'));
  assert.match(showGuide, /new PluginReadmeView\(\)/);
  assert.match(showGuide, /view\.ShowAsync\(new PluginReadmeContent/);
  assert.doesNotMatch(showGuide, /new TextBox/);
  const documents = page.slice(page.indexOf('private void ShowPluginDocuments'), page.indexOf('private void ShowMessageSettings'));
  assert.match(documents, /new PluginReadmeView\(\)/);
  assert.match(documents, /await viewer\.ShowAsync\(new PluginReadmeContent/);
  assert.doesNotMatch(documents, /var viewer = new TextBox/);
});

test('市场卡片保留摘要、评论、收藏和安装，详情把权限放进设置页', () => {
  const page = read('launcher/Views/PluginMarketPage.xaml.cs');
  assert.match(page, /AddCardActivity[\s\S]*?AddCardButton\(panel, "评论 "/);
  assert.match(page, /SetFavoriteAsync/);
  assert.match(page, /♥ 已收藏|♡ 收藏/);
  assert.match(page, /Content = "捐赠（爱发电）"/);
  assert.match(page, /"版本：v" \+ info\.Version \+ "（当前版本："/);
  assert.match(page, /_detailReadme\.UseOuterScroll\(\)/);
  assert.match(page, /保存权限并启用/);
  assert.match(page, /LoadCatalogCache\(\)/);
  assert.match(page, /RefreshMarketDataAsync/);
  const detail = page.slice(page.indexOf('private async void ShowPluginDetail'), page.indexOf('private void AddDetailActions'));
  assert.doesNotMatch(detail, /CreatePermissionChooser/);

  const install = page.indexOf('installed == null ? "安装" : "更新"');
  const settings = page.indexOf('AddButton(actions, "设置"');
  const toggle = page.indexOf('enabled ? "停用" : "启用"');
  const uninstall = page.indexOf('AddButton(actions, "卸载"');
  const donation = page.indexOf('Content = "捐赠（爱发电）"');
  assert.ok(install >= 0 && settings > install && toggle > settings && uninstall > toggle && donation > uninstall,
    '详情按钮顺序应为安装/更新、设置、停用、卸载、捐赠');
});

test('市场目录缓存新鲜时先展示，后台再更新', () => {
  const page = read('launcher/Views/PluginMarketPage.xaml.cs');
  assert.match(page, /CatalogCacheTtl = TimeSpan\.FromMinutes\(15\)/);
  assert.match(page, /_catalogCacheStampUtc/);
  assert.match(page, /RefreshCatalog\(background: true\)/);
  assert.match(page, /UpgradeLegacyAsync\(\(\) => Task\.FromResult\(catalog\)\)/);
});

test('本地安装提示来源和替换版本，启用须确认完整权限', () => {
  const market = read('launcher/Views/PluginMarketPage.xaml.cs');
  const persona = read('launcher/Views/PersonaPage.xaml.cs');
  assert.match(market, /AppFilePicker\.Open\([^)]*\)[\s\S]*InstallLocal\(file,[\s\S]*ConfirmLocalInstall\(info, current\)/);
  assert.match(market, /本地 ZIP 未经鲸鲸插件市场审核或签名/);
  assert.match(market, /将替换已安装/);
  assert.match(market, /作者已变化/);
  assert.doesNotMatch(market, /作者与已安装版本不一致，请先卸载旧版本再安装/);
  assert.match(market, /启用插件、人设与主题|插件、人设与主题/);
  assert.match(market, /确认完整系统权限并启用/);
  assert.match(persona, /StartsWith\("market-", StringComparison\.Ordinal\)[\s\S]*AppDialog\.Confirm\([\s\S]*\) return;\s+var res/);
});

test('启用确认和详情权限区展示实际将写入的授权集合', () => {
  const page = read('launcher/Views/PluginMarketPage.xaml.cs');
  const market = read('launcher/PluginMarket.cs');
  // 页面接线用源码断言；C# 市场回归单独检查真实授权记录。
  assert.match(page, /AppDialog\.Confirm\([\s\S]*?\+ CapabilityDetails\(info\), "授权 4 级插件"/);
  assert.match(page, /AppDialog\.Confirm\([\s\S]*?\+ CapabilityDetails\(info\), "授权 3 级插件"/);
  assert.match(page, /"chat\.history"\s*=>\s*"[^"\r\n]*最近 12 条聊天记录/);
  assert.match(page, /"model\.prompt"\s*=>\s*"[^"\r\n]*本轮系统提示词/);
  assert.match(page, /"search\.query@1"\s*=>\s*"[^"\r\n]*费用/);
  assert.match(page, /"model\.complete@1"\s*=>\s*"[^"\r\n]*计费/);
  assert.match(page, /"message\.sendCover@1"\s*=>\s*"[^"\r\n]*独立授权/);
  assert.match(page, /未识别的宿主能力[^"\r\n]*外部副作用/);
  assert.match(page, /info\.DataAccess/);
  assert.match(page, /Tag = "provider:"/);
  assert.match(page, /Tag = "call:"/);
  assert.match(page, /Tag = "data:"/);
  assert.match(page, /selected\?\.Providers, selected\?\.Calls, selected\?\.DataAccess/);
  assert.match(market, /GrantSelection\(approvedProviders/);
  assert.match(market, /GrantSelection\(approvedCalls/);
  assert.match(market, /GrantSelection\(approvedDataAccess/);
  assert.doesNotMatch(market, /approvedDataAccess = package\.Info\.DataAccess/);
});

test('市场签名暂时隐藏，验签代码、公钥和签名工具保留', () => {
  const market = read('launcher/PluginMarket.cs');
  const catalog = read('launcher/PluginCatalog.cs');
  const trust = read('launcher/PluginTrust.cs');
  const page = read('launcher/Views/PluginMarketPage.xaml.cs');
  assert.match(market, /MarketSignatureEnabled = false/);
  assert.match(catalog, /MarketSignatureEnabled/);
  assert.match(catalog, /url \+ "\.sig"/);
  assert.match(catalog, /Freeze|StopOnNotFound|DownloadMissingException/);
  assert.match(catalog, /ParseSignedCatalog/);
  assert.match(trust, /ECDsa/);
  assert.match(trust, /ImportSubjectPublicKeyInfo/);
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'scripts', 'plugin-market-sign.js')));
  const signRules = fs.readFileSync(path.join(__dirname, '..', 'docs', '插件市场规范.md'), 'utf8');
  assert.match(signRules, /ECDSA|签名/, '市场规范里应保留签名规则');
  assert.doesNotMatch(page, /来源：市场目录（已签名）|来源：未签名目录/);
});

test('4.3 市场只读取新版插件目录与独立人设目录', () => {
  const catalog = read('launcher/PluginCatalog.cs');
  const market = read('launcher/PluginMarket.cs');
  assert.match(catalog, /PersonaCatalogUrl/);
  assert.match(catalog, /index-personas\.json/);
  assert.match(catalog, /ParseSignedCatalog/);
  assert.match(catalog, /DownloadCandidates/);
  assert.doesNotMatch(catalog, /index\.json|index-v[234]\.json|ParseLegacyCatalog|MapLegacyCatalog/);
  assert.match(market, /PluginCatalog\.DownloadAsync/);
  assert.doesNotMatch(market, /CatalogAsync|FeedbackAsync|DownloadCandidates|ParseSignedCatalog/);
});

test('开发者入口链接官方材料并提供只读 ZIP 校验', () => {
  const xaml = read('launcher/Views/PluginMarketPage.xaml');
  const page = read('launcher/Views/PluginMarketPage.xaml.cs');
  const links = read('launcher/PluginDeveloperLinks.cs');
  assert.match(xaml, /x:Name="DocumentsToggle"/);
  assert.match(xaml, /Content="下载插件作者 Skill"/);
  assert.doesNotMatch(xaml, /插件协议|OnProtocolGuide/);
  assert.doesNotMatch(page, /PluginProtocolGuide|OnProtocolGuide/);
  assert.match(page, /SetDocumentsExpanded/);
  assert.match(page, /ShowGuide\("PluginAuthorGuide"\)/);
  assert.match(links, /https:\/\/github\.com\/Banan1cee\/whale-girl-plugins/);
  assert.match(links, /\/pulls/);
});

test('市场首页不再有开发者分类与免责声明横幅，分类与已安装同排，文档收起为下拉菜单', () => {
  const xaml = read('launcher/Views/PluginMarketPage.xaml');
  const page = read('launcher/Views/PluginMarketPage.xaml.cs');
  // 开发者入口已并入文档，市场里不再留独立分类。
  assert.doesNotMatch(xaml, /x:Name="Developer"/);
  assert.doesNotMatch(xaml, /Content="开发者"/);
  // 免责声明横幅删除，但文档下拉里的免责声明条目仍在。
  assert.doesNotMatch(xaml, /第三方插件免责声明/);
  assert.match(xaml, /Content="免责声明"[\s\S]{0,120}?Click="OnDisclaimer"/);
  // 分类与发现/已安装同排：标签和已安装按钮在左列，分类在右邻列。
  assert.match(xaml, /<Button x:Name="Installed"[\s\S]{0,800}?<TextBlock Text="分类"/);
  assert.match(xaml, /<WrapPanel x:Name="Categories" Grid\.Column="1"/);
  for (const level of [0, 1, 2, 3, 4])
    assert.match(xaml, new RegExp(`Content="LV\\.${level}" Tag="level:${level}"`));
  assert.doesNotMatch(xaml, /Tag="persona"|Tag="message"|Tag="tool"/);
  // 文档由横向卡片改为按钮下拉菜单，不再撑高列表。
  assert.match(xaml, /<Popup x:Name="DocumentsMenu"[\s\S]*?StaysOpen="False"/);
  assert.doesNotMatch(xaml, /x:Name="DocumentsPanel"/);
  assert.match(page, /DocumentsMenu\.IsOpen = expanded/);
  assert.match(xaml, /x:Name="PluginsEnabledButton"[\s\S]{0,120}?Content="启用插件、人设与主题"/);
  assert.doesNotMatch(xaml, /<CheckBox x:Name="PluginsEnabled"/);
  assert.doesNotMatch(xaml, /默认关闭。1–3 级使用受限 Wasm/);
});

test('市场筛选和搜索固定在顶部，滚动区域只包含插件卡片', () => {
  const xaml = read('launcher/Views/PluginMarketPage.xaml');
  const page = read('launcher/Views/PluginMarketPage.xaml.cs');
  const start = xaml.indexOf('<ScrollViewer x:Name="MarketScroll"');
  const end = xaml.indexOf('</ScrollViewer>', start);
  const scroll = xaml.slice(start, end);
  const toolbar = xaml.indexOf('<Grid x:Name="MarketToolbar" DockPanel.Dock="Top">');

  assert.ok(start >= 0 && end > start, '缺 MarketScroll');
  assert.ok(toolbar >= 0 && toolbar < start, '筛选和搜索工具栏必须在 MarketScroll 之前');
  assert.match(scroll, /<Grid x:Name="Cards"><\/Grid>/);

  assert.match(xaml, /x:Name="SearchIcon"/);
  assert.match(xaml, /x:Name="SearchPlaceholder"[^>]*Text="搜索名称、作者或简介"/);
  assert.match(xaml, /x:Name="SearchClear"[\s\S]{0,360}?Click="OnClearSearch"/);
  assert.match(page, /private void OnClearSearch/);
  assert.match(page, /private void UpdateSearchChrome\(\)/);
});

test('首次进入插件页必须读完免责声明，确认状态按正文摘要落盘', () => {
  const xaml = read('launcher/Views/PluginMarketPage.xaml');
  const page = read('launcher/Views/PluginMarketPage.xaml.cs');
  const gate = read('launcher/PluginDisclaimerGate.cs');
  // 门禁是页内覆盖层：加载即锁页，读完并保存成功才解锁。
  assert.match(xaml, /<Grid x:Name="GateHost"[^>]*Panel\.ZIndex="200"[^>]*Visibility="Collapsed"/);
  assert.match(page, /ShowDisclaimerGate\(text, hash, token\)/);
  assert.match(page, /if \(HasCachedDisclaimerAcknowledgement\(hash\)\) UnblockContent\(\);\s*else BlockContent\(\);/);
  assert.match(page, /private void ShowDisclaimerGate[\s\S]{0,260}?BlockContent\(\);/);
  assert.match(page, /TryReadDisclaimerAck\(check, out var acknowledged, out var storedHash\)/);
  assert.match(page, /ConfigurationPath\.Resolve\(_sup\.BaseDir\)/);
  assert.match(page, /plugins\.disclaimer\.acknowledged/);
  assert.match(page, /plugins\.disclaimer\.documentHash/);
  // 停留时长与滚到底都在门禁里判定，且没有关闭/Esc 逃逸路径。
  assert.match(gate, /TimeSpan\.FromSeconds\(10\)/);
  assert.match(gate, /_reachedBottom && _clock\.Elapsed >= RequiredReadTime/);
  assert.match(gate, /Key\.Escape or Key\.Enter or Key\.Return/);
  // 正文随启动器打包，缺失时退回占位文本而不是放行。
  assert.match(read('launcher/WhaleLauncher.csproj'), /LogicalName="WhaleLauncher\.PluginDisclaimer\.md"/);
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'docs', '插件免责声明.md')));
});

test('3 级聊天确认从内嵌注册表派生，覆盖 pre_reply / prompt / before_send', () => {
  const market = read('launcher/PluginMarket.cs');
  assert.match(market, /private static readonly HashSet<string> ChatContentProviders = LoadChatContentProviders\(\)/);
  assert.match(market, /dataAccess[\s\S]{0,160}current-message/);
  assert.match(market, /RequiresChatAccess => IsUnified && Level == 3 && (?:PluginMarket\.)?DeclaresChatContent\(/);
  assert.doesNotMatch(market, /RequiresChatAccess =>[^\n]*ContainsKey\("chat\.reply@1"\)/);
  const page = read('launcher/Views/PluginMarketPage.xaml.cs');
  for (const text of ['会读取当前会话消息', '系统提示词', '会话历史', '发送前改写回复', '参与是否回复的判断', '受限 Wasm']) {
    assert.ok(page.includes(text), '3 级授权文案缺少：' + text);
  }
});

test('插件详情与设置页自带纵向滚动条，换页回到顶部', () => {
  const xaml = read('launcher/Views/PluginMarketPage.xaml');
  const page = read('launcher/Views/PluginMarketPage.xaml.cs');
  // 列表页一直有 MarketScroll；详情页原先没有滚动容器，内容超出窗口就看不到下半截。
  assert.match(xaml, /<ScrollViewer x:Name="DetailScroll"[^>]*VerticalScrollBarVisibility="Auto"/);
  assert.match(xaml, /<ScrollViewer x:Name="DetailScroll"[\s\S]{0,200}?<ContentControl x:Name="DetailContent"/);
  assert.match(page, /DetailContent\.Content = content;[\s\S]{0,280}?DetailScroll\.ScrollToTop\(\);/);
});

test('插件设置的数字字段按已有上下界渲染滑块，不新增 schema 关键字', () => {
  const panel = read('launcher/PluginDetailPanel.cs');
  const spec = read('launcher/PluginSettingSlider.cs');
  // 滑块只由已登记的 type / minimum / maximum 推导：包格式和共享注册表都不用动。
  assert.match(panel, /PluginSliderSpec\.TryCreate\(sliderType, node\.Minimum, node\.Maximum/);
  assert.match(panel, /new Slider/);
  assert.match(panel, /TryFindResource\("BudgetSlider"\)/);
  // 值仍只从数字框进出：滑块把取整后的文本写回 TextBox，保存继续走 SetMessageSettings。
  assert.match(panel, /box\.Text = text;/);
  assert.match(read('launcher/Views/PluginMarketPage.xaml.cs'), /_market\.SetMessageSettings\(info\.Id, json\)/);
  // 纯算术、无 WPF 依赖，net10.0 的 C# 回归才能直接编译验证这套步长规则。
  assert.doesNotMatch(spec, /System\.Windows/);
  // 同一条细滑轨两个页面共用一份定义，不再各写一份。
  assert.match(read('launcher/App.xaml'), /x:Key="BudgetSlider"/);
  assert.doesNotMatch(read('launcher/Views/SettingsPage.xaml'), /x:Key="BudgetSlider"/);
  const registry = JSON.parse(read('src/services/pluginProtocolRegistry.json'));
  assert.deepEqual(registry.settingsSchema.supportedKeywords, ['type', 'properties', 'required',
    'additionalProperties', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'title', 'description',
    'format', 'step', 'items', 'minItems', 'maxItems']);
  assert.deepEqual(registry.settingsSchema.allowedTypes,
    ['object', 'string', 'integer', 'number', 'boolean', 'array']);
  assert.deepEqual(registry.settingsSchema.formats,
    ['text', 'multiline', 'secret', 'color', 'file', 'directory', 'time', 'ranges', 'notice']);
});

test('插件设置的 string 字段按 format 换控件，数组字段是单列列表', () => {
  const panel = read('launcher/PluginDetailPanel.cs');
  // 每种 format 都有对应控件，且都走同一份渲染入口，不做插件自带 DOM。
  for (const fragment of ['PluginSettingFormat.Multiline', 'new PasswordBox', 'ColorPickerWindow',
    'AppFilePicker.OpenFolder', 'new TimeField', 'TimeFieldMode.Ranges', 'PluginSettingFormat.Notice']) {
    assert.ok(panel.includes(fragment), '缺少 format 渲染：' + fragment);
  }
  assert.match(panel, /PluginSettingFormat\.Notice\)[\s\S]{0,160}NoticeBlock/);
  // 选项少时用单选按钮，多了退回下拉（两者都在）。
  assert.match(panel, /node\.EnumValues\.Length <= 4[\s\S]{0,400}EnumRadio/);
  assert.match(panel, /private RadioButton EnumRadio[\s\S]{0,200}new RadioButton/);
  assert.match(panel, /new ComboBox \{ Width = 260/);
  // 数组是单列列表：添加 / 删除 / 上下移，值仍从行文本转回 JSON。
  assert.match(panel, /private void BuildArray/);
  assert.match(panel, /Content = "添加一项"|Ghost\("添加一项"/);
  assert.match(panel, /Ghost\("删除"/);
  assert.match(panel, /internal static bool TryItemValue/);
  // items 是一层对象时画成表格：表头 + 每行每列一个控件，单元格仍走同一套文本转 JSON。
  assert.match(panel, /internal bool HasTable => ItemKind == PluginSettingKind\.Object/);
  assert.match(panel, /private void BuildTable/);
  assert.match(panel, /Ghost\("添加一行"/);
  assert.match(panel, /private StackPanel TableHeader/);
  assert.match(panel, /internal static bool TryCellValue/);
  // 排版：标签左、控件右（两列 Grid），一层 object 分组画成卡片，清除按钮并到提示行里。
  assert.match(panel, /private Grid FieldRow\(PluginSettingNode node, out StackPanel cell\)/);
  assert.match(panel, /new ColumnDefinition \{ Width = new GridLength\(LabelColumnWidth\) \}/);
  assert.match(panel, /Style = Res\("Card"\)/);
  assert.match(panel, /private WrapPanel _hintHost/);
  assert.match(panel, /_hintHost\.Children\.Add\(button\)/);
  // 密钥字段给一次性明文提示，滑块刻度读 author 的 step。
  assert.match(panel, /HasFormat\(document\.Root, PluginSettingFormat\.Secret\)/);
  assert.match(panel, /PluginSliderSpec\.TryCreate\(sliderType, node\.Minimum, node\.Maximum, node\.Step/);
});

test('启动和市场刷新都会替换旧协议插件并显示可重试的结果', () => {
  const main = read('launcher/MainWindow.xaml.cs');
  const page = read('launcher/Views/PluginMarketPage.xaml.cs');
  assert.ok(main.includes('await _pluginMarket.UpgradeLegacyAsync()'));
  assert.match(page, /_market\.UpgradeLegacyAsync\(\(\) => Task\.FromResult\(catalog\)\)/);
  assert.ok(page.includes('LegacyUpgradeStatus.Text = _market.LegacyUpgradeStatus'));
  assert.match(read('launcher/Views/PluginMarketPage.xaml'), /x:Name="LegacyUpgradeStatus"/);
});
