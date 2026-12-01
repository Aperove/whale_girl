'use strict';

/**
 * 状态页底部的「求 Star」细条。
 *
 * 两道门：
 *   1. 源码契约（便宜、CI 必跑）：细条挂在 StatusPage 第 6 行、默认收起、两个交互都在，
 *      左栏有常驻入口，链接指向公开仓库而不是开发镜像；判定阈值和持久化方式不能偷偷改。
 *   2. 行为回归：C# 工程 tests/launcher/StarPromptChecks 编译 launcher/StarPrompt.cs 跑假时间边界，
 *      登记在 scripts/test-tasks.json 里（和 Checks、PageSectionChecks 一样按任务在 Windows 上跑）。
 *
 * 为什么关心这些：这条东西是「求 Star」，用户一旦被烦到就会永久忽略。
 * 所以「新装不问、只有全绿满 3 天且收到过消息才问、× 了永不再问」是契约，不是实现细节。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/^\uFEFF/, '');

const STAR = read('launcher/StarPrompt.cs');
const STATUS_XAML = read('launcher/Views/StatusPage.xaml');
const STATUS_CS = read('launcher/Views/StatusPage.xaml.cs');
const MAIN_XAML = read('launcher/MainWindow.xaml');
const MAIN_CS = read('launcher/MainWindow.xaml.cs');

test('Star 细条挂在状态页最下面一行，默认收起，两个交互都在', () => {
  assert.match(STATUS_XAML, /<Border x:Name="StarStrip" Grid\.Row="5"/, '细条不在第 6 行（最近动态下面）');
  assert.match(STATUS_XAML, /x:Name="StarStrip"[\s\S]{0,400}Visibility="Collapsed"/, '细条默认必须是收起的');
  assert.match(STATUS_XAML, /x:Name="BtnStarGo"[\s\S]{0,300}Click="OnStarGo"/, '缺少「去点 Star」按钮');
  assert.match(STATUS_XAML, /x:Name="BtnStarClose"[\s\S]{0,300}Click="OnStarDismiss"/, '缺少关闭按钮');
  assert.match(STATUS_XAML, /如果鲸鲸帮到了你[\s\S]{0,40}点个 Star/, '细条文案被改掉了');
  // 第 6 行必须是 Auto：窗口变矮时先压最近动态，不把细条挤没
  assert.match(STATUS_XAML, /<RowDefinition Height="\*" \/>\s*<RowDefinition Height="Auto" \/>/, '第 6 行不是 Auto');
});

test('显隐只看 StarPrompt 的判定，界面不自己算天数', () => {
  assert.match(STATUS_CS, /SyncStarPrompt\(s\)/, 'Apply 里没有接细条的显隐');
  assert.match(STATUS_CS, /StarPrompt\.Observe\(_star, allReady, s\.StReceived > 0, now\)/, '没有观察首次全绿/首次消息');
  assert.match(STATUS_CS, /StarPrompt\.ShouldAsk\(_star, now\)/, '显隐没走 ShouldAsk');
  assert.match(STATUS_CS, /if \(StarPrompt\.Observe\([^)]*\)\) StarPrompt\.Save\(_starPath, _star\)/, '首次时间没有落盘');
  // 界面里不该出现「3 天」这种魔法数字，阈值只在 StarPrompt 一处
  assert.doesNotMatch(STATUS_CS, /FromDays\(3\)/, '天数阈值写到了界面里');
});

test('点 × 与点「去点 Star」都会记住，并立刻收起', () => {
  assert.match(STATUS_CS, /OnStarDismiss[\s\S]{0,400}StarPrompt\.Dismiss\(_star, DateTimeOffset\.Now\)[\s\S]{0,200}StarPrompt\.Save/,
    '关闭没有落盘');
  assert.match(STATUS_CS, /OnStarGo[\s\S]{0,400}StarPrompt\.MarkClicked\(_star, DateTimeOffset\.Now\)[\s\S]{0,200}StarPrompt\.Save/,
    '点击没有落盘');
  assert.match(STATUS_CS, /OnStarGo[\s\S]{0,600}Process\.Start\(new ProcessStartInfo\(StarPrompt\.RepositoryUrl\) \{ UseShellExecute = true \}\)/,
    '点击没有用系统浏览器打开仓库');
  const dismissBlock = STATUS_CS.split('private void OnStarDismiss')[1].split('private void OnStarGo')[0];
  assert.match(dismissBlock, /StarStrip\.Visibility = Visibility\.Collapsed/, '关闭后没有立刻收起');
});

test('左栏保留一个常驻入口，点 × 之后也找得到', () => {
  assert.match(MAIN_XAML, /x:Name="BtnStar"[\s\S]{0,300}Click="OnOpenStar"/, '左栏缺少常驻 Star 入口');
  assert.match(MAIN_CS, /OnOpenStar\(object sender, RoutedEventArgs e\)\s*=>\s*OpenExternal\(StarPrompt\.RepositoryUrl/, 
    '常驻入口没有复用 OpenExternal + 同一个仓库地址');
});

test('判定阈值与仓库地址只在一处；换仓库会立刻被发现', () => {
  assert.match(STAR, /RepositoryUrl = "https:\/\/github\.com\/Banan1cee\/whale_girl"/, 'Star 链接不是公开仓库');
  assert.doesNotMatch(STAR, /whale_gril/, '不要指向开发镜像 whale_gril');
  assert.match(STAR, /TimeSpan\.FromDays\(3\)/, '3 天门槛被改了');
  assert.match(STAR, /state\.DismissedAt != default \|\| state\.ClickedAt != default/, '答过之后没有彻底闭嘴');
  // 落盘必须原子：tmp + Move，断电不会留半截 JSON
  assert.match(STAR, /var temporary = path \+ "\.tmp";[\s\S]{0,200}File\.Move\(temporary, path, overwrite: true\)/,
    '状态文件不是原子写');
  // 坏文件不能把启动器带崩
  assert.match(STAR, /catch\s*\{[\s\S]{0,120}\}/, '读取失败没有兜底');
});

test('细条不是可配置区块：不能被页面外观配置藏掉', () => {
  assert.doesNotMatch(STATUS_XAML, /StarStrip[\s\S]{0,80}PageSectionBinding/, '细条不该混进区块配置');
  const bindings = STATUS_CS.split('SectionBindings =>')[1].split(';')[0];
  assert.doesNotMatch(bindings, /StarStrip/, '细条不该绑到页面区块（否则改外观会把它藏掉）');
});

test('C# 行为回归登记在统一测试清单里，不会变成没人跑的孤儿工程', () => {
  const plan = JSON.parse(read('scripts/test-tasks.json'));
  const task = plan.tasks.find((item) => item.id === 'launcher-star-prompt-checks');
  assert.ok(task, 'scripts/test-tasks.json 缺少 launcher-star-prompt-checks 任务');
  assert.deepEqual(task.projects, ['tests/launcher/StarPromptChecks/StarPromptChecks.csproj']);
  assert.ok(task.commands[0].includes('tests/launcher/StarPromptChecks/StarPromptChecks.csproj'));
  assert.equal(task.platform, 'win32', '启动器回归只在 Windows 上跑');
  assert.ok(fs.existsSync(path.join(ROOT, 'tests/launcher/StarPromptChecks/Program.cs')), '缺少 C# 回归源码');
  // 和 Checks / PageSectionChecks 一样不进 CI 主链路，发布前按任务跑（node scripts/test-tasks.js --task ...）
  assert.equal(task.ci, false);
});
