'use strict';

/**
 * 启动器 UI 契约回归测试。
 *
 * 这一组不启动 WPF，也不依赖 Windows：只盯住这次重设计里容易再次踩坏的东西：
 *   1. App.xaml 里的主题画刷和 Appearance.cs 的浅色/深色表必须一一对应；
 *   2. 所有 {DynamicResource X} 都必须能在 App.xaml 找到 X，防止改名后局部不跟主题；
 *   3. 人设页不再有左侧 SubNav；设置页有分类侧栏，且「外观」固定在最后；
 *   4. 卡片不再给内容挂 DropShadowEffect（会把输入框一起投影成竖线）；
 *   5. 滚动条是自定义圆角滑块；输入框/复选框/页面关掉默认焦点虚线；
 *   6. 启动脚本和发布 exe 都在。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const launcher = path.join(root, 'launcher');

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/^\uFEFF/, '');
const readLauncher = (rel) => fs.readFileSync(path.join(launcher, rel), 'utf8').replace(/^\uFEFF/, '');

test('统一提示、确认、输入和文本弹层不创建独立窗口', () => {
  const dialog = readLauncher('AppDialog.cs');
  assert.doesNotMatch(dialog, /new\s+Window\s*\{|\.ShowDialog\s*\(/);
  assert.match(dialog, /root\.Children\.Add\(overlay\)/);
  assert.match(dialog, /root\.Children\.Remove\(overlay\)/);
  assert.match(dialog, /window\.Closed\s*\+=/);
  assert.match(dialog, /new BlurEffect/);
  assert.match(dialog, /SetCurrentValue\(UIElement\.IsEnabledProperty, false\)/);
  assert.match(dialog, /KeyboardNavigationMode\.Cycle/);
  assert.match(dialog, /Keyboard\.FocusedElement == input/);
  assert.match(dialog, /SetName\(close, "关闭弹窗"\)/);
  for (const file of ['Views/SettingsPage.xaml.cs', 'Views/StickerPage.xaml.cs',
    'Views/PersonaPage.xaml.cs', 'Views/PluginMarketPage.xaml.cs', 'Views/DiagPage.xaml.cs',
    'Views/BridgePage.xaml.cs', 'Views/ReminderPage.xaml.cs', 'ColorPickerWindow.cs']) {
    assert.doesNotMatch(readLauncher(file), /ShowDialog\s*\(|new\s+(?:Microsoft\.Win32\.)?(?:OpenFileDialog|SaveFileDialog|Window)\b|:\s*Window\b/, file);
  }
  assert.match(readLauncher('AppFilePicker.cs'), /确认覆盖/);
  const picker = readLauncher('AppFilePicker.cs');
  assert.match(picker, /if \(!save && !folder\) name\.Clear\(\)/);
  assert.match(picker, /path\.PreviewKeyDown/);
  assert.match(picker, /Directory\.Exists\(file\)/);
  assert.match(dialog, /DockPanel\.SetDock\(header, Dock\.Top\)/);
  assert.match(dialog, /DockPanel\.SetDock\(row, Dock\.Bottom\)/);
});

const THEME_KEYS = [
  'Bg', 'BgDeep', 'BgNav', 'BgTop', 'CardBg', 'CardBorder', 'Line', 'LineSoft',
  'Text', 'Text2', 'Muted', 'Dim', 'Accent', 'AccentDim', 'AccentSoft',
  'Ok', 'Warn', 'Bad', 'Idle', 'PrimaryBg', 'PrimaryFg', 'PrimaryHover',
  'GhostBg', 'GhostHover', 'Hover', 'FieldBg', 'FieldBorder', 'PopupBg',
  'ChipBg', 'Surface3', 'TopBtnHover', 'ScrollThumb', 'BackdropTint',
];

const appXaml = readLauncher('App.xaml');
const appearance = readLauncher('Appearance.cs');
const resources = new Set([...appXaml.matchAll(/x:Key="([^"]+)"/g)].map((m) => m[1]));

test('人设读取不覆盖编辑、失败或并发保存；普通滑块保护待保存值', () => {
  const persona = readLauncher('Views/PersonaPage.xaml.cs');
  const settings = readLauncher('Views/SettingsPage.xaml.cs');
  assert.match(persona, /field\.TextChanged \+= OnPersonaTextChanged/);
  assert.match(persona, /_savedRevision != _editRevision/);
  assert.match(persona, /revision != _editRevision/);
  assert.match(persona, /if \(_loadInProgress\) return/);
  assert.match(persona, /状态定时器每两秒调用此方法，不能反复回填表单/);
  assert.doesNotMatch(persona, /if \(_locked\) _saveTimer\.Stop\(\)/);
  assert.match(settings, /if \(sliderPending\) return/);
});

test('App.xaml 里定义了全部主题画刷', () => {
  for (const key of THEME_KEYS) {
    assert.ok(resources.has(key), `App.xaml 缺少画刷 ${key}`);
  }
});

test('所有 {DynamicResource X} 都能在 App.xaml 找到，不会出现半明半暗', () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.xaml')) files.push(full);
    }
  };
  walk(launcher);

  const missing = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    for (const match of text.matchAll(/\{DynamicResource\s+([A-Za-z0-9_]+)\}/g)) {
      if (!resources.has(match[1])) missing.push(`${path.relative(root, file)}: ${match[1]}`);
    }
  }
  assert.deepEqual(missing, [], '存在找不到的 DynamicResource 键');
});

function themeBlock(name) {
  const marker = `${name} = new Dictionary`;
  const start = appearance.indexOf(marker);
  assert.ok(start >= 0, `Appearance.cs 缺少 ${name} 主题表`);
  const end = appearance.indexOf('};', start);
  assert.ok(end > start, `${name} 主题表没有正常结束`);
  return appearance.slice(start, end);
}

function themeKeys(block) {
  return new Set([...block.matchAll(/\["([^"]+)"\]\s*=\s*"#[0-9A-Fa-f]{8}"/g)].map((m) => m[1]));
}

test('浅色/深色主题表都覆盖全部颜色键，且都是 ARGB', () => {
  const light = themeBlock('Light');
  const dark = themeBlock('Dark');
  const lightKeys = themeKeys(light);
  const darkKeys = themeKeys(dark);

  for (const key of THEME_KEYS) {
    assert.ok(lightKeys.has(key), `Light 缺少 ${key}`);
    assert.ok(darkKeys.has(key), `Dark 缺少 ${key}`);
  }
  assert.deepEqual([...lightKeys].sort(), [...darkKeys].sort(), '浅色/深色颜色键必须完全一致');
});

test('切换主题是换资源实例，配合 DynamicResource 才会全窗口刷新', () => {
  assert.match(
    appearance,
    /Application\.Current\.Resources\[kv\.Key\]\s*=\s*new SolidColorBrush\(color\)/,
    '主题切换必须替换 Application.Resources，而不是只改旧画刷'
  );
});

test('顶栏有太阳/月亮开关，背景图有独立图层和模糊', () => {
  const main = readLauncher('MainWindow.xaml');
  assert.ok(main.includes('x:Name="BtnTheme"'), '缺少主题按钮');
  assert.ok(main.includes('Click="OnToggleTheme"'), '主题按钮没接事件');
  assert.ok(main.includes('x:Name="BackdropLayer"'), '缺少背景图层');
  assert.ok(main.includes('x:Name="BackdropImage"'), '缺少背景图 Image');
  assert.ok(main.includes('<BlurEffect'), '背景图应该做模糊，避免抢文字');
});

test('侧栏有官网和赞助入口，链接直连公开地址', () => {
  const main = readLauncher('MainWindow.xaml');
  const code = readLauncher('MainWindow.xaml.cs');
  for (const name of ['BtnWebsite', 'BtnSponsor']) {
    assert.ok(main.includes('x:Name="' + name + '"'), '侧栏缺少按钮：' + name);
  }
  assert.ok(main.includes('Click="OnOpenWebsite"'), '官网按钮没接事件');
  assert.ok(main.includes('Click="OnOpenSponsor"'), '赞助按钮没接事件');
  assert.match(code, /OfficialSite\s*=\s*"https:\/\/bot\.zyyc\.cc\/"/, '官网地址应为正式域名');
  assert.match(code, /SponsorPage\s*=\s*"https:\/\/afdian\.com\/a\/Banan1ce"/, '赞助地址应为团队爱发电主页');
  assert.match(code, /ProcessStartInfo\(url\)\s*\{\s*UseShellExecute\s*=\s*true\s*\}/, '链接应交给系统默认浏览器');
});

test('左下角历史版本从 GitHub 分页读取，只展示已上传的安装包', () => {
  const view = readLauncher('MainWindow.xaml');
  const code = readLauncher('MainWindow.xaml.cs');
  const panel = readLauncher('Views/VersionHistoryPanel.cs');
  const footer = view.split('DockPanel.Dock="Bottom" Margin="12,10,0,0"')[1].split('<ListBox x:Name="Nav"')[0];
  assert.match(footer, /Content="历史版本"[^>]*Click="OnOpenVersionHistory"/);
  assert.match(code, /OnOpenVersionHistory[\s\S]*AppDialog\.ShowContent\("历史版本", new VersionHistoryPanel/);
  assert.match(panel, /"https:\/\/api\.github\.com\/repos\/" \+ Repository \+ "\/releases"/);
  assert.match(panel, /GetArrayLength\(\) < 100/);
  assert.match(panel, /JsonRead\.Str\(asset, "state"\) == "uploaded"/);
  assert.match(panel, /name\.EndsWith\("-setup\.exe"[\s\S]*name\.EndsWith\("\.msi"/);
  assert.match(panel, /if \(files\.Count == 0\) continue/);
  assert.doesNotMatch(panel, /zipball|tarball|\/archive\//);
});

test('表情包、发送方式与语音开关提示前台焦点占用', () => {
  assert.match(readLauncher('Views/StickerPage.xaml'), /发表情包会切到微信前台并占用键盘焦点/);
  assert.match(readLauncher('Views/BridgePage.xaml'), /发表情包、录制语音及发表朋友圈会切到微信前台并占用焦点/);
  assert.match(readLauncher('Views/VoiceSendPage.cs'), /录制并发送语音时，微信需要保持在前台/);
});

test('背景模糊与透明度可调，玻璃面板 + 自动蒙版保证文字可读', () => {
  const main = readLauncher('MainWindow.xaml');
  const code = readLauncher('MainWindow.xaml.cs');
  const settings = readLauncher('Views/SettingsPage.xaml.cs');

  assert.ok(main.includes('x:Name="BackdropBlurEffect"'), '背景模糊效果要能被代码调半径');
  assert.ok(code.includes('BackdropImage.Opacity = Appearance.BackdropOpacity'), '背景图透明度要接到设置');
  assert.ok(code.includes('BackdropBlurEffect.Radius = Appearance.BackdropBlur'), '背景模糊要接到设置');

  for (const member of ['SetBackdropBlur', 'SetBackdropFit', 'SetBackdropOpacity', 'SetSurfaceOpacity', 'BuildPalettes', 'ApplyPalette', 'ApplyTextPalette', 'ResolveTint', 'ApplyTextHalo', 'ApplyGlassSurfaces', 'SetPaletteColor', 'ResetPalette']) {
    assert.ok(appearance.includes(member), 'Appearance.cs 缺少 ' + member);
  }
  assert.match(appearance, /backdropBlur\s*=\s*BackdropBlur/, '模糊度要写进 launcher-ui.json');
  assert.match(appearance, /backdropOpacity\s*=\s*BackdropOpacity/, '透明度要写进 launcher-ui.json');
  assert.match(appearance, /surfaceOpacity\s*=\s*SurfaceOpacity/, '面板不透明度要写进 launcher-ui.json');
  assert.match(appearance, /backdropFit\s*=\s*BackdropFit/, '背景填充要写进 launcher-ui.json');
  assert.match(appearance, /accentColor\s*=\s*AccentOverride/, '主题色要写进 launcher-ui.json');
  // 莫奈取色：从背景图统计色相，而不是写死颜色
  assert.ok(appearance.includes('TryGetMonet') && appearance.includes('Hsv'), '缺少莫奈取色');
  // 卡片从 0 调到上限：默认只留一层淡玻璃，不再盖住背景图
  assert.match(appearance, /\("CardBg", 0\.00, 0\.86\)/, '卡片没有做成可调透明');
  // 文字自带反色描边，面板拉到 0 也能读
  assert.ok(appXaml.includes('x:Key="TextHalo"'), 'App.xaml 缺少文字描边资源');
  assert.match(appXaml, /TargetType="TextBlock"[\s\S]*?Effect" Value="\{DynamicResource TextHalo\}"/, 'TextBlock 没挂描边');

  assert.ok(settings.includes('背景模糊') && settings.includes('背景透明度'), '设置页缺少背景滑块');
  assert.ok(settings.includes('面板不透明度'), '设置页缺少面板不透明度滑块');
  assert.ok(settings.includes('SetBackdropBlur') && settings.includes('SetBackdropOpacity') && settings.includes('SetSurfaceOpacity'), '滑块没接到 Appearance');
});

test('人设页按四层分组，维护与能力开关不再混入角色设置', () => {
  const xaml = readLauncher('Views/PersonaPage.xaml');
  const code = readLauncher('Views/PersonaPage.xaml.cs');
  assert.doesNotMatch(xaml, /\bSubNav\b/, 'PersonaPage.xaml 里还留着 SubNav');
  assert.doesNotMatch(code, /\bSubNav\b/, 'PersonaPage.xaml.cs 里还引用 SubNav');
  for (const name of ['SecPreset', 'SecRelation', 'SecExpression', 'SecMemory']) {
    assert.ok(xaml.includes(`x:Name="${name}"`));
  }
  assert.doesNotMatch(xaml, /OnJumpSection|Tag="Sec/);
  assert.doesNotMatch(code, /OnJumpSection/);
  assert.doesNotMatch(xaml, /FlagsHost|SecFlags|实验开关|ChkLinks/);
  assert.doesNotMatch(code, /LoadFlagsAsync|OnFlagClick|HiddenFlags|ChkLinks|\/api\/features/);
  assert.match(xaml, /Header="自定义补充提示词"/);
  assert.match(xaml, /Header="清空指定对话记忆"/);
  assert.match(xaml, /AutomationProperties.Name="搜索主人联系人"/);
  assert.match(xaml, /昵称或自称不能授予权限/);
  assert.ok(xaml.includes('x:Name="Body"'), '主体滚动区还在');
});

test('实现开关唯一收纳到设置高级组，已有专页能力不再重复', () => {
  const settings = readLauncher('Views/SettingsPage.xaml.cs');
  for (const key of ['envContext', 'relations', 'groupAddressGuard', 'memorySnapshot', 'mediaCleanup']) {
    assert.equal(settings.split(`Path = "features.${key}"`).length - 1, 1);
  }
  assert.doesNotMatch(settings, /Path = "features\.(stickers|plugins|javascriptPlugins)"/);
});

test('所有人设可编辑和打包分享，不再显示新旧版行为开关', () => {
  const xaml = readLauncher('Views/PersonaPage.xaml');
  const code = readLauncher('Views/PersonaPage.xaml.cs');
  const dialog = readLauncher('AppDialog.cs');
  for (const text of ['创建自定义人设', '更新此预设', '重命名', '删除预设']) {
    assert.ok(xaml.includes(text), '预设区缺少按钮：' + text);
  }
  for (const handler of ['OnSavePreset', 'OnUpdatePreset', 'OnRenamePreset', 'OnDeletePreset']) {
    assert.ok(xaml.includes('Click="' + handler + '"'), '按钮没接事件：' + handler);
    assert.ok(code.includes(handler), '代码里没有处理函数：' + handler);
  }
  assert.match(code, /\/api\/persona\/preset\/save/, '另存/复制要走预设保存接口');
  assert.match(code, /\/api\/persona\/preset\/rename/, '改名要走预设重命名接口');
  assert.match(code, /\/api\/persona\/preset\/delete/, '删除要走预设删除接口');
  assert.doesNotMatch(code, /_locked|ApplyPersonaEditState/);
  assert.doesNotMatch(xaml, /ChkNewBehavior|小贴士 · 新旧版区别|新版人设行为/);
  assert.doesNotMatch(code, /ChkNewBehavior|newBehavior/);
  assert.match(xaml, /Content="打包分享".*Click="OnExportPersona"/);
  assert.match(xaml, /Content="仅分享提示词".*Click="OnExportPrompt"/);
  assert.match(code, /OnExportPrompt[\s\S]*ExportPersonaAsync\(true\)/);
  assert.match(code, /\/api\/persona\/export/);
  assert.match(code, /PersonaPackage\.Export/);
  assert.match(code, /if \(!await SaveAllAsync/);
  assert.match(dialog, /public static string Prompt\(/, '另存和改名需要输入框');
  assert.doesNotMatch(xaml, /全部保存/, '人设改为热保存后不该再有保存按钮');
});

test('设置页去掉侧栏和标题，单列铺开，模型/高级模式/外观', () => {
  const xaml = readLauncher('Views/SettingsPage.xaml');
  const code = readLauncher('Views/SettingsPage.xaml.cs');

  assert.ok(!xaml.includes('SettingsNav'), '设置页不该再有分类侧栏');
  assert.ok(!xaml.includes('SelectionChanged="OnSettingsNavChanged"'), '侧栏跳转事件应删掉');
  assert.ok(!xaml.includes('Text="设置"'), '设置页顶部的「设置」标题应去掉');
  assert.ok(xaml.includes('x:Name="SectionsHost"'), '缺少单列卡片容器');
  assert.ok(xaml.includes('x:Name="MainScroll"'), '缺少滚动区');
  assert.ok(xaml.includes('x:Name="KernelHint"'), '内核提示行不该丢');
  assert.ok(xaml.includes('x:Name="StatusText"'), '保存状态行不该丢');

  // 顺序：模型 → 高级模式 → 外观；外观必须最后
  const build = code.slice(code.indexOf('private void BuildOnce()'), code.indexOf('private void AddSection'));
  const order = ['BuildModelSection()', 'BuildAdvancedSection()', 'BuildAppearanceSection()']
    .map((x) => build.indexOf(x));
  assert.ok(order.every((i) => i >= 0), 'BuildOnce 应该显式建 模型/高级模式/外观 三张卡');
  assert.ok(order[0] < order[1] && order[1] < order[2], '顺序必须是 模型 → 高级模式 → 外观');

  // 模型卡三个页签：聊天 / 看图 / 语音
  const modelSection = code.slice(code.indexOf('private Border BuildModelSection()'), code.indexOf('// ── 读写'));
  for (const tab of ['聊天（文本）', '看图（视觉）', '语音']) {
    assert.ok(modelSection.includes(tab), '模型卡缺少页签：' + tab);
  }
  assert.ok(modelSection.includes('语音（识别）') && modelSection.includes('voice.model'), '识别参数应留在模型卡');
  assert.ok(!modelSection.includes('Label = "语音回复"'), '识别页不应显示语音回复开关');

  // 高级模式：一张卡默认收起，含四组
  const advSection = code.slice(code.indexOf('private Border BuildAdvancedSection()'), code.indexOf('private Border BuildAppearanceSection()'));
  assert.match(advSection, /Visibility = Visibility\.Collapsed/, '高级模式默认要收起');
  assert.ok(advSection.includes('MakeTab'), '高级模式要用和模型卡一样的胶囊页签');
  assert.ok(advSection.includes('MarkTab'), '页签选中态要复用同一套样式');
  for (const t of ['群聊', '微信 · 数据与管道', '联网与链接', '高级']) {
    assert.ok(advSection.includes(t) || code.includes('Title = "' + t + '"'), '高级模式缺少分组：' + t);
  }

  // 语音不再单独占一个 Specs 分区
  const specs = code.slice(code.indexOf('private static List<SectionSpec> Specs()'), code.indexOf('private void BuildOnce'));
  // 连续消息收集的两个时间在群聊分组里，保存后由内核热更新
  assert.ok(specs.includes('chat.messageSettleMs'), '缺少连续消息等待设置');
  assert.ok(specs.includes('chat.groupMaxBatchWaitMs'), '缺少群聊最大等待设置');
  const titles = [...specs.matchAll(/Title = "([^"]+)"/g)].map((m) => m[1]);
  assert.ok(titles.length >= 4, `Specs 里应该有多个分组，实际 ${titles.length} 个`);
  assert.ok(!titles.includes('语音'), '语音已并进模型卡，不该再占 Specs 分组');
});

test('「深度思考」开关在模型卡的聊天页里，默认关，读写 settings.thinking', () => {
  const code = readLauncher('Views/SettingsPage.xaml.cs');
  const chatStart = code.indexOf('// ── 聊天面板');
  const voiceStart = code.indexOf('// ── 语音面板');
  assert.ok(chatStart >= 0 && voiceStart > chatStart, '找不到聊天 / 语音面板分界');
  const chatPanel = code.slice(chatStart, voiceStart);
  assert.ok(chatPanel.includes('"深度思考"'), '聊天页缺少深度思考开关');
  assert.ok(chatPanel.includes('思考 token 计入输出预算'), '要说明变慢 / 变贵');
  // 不能再挂 config 的 deepseek.thinking：它会被启动器保存的 settings.thinking 盖掉
  assert.ok(!code.includes('Path = "deepseek.thinking"'), '不要再用 config 的 deepseek.thinking');
  assert.ok(!code.includes('思考（打开后会减慢说话速度）'), '旧语音页开关要删掉');
  // 读写都走 data/settings.json：保存时带 thinking，加载时回填
  assert.ok(code.includes('["thinking"]'), '保存请求要带 thinking');
  assert.ok(code.includes('TryGetProperty("thinking"'), '加载时要回填 thinking');
  // 默认必须是关：DEFAULT_CONFIG 里 thinking=false
  const config = read('src/infra/config.js');
  assert.match(config, /thinking: false/, '默认值应为 false');
});
test('诊断页内置 UIA 自检与数据维护，不用再开 bat', () => {
  const xaml = readLauncher('Views/DiagPage.xaml');
  const code = readLauncher('Views/DiagPage.xaml.cs');
  for (const t of ['UIA 自检', '备份记忆', '恢复记忆', '重置全部']) {
    assert.ok(xaml.includes(t), '诊断页缺少按钮：' + t);
  }
  assert.ok(code.includes('memory-tool.js'), '备份/恢复应该走 memory-tool.js');
  assert.ok(code.includes('factory-reset.ps1'), '重置全部应该走 factory-reset.ps1');
  assert.match(code, /await _sup\.StopAllAsync\(\)[\s\S]*WaitForPortClosedAsync/, '恢复/重置前必须异步停止并确认端口关闭');
  assert.ok(xaml.includes('uia-check.py') || code.includes('uia-check.py'), 'UIA 自检入口');
  assert.equal((code.match(/AppDialog\.Confirm\(/g) || []).length >= 2, true, '重置全部必须两次应用内确认');
  // 命令行工具要给启动器吐 JSON 列表
  const tool = readLauncher('../scripts/memory-tool.js');
  assert.match(tool, /--json/, 'memory-tool list 要支持 --json');
});

test('诊断页检查微信和桥接的权限，独立检查微信 UIA', () => {
  const code = readLauncher('Views/DiagPage.xaml.cs');
  assert.doesNotMatch(code, /AddCheck\("管理员权限", admin/);
  assert.match(code, /AddCheck\("微信桥接权限", permissionOk, permissionDetail\)/);
  assert.match(code, /WechatPermission\.ReadWechatElevation\(boundWechatPid\)/);
  assert.match(code, /s\.BrOnline \? s\.BrElevated : launcherElevated/);
  assert.match(code, /null => \("ℹ", "Muted"\)/);
  assert.match(code, /AddCheck\("UIA 可用", s\.BrUia,/);
});

test('卡片不再把 DropShadowEffect 挂在内容上，避免竖线/糊字', () => {
  const start = appXaml.indexOf('<Style TargetType="Border" x:Key="Card">');
  assert.ok(start >= 0, '找不到 Card 样式');
  const end = appXaml.indexOf('</Style>', start);
  const card = appXaml.slice(start, end);
  assert.doesNotMatch(card, /Effect\s*=/, 'Card 不能挂 Effect，否则会投影里面的控件');
});

test('滚动条是自定义圆角滑块，页面/输入控件关掉默认焦点虚线', () => {
  assert.ok(appXaml.includes('x:Key="ScrollThumbStyle"'), '缺少滚动条滑块样式');
  assert.ok(appXaml.includes('<Track x:Name="PART_Track"'), '滚动条没有自定义 Track');
  assert.match(appXaml, /TargetType="ScrollBar"/);
  assert.match(appXaml, /TargetType="CheckBox"[\s\S]*?FocusVisualStyle" Value="\{x:Null\}"/, 'CheckBox 还留着焦点虚线');
  assert.match(appXaml, /TargetType="TextBox"[\s\S]*?FocusVisualStyle" Value="\{x:Null\}"/, 'TextBox 还留着焦点虚线');
  assert.match(readLauncher('Views/SettingsPage.xaml'), /FocusVisualStyle="\{x:Null\}"/, '设置页 FocusVisualStyle 没关');
});

test('所有文本输入框共用一套 TextBox 模板，聚焦加粗边框不会裁字', () => {
  const boxStart = appXaml.indexOf('<Style TargetType="TextBox">');
  assert.ok(boxStart >= 0, '找不到全局 TextBox 样式');
  const box = appXaml.slice(boxStart, appXaml.indexOf('</Style>', boxStart));
  assert.match(box, /MinHeight" Value="(3[2-9]|[4-9]\d)"/, '输入框最小高度太小，行高会被裁');
  assert.match(box, /Padding" Value="\d+,[4-9]"/, '输入框上下内边距不够，聚焦边框会削字');
  assert.doesNotMatch(box, /PART_ContentHost[^>]*VerticalAlignment="\{TemplateBinding VerticalContentAlignment\}"/,
    'PART_ContentHost 不能再绑 VerticalAlignment，否则内容会被压成一条并裁字');
  const moments = readLauncher('Views/MomentsPage.xaml');
  assert.doesNotMatch(moments, /<TextBox[^>]*Height="\d+"/, '朋友圈输入框还在写死高度，应交给全局样式');
  assert.doesNotMatch(moments, /<TextBox[^>]*VerticalContentAlignment=/, '朋友圈输入框还在单独设垂直对齐');
  const number = readLauncher('NumberField.cs');
  const time = readLauncher('TimeField.cs');
  assert.ok(!number.includes('VerticalContentAlignment ='), 'NumberField 不应再单独改垂直对齐');
  assert.ok(!time.includes('VerticalContentAlignment ='), 'TimeField 不应再单独改垂直对齐');
});

test('时间输入统一走 TimeField：日记用 Clock，搭话用 Ranges，设置页能改全局时区', () => {
  const field = readLauncher('TimeField.cs');
  assert.ok(field.includes('TryNormalizeClock') && field.includes('TryNormalizeRanges'), 'TimeField 缺少统一解析入口');
  // 解析核心放在 WPF-free 的 PluginSettingFormats 里（插件设置面板保存时要按同一套规则归一化），
  // TimeField 现在只做转发；24:00 与全角冒号的规则跟着实现走，两处不能各写一份。
  const formats = readLauncher('PluginSettingFormat.cs');
  assert.match(field, /PluginSettingFormats\.TryNormalizeClock/, 'TimeField 应该复用共享解析');
  assert.match(formats, /24:00/, '时间段结束点应该支持 24:00');
  assert.match(formats, /Replace\('：', ':'\)/, '24:00 的全角冒号也应规范化');
  const xaml = readLauncher('Views/ReminderPage.xaml');
  assert.match(xaml, /<ui:TimeField[^>]*x:Name="TxtDiaryTime"[^>]*Mode="Clock"/, '日记时间没用 TimeField(Clock)');
  assert.match(xaml, /<ui:TimeField[^>]*x:Name="TxtCareWindows"[^>]*Mode="Ranges"/, '搭话时间段没用 TimeField(Ranges)');
  const code = readLauncher('Views/ReminderPage.xaml.cs');
  assert.ok(code.includes('TxtDiaryTime.TryRead') && code.includes('TxtCareWindows.TryRead'), '保存时应该走 TimeField.TryRead');
  const settings = readLauncher('Views/SettingsPage.xaml.cs');
  assert.ok(settings.includes('Path = "env.timezone"'), '设置页缺少全局时区');
});

test('微信桥接页可选择图片取图方式并自动保存', () => {
  const xaml = readLauncher('Views/BridgePage.xaml');
  const code = readLauncher('Views/BridgePage.xaml.cs');
  assert.match(xaml, /SelectionChanged="OnImageFetchChanged"/);
  assert.match(xaml, /微信预览优先（默认）" Tag="preview"/);
  assert.match(xaml, /清晰优先（本地缓存）" Tag="clear"/);
  assert.match(code, /\["imageFetchMode"\] = mode/);
  assert.match(code, /JsonRead\.Str\(wx, "imageFetchMode"\) == "clear" \? "clear" : "preview"/);
});

test('表情包前台发送提示与文字发送模式分别标明', () => {
  const stickers = readLauncher('Views/StickerPage.xaml');
  const bridge = readLauncher('Views/BridgePage.xaml');
  assert.match(stickers, /Text="仅前台发送"/);
  assert.match(bridge, /Text="文字发送方式"/);
});

test('开启朋友圈发表后桥接显示仅前台并锁定，关闭后恢复原选项', () => {
  const moments = readLauncher('Views/MomentsPage.xaml');
  const bridge = readLauncher('Views/BridgePage.xaml.cs');
  const view = readLauncher('Views/BridgePage.xaml');
  assert.match(moments, /启用朋友圈发表（强制前台）/);
  assert.match(view, /朋友圈已开启，微信强制前台发送/);
  assert.match(bridge, /JsonRead\.Bool\(JsonRead\.Prop\(cfg, "moments"\), "publishFeatureEnabled"\)/);
  assert.match(bridge, /CmbSend\.SelectedIndex = momentsForeground \|\| !enabled \? 1 : \(fallback \? 0 : 2\)/);
  assert.match(bridge, /CmbSend\.IsEnabled = !momentsForeground/);
  assert.match(bridge, /await LoadConfigAsync\(forceRefresh: true\)/);
  assert.match(bridge, /if \(_loading \|\| !CmbSend\.IsEnabled \|\| CmbSend\.SelectedIndex < 0\) return/);
});

test('表情包「打开总目录」在离线/功能关闭时也能落到 data\\stickers，并用 explorer 参数打开', () => {
  const code = readLauncher('Views/StickerPage.xaml.cs');
  assert.match(code, /Path\.Combine\(_sup\.DataDir,\s*"stickers"\)/, '根目录要有本地兜底，不能只依赖内核');
  assert.ok(code.includes('Arguments = "\\"" + target + "\\""'), '目录打开要用 explorer 的 Arguments 字符串');
  assert.ok(code.includes('Arguments = "/select,\\"" + target + "\\""'), '定位单图要用 /select, 参数');
  assert.doesNotMatch(code, /UseShellExecute\s*=\s*true\s*\};\s*psi\.ArgumentList/, 'UseShellExecute=true 不能配 ArgumentList');
});

test('主动搭话页有独立黑白名单入口，UIA 自检输出强制 UTF-8', () => {
  const xaml = readLauncher('Views/ReminderPage.xaml');
  const code = readLauncher('Views/ReminderPage.xaml.cs');
  assert.match(xaml, /x:Name="BtnCarePolicy"[\s\S]*OnOpenCarePolicy/);
  assert.match(xaml, /黑白名单/);
  assert.match(code, /OnOpenCarePolicy[\s\S]*new ChatPolicyWindow/);
  const diag = readLauncher('Views/DiagPage.xaml.cs');
  assert.match(diag, /PYTHONIOENCODING/);
  assert.match(diag, /PYTHONUTF8/);
  const check = fs.readFileSync(path.join(root, 'scripts', 'tools', 'uia-check.py'), 'utf8');
  assert.match(check, /reconfigure\(encoding="utf-8"/);
});

test('启动器不再使用系统 MessageBox，统一走应用内 AppDialog', () => {
  const files = fs.readdirSync(path.join(root, 'launcher'), { recursive: true })
    .filter((rel) => String(rel).endsWith('.cs'));
  for (const rel of files) {
    const text = fs.readFileSync(path.join(root, 'launcher', String(rel)), 'utf8');
    assert.equal(text.includes('MessageBox.Show'), false, '还在用系统弹窗：launcher/' + rel);
  }
  assert.ok(fs.existsSync(path.join(root, 'launcher', 'AppDialog.cs')));
});

test('新版 exe 都在仓库里', () => {
  for (const rel of ['WhaleLauncher.exe', 'launcher/publish/WhaleLauncher.exe']) {
    const file = path.join(root, rel);
    assert.ok(fs.existsSync(file), `缺少 ${rel}`);
    assert.ok(fs.statSync(file).size > 100000, `${rel} 看起来不是完整 exe`);
  }
});

test('图标接好了：csproj 的 exe 图标 + 窗口图标 + 安装包图标', () => {
  const csproj = readLauncher('WhaleLauncher.csproj');
  assert.match(csproj, /<ApplicationIcon>Assets\\app\.ico<\/ApplicationIcon>/, 'csproj 没有 ApplicationIcon');
  assert.match(csproj, /<Resource Include="Assets\\app\.ico"\s*\/>/, 'app.ico 没当 WPF 资源，窗口 Icon 会找不到');

  const win = readLauncher('MainWindow.xaml').slice(0, 800);
  assert.match(win, /Icon="Assets\/app\.ico"/, 'MainWindow 没挂窗口图标');

  const ico = path.join(launcher, 'Assets', 'app.ico');
  assert.ok(fs.existsSync(ico), '缺少 launcher/Assets/app.ico');
  const head = fs.readFileSync(ico).subarray(0, 4);
  assert.deepEqual([...head], [0x00, 0x00, 0x01, 0x00], 'app.ico 不是 ICO 文件');
  assert.ok(fs.statSync(ico).size > 20000, 'app.ico 太小，多半只有单尺寸');

  const iss = read('installer/whale.iss');
  assert.match(iss, /SetupIconFile=\{#SrcDir\}\\launcher\\Assets\\app\.ico/, '安装包没有 SetupIconFile');
});

test('启动按钮自动检查/转换旧记忆，失败即时可见且 durable 收据后才删 runner', () => {
  const sup = readLauncher('RuntimeSupervisor.cs');
  const settings = readLauncher('Views/SettingsPage.xaml.cs');
  const win = readLauncher('MainWindow.xaml.cs');
  assert.match(settings, /启动时会自动检查并转换旧记忆/, '旧手动确认文案必须更新');
  assert.match(settings, /RunAutoMemoryUpgradeAsync\(\)/);
  assert.doesNotMatch(settings, /AppDialog\.Confirm\([^)]*离线转换记忆/s, '自动流程不应再要求确认');
  assert.match(sup, /upgrade-maintenance\.js/);
  assert.match(sup, /--auto-upgrade/);
  assert.match(sup, /MaintainBackupsAsync/);
  assert.match(sup, /LastStartFailure/);
  assert.match(sup, /durable == null \|\| durable\.Status != "idle"/, 'done 后必须 durable idle 才放行');
  assert.match(sup, /private void RemoveRunnerIfEligible\(MemoryUpgradeStatus status\)[\s\S]{0,260}!status\.RunnerCleanupEligible/);
  assert.match(sup, /ReparsePoint/, 'scripts 父目录重解析点必须拒绝删除');
  assert.match(sup, /HasInstallerMarker/);
  assert.match(sup, /unins000\.exe/);
  assert.doesNotMatch(sup, /Delete\([^)]*import-4\.0/, '在线导入脚本必须保留');
  assert.doesNotMatch(sup, /status\.Version == status\.TargetVersion[\s\S]{0,160}在线导入/, 'pending 不得退回在线导入');
  const start = sup.slice(sup.indexOf('public async Task StartAllAsync'), sup.indexOf('public void RestartBridge'));
  assert.match(start, /AutoForStartCoreAsync\(\);[\s\S]*?StartNodeCore\(\)/, '自动转换必须在启动内核之前');
  assert.match(start, /if \(!upgrade\.Ok\)[\s\S]*?return;/, '失败时不得继续启动内核/桥接');
  assert.match(win, /LastStartFailure/);
  assert.match(win, /AppDialog\.Show\(this, startFailure/, '启动失败必须即时弹窗');
  assert.doesNotMatch(win, /_sup\.StartNode\(/, '真实启动按钮统一走 StartAllAsync');
});

test('离线记忆转换与更新入口互斥，强制退出前复查 data 锁', () => {
  const win = readLauncher('MainWindow.xaml.cs');
  const sup = readLauncher('RuntimeSupervisor.cs');
  assert.match(sup, /internal DataLockInfo InspectDataLock\(\)/, '启动器缺少只读锁检查');
  assert.match(sup, /\.data\.lock/, '锁文件名必须与 Node 迁移模块一致');
  assert.match(sup, /记忆正在转换，暂不能启动内核/, 'StartNode 被迁移锁挡住时要有提示');
  assert.match(sup, /DataLockState\.GuardStale/, '死恢复守卫必须单独诊断');
  assert.match(sup, /程序不会自动删除/, 'UI 只能给人工指引，不能自动删锁文件');
  assert.match(win, /MigrationProcessActive/, '关窗只拦活迁移/恢复，不拦孤儿守卫');
  assert.match(sup, /UpdateInProgress/);
  assert.match(win, /if \(_sup\.MemoryMigrationRunning \|\| _sup\.MigrationLockActive\(out _\)\)/);
  assert.match(win, /_sup\.UpdateInProgress = true;/);
  assert.match(win, /_sup\.UpdateInProgress = false;/);
  assert.ok((win.match(/更新暂缓退出/g) || []).length >= 2, '两处 Shutdown 前都要复查');
  assert.ok((win.match(/Application\.Current\.Shutdown\(\);/g) || []).length >= 2);
});

// ── 启动器主题包（纯 JSON，v1）────────────────────────────────
// 边界检查保持粗粒度：只锁“能力范围”和对外契约，不锁具体实现写法；
// 真正的解析/拒绝行为由 tests/launcher/ThemeChecks 编译并执行 ThemePackage 来验证。
const themeSource = readLauncher('LauncherTheme.cs');
const appearanceSource = readLauncher('Appearance.cs');
const settingsSource = readLauncher('Views/SettingsPage.xaml.cs');
const dialogSource = readLauncher('AppDialog.cs');
const marketSource = readLauncher('Views/PluginMarketPage.xaml.cs');

test('主题包是独立的纯 JSON 数据源：不扩插件协议、不加载执行体、不碰 WPF', () => {
  assert.ok(fs.existsSync(path.join(launcher, 'LauncherTheme.cs')), '缺少主题包解析器 launcher/LauncherTheme.cs');
  assert.ok(themeSource.includes('JsonDocument.Parse'), '主题包必须走 System.Text.Json 解析');
  for (const forbidden of ['XamlReader', 'Assembly.Load', 'Process.Start', 'HttpClient', 'WebClient',
    'plugin.json', 'whale-plugin', 'System.Windows', 'Application.Current']) {
    assert.equal(themeSource.includes(forbidden), false, '主题解析不该出现：' + forbidden);
  }
  assert.ok(themeSource.includes('SchemaVersion = 1'), '主题包需要自己的 schema 版本');
});

test('主题只认有界语义 token，安全信号色与顶栏不在其中', () => {
  assert.match(themeSource, /internal static readonly string\[\] ColorTokens =[\s\S]*?"accent"[\s\S]*?"field"[\s\S]*?\};/);
  for (const reserved of ['"ok"', '"warn"', '"bad"', 'PrimaryBg', 'TopBtnHover', 'BgTop']) {
    assert.equal(themeSource.includes(reserved), false, '主题色白名单不该包含：' + reserved);
  }
  assert.match(themeSource, /internal static readonly string\[\] FontFamilies =[\s\S]*?Microsoft YaHei UI[\s\S]*?SimSun/);

  const overlay = appearanceSource.slice(appearanceSource.indexOf('WithThemeColors'), appearanceSource.indexOf('private static Color KeepAlpha'));
  assert.ok(overlay.length > 200, '找不到主题色叠加层');
  for (const protectedKey of ['next["Ok"]', 'next["Warn"]', 'next["Bad"]', 'next["BgTop"]', 'next["PrimaryBg"]', 'next["BackdropTint"]']) {
    assert.equal(overlay.includes(protectedKey), false, '主题不该覆盖受保护画刷：' + protectedKey);
  }
});

test('主题包字段有硬上限，未知字段整包拒绝', () => {
  assert.match(themeSource, /MaxBytes = 64 \* 1024/);
  assert.match(themeSource, /MinScale = 0\.85/);
  assert.match(themeSource, /MaxScale = 1\.15/);
  assert.match(themeSource, /MinCorner = 0/);
  assert.match(themeSource, /MaxCorner = 24/);
  assert.match(themeSource, /TextContrast = 4\.5/);
  assert.match(themeSource, /AccentContrast = 3\.0/);
  assert.match(themeSource, /RejectUnknown\(root, TopKeys/);
  assert.match(themeSource, /RejectUnknown\(colors, ColorTokens/);
  // id 不参与路径：写盘只用一个固定文件名
  assert.match(themeSource, /FileName = "launcher-theme\.json"/);
  assert.match(appearanceSource, /Path\.Combine\(AppContext\.BaseDirectory, "data", LauncherThemes\.FileName\)/);
});

test('外观页只预览当前主题并跳转插件市场，安装与启停统一由插件卡片管理', () => {
  // 外观页保留预览和入口跳转，不再提供独立的导入 / 应用 / 停用。
  for (const text of ['去插件市场管理主题', '主题由「插件市场 → 已安装」统一安装、启用、停用和卸载', '这里只预览当前主题']) {
    assert.ok(settingsSource.includes(text), '外观页缺少新入口文案：' + text);
  }
  assert.ok(settingsSource.includes('RenderThemePreview('), '外观页要保留当前主题预览');
  assert.ok(settingsSource.includes('LauncherThemes.ColorTokens'), '预览要按语义 token 展示色块');
  for (const retired of ['导入主题包…', '停用并恢复内置', 'LauncherThemes.TryLoadFile(',
    'Appearance.SetThemePackage(', 'Appearance.ClearThemePackage(']) {
    assert.equal(settingsSource.includes(retired), false, '外观页不该再有独立主题管理：' + retired);
  }

  // 插件市场卡片负责安装（含旧版独立主题迁移）、启用/停用和卸载。
  for (const anchor of ['ThemeActive(info)', 'Appearance.SetThemePackage(', 'Appearance.ClearThemePackage(',
    'Appearance.SetThemeOwner(', 'MigrateLegacyTheme(', 'InstallThemePackage(', '纯数据主题']) {
    assert.ok(marketSource.includes(anchor), '插件市场缺少主题管理锚点：' + anchor);
  }
  for (const action of ['"启用"', '"停用"', '"卸载"']) {
    assert.ok(marketSource.includes(action), '主题卡片缺少操作入口：' + action);
  }
  assert.match(marketSource, /info\.IsTheme[\s\S]{0,1200}Appearance\.ClearThemePackage/,
    '主题卡片的停用要恢复内置外观');
  assert.ok(marketSource.includes('外观设置页只提供预览，管理统一走插件卡片'), '启用结果要说明管理入口');
});

test('授权、更新、安全确认的弹窗用局部内置资源与主题隔离', () => {
  // 受保护弹窗把内置画刷与尺寸挂到卡片上：子树里的颜色、字体、圆角、内边距、hover 都局部命中
  assert.ok(dialogSource.includes('Appearance.DialogSafeResources()'), '受保护弹窗缺少内置资源字典');
  assert.ok(dialogSource.includes('Appearance.DefaultFontFamily'), '受保护弹窗要重置字体');
  assert.ok(dialogSource.includes('Appearance.DefaultFontSize'), '受保护弹窗要重置基准字号');
  // 自带内容的弹层（恢复记忆、发言范围等）不跟主题
  assert.match(dialogSource, /allowTheme: false/);
  // 授权 / 安全确认能显式标记为 critical
  assert.match(dialogSource, /bool critical = false/);
  assert.ok(settingsSource.includes('critical: true'), '删除 Key / 重置这类确认要标记 critical');
  assert.ok(readLauncher('Views/PluginMarketPage.xaml.cs').includes('critical: true'), '3 级授权确认要标记 critical');
  assert.ok(readLauncher('Views/DiagPage.xaml.cs').includes('critical: true'), '恢复出厂确认要标记 critical');
  assert.ok(readLauncher('MainWindow.xaml.cs').includes('critical: true'), '更新确认要标记 critical');
});

test('尺寸 token 写进 App.xaml 且能被 Appearance 运行时重写', () => {
  const chromeBlock = appearanceSource.slice(
    appearanceSource.indexOf('internal static readonly string[] ChromeKeys'),
    appearanceSource.indexOf('// 拖滑块会高频触发 Changed'));
  const keys = [...chromeBlock.matchAll(/"([A-Za-z]+)"/g)].map((m) => m[1]);
  assert.ok(keys.length >= 15, 'ChromeKeys 数量不对：' + keys.length);
  for (const key of keys) {
    assert.ok(appXaml.includes(`x:Key="${key}"`), 'App.xaml 缺少尺寸 token：' + key);
    assert.ok(appearanceSource.includes(`"${key}"`), 'Appearance 缺少该尺寸 token 的默认值或重写');
  }
  const used = new Set();
  for (const rel of ['App.xaml', 'MainWindow.xaml']) {
    const text = readLauncher(rel);
    for (const match of text.matchAll(/\{DynamicResource\s+((?:FontSize|Radius|Pad)[A-Za-z]+)\}/g)) used.add(match[1]);
  }
  for (const key of used) assert.ok(keys.includes(key), 'DynamicResource 用了未登记的尺寸 token：' + key);
  assert.ok(used.size >= 15, '尺寸 token 没接到样式上：' + used.size);
});

test('没有主题包时保持内置外观（默认值与窗口一致）', () => {
  assert.match(appearanceSource, /DefaultFontFamily = "Microsoft YaHei UI, Segoe UI"/);
  assert.match(appearanceSource, /DefaultFontSize = 12\.5/);
  assert.ok(readLauncher('MainWindow.xaml').includes('FontFamily="Microsoft YaHei UI, Segoe UI"'), '窗口默认字体应与 Appearance 默认值一致');
  assert.ok(readLauncher('MainWindow.xaml').includes('FontSize="12.5"'), '窗口默认字号应与 BaseFontSize 一致');
  // 主题只在实际生效（HasTheme）时才影响字号 / 间距；不可用时整包回到内置值
  assert.match(appearanceSource, /HasTheme => _theme != null && _themeActive/);
  assert.match(appearanceSource, /FontScale =>[^;]*HasTheme/);
  assert.match(appearanceSource, /SpacingScale =>[^;]*HasTheme/);
  // 顶栏继续用主题本色，主题包不参与
  assert.ok(readLauncher('MainWindow.xaml.cs').includes('Appearance.TopBarColor(k)'));
});

test('主题不影响左导航和页面结构', () => {
  for (const forbidden of ['Nav.Items', 'NavEntry', 'CreatePage', 'NavKeys', 'Sidebar', 'ShowDialog']) {
    assert.equal(themeSource.includes(forbidden), false, '主题解析不该碰导航/页面：' + forbidden);
  }
  assert.ok(fs.existsSync(path.join(root, 'tests', 'launcher', 'ThemeChecks', 'ThemeChecks.csproj')), '缺少主题解析器测试工程');
});

test('3 级插件卡片与详情都说明聊天数据范围与受限边界', () => {
  const page = readLauncher('Views/PluginMarketPage.xaml.cs');
  assert.match(page, /3 级聊天访问：/);
  assert.match(page, /读当前会话消息/);
  assert.match(page, /系统提示词或最近 12 条历史/);
  assert.match(page, /受限 Wasm，不能联网、读写文件或执行命令/);
  const detail = read('launcher/PluginDetailPanel.cs');
  assert.ok(detail.length > 0);
});
