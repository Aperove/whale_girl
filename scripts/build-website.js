'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { render } = require('./render-website-releases');
const { describeError } = require('../src/infra/errors');
const { validateSupport } = require('./website-support');
const APP = 'https://github.com/Banan1cee/whale_girl';
const MARKET = 'https://github.com/Banan1cee/whale-girl-plugins';
const ORIGIN = 'https://bot.zyyc.cc/';
const INDEXES = new Set(['index-v5.json', 'index-personas.json']);
const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });
const e = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const date = value => dateFormat.format(new Date(value));
const link = (href, text, className = 'text-link') => `<a class="${className}" href="${e(href)}" target="_blank" rel="noopener noreferrer">${e(text)} <span aria-hidden="true">↗</span></a>`;
const isRelease = item => item && !item.draft && item.tag_name && item.published_at && Number.isFinite(Date.parse(item.published_at));

function starPrompt() {
  return `<div class="star-prompt"><div><strong>喜欢鲸鲸的话，送我们一颗小星星吧 ✦</strong><p>在 GitHub 点亮 Star，就是对开源创作的一份鼓励。免费使用，无需 Star 也能下载。</p></div>${link(APP, '去 GitHub 点个 Star', 'button secondary')}</div>`;
}

function withGitHub(html, data) {
  const count = Number.isSafeInteger(data.stars) && data.stars >= 0 ? new Intl.NumberFormat('en-US').format(data.stars) : '—';
  const label = count === '—' ? 'Star 数量暂不可用' : `${count} Stars，随官网部署更新`;
  const button = `<a class="github-button" href="${APP}" target="_blank" rel="noopener noreferrer" aria-label="GitHub · ${label}" title="${label}"><span>GitHub</span><span class="github-stars"><span aria-hidden="true">☆</span> ${count}</span></a>`;
  return html.replace('<div class="nav-actions">', `<div class="nav-actions">${button}`);
}

function releaseSlug(tag) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(tag)) throw new Error('发行版本标识无效');
  return tag;
}

function releaseTitle(item) { return String(item.name || item.tag_name); }
function size(bytes) {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MiB` : `${(bytes / 1024).toFixed(1)} KiB`;
}

function withoutComments(text) {
  const fragments = [];
  let cursor = 0;
  for (;;) {
    const start = text.indexOf('<!--', cursor);
    if (start === -1) { fragments.push(text.slice(cursor)); break; }
    fragments.push(text.slice(cursor, start));
    // 保留边界，避免删除后将两侧碎片重新拼成 HTML 标记；输出仍须逐段转义。
    fragments.push('\n');
    const end = text.indexOf('-->', start + 4);
    if (end === -1) break;
    cursor = end + 3;
  }
  return fragments.join('');
}

function notes(body) {
  // 不执行发行说明中的 HTML，也不将第三方 Markdown 链接变成可执行 URL。
  const lines = withoutComments(String(body || '此版本未提供更新说明，请查看 GitHub 发行页。')).split(/\r?\n/);
  let code = false;
  let list = false;
  let headingIndex = 0;
  const headings = [];
  const result = [];
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (list) { result.push('</ul>'); list = false; }
      result.push(code ? '</code></pre>' : '<pre><code>'); code = !code; continue;
    }
    if (code) { result.push(e(line) + '\n'); continue; }
    const bullet = /^\s*(?:[-*+]\s+|\d+\.\s+)(.*)$/.exec(line);
    if (bullet) {
      if (!list) { result.push('<ul>'); list = true; }
      result.push(`<li>${e(bullet[1])}</li>`); continue;
    }
    if (list) { result.push('</ul>'); list = false; }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      const id = `note-${headingIndex++}`;
      headings.push({ id, title: heading[1] });
      result.push(`<h2 id="${id}">${e(heading[1])}</h2>`);
    }
    else if (/^>/.test(line)) result.push(`<blockquote>${e(line.replace(/^>\s?/, ''))}</blockquote>`);
    else if (line.trim()) result.push(`<p>${e(line)}</p>`);
  }
  if (list) result.push('</ul>');
  if (code) result.push('</code></pre>');
  return { html: result.join('\n'), headings };
}

function header(prefix, current) {
  const nav = [['', '首页'], ['downloads/', '下载中心'], ['guide/', '使用教程'], ['plugins/', '插件市场'], ['support/', '支持我们'], ['team/', '团队']];
  return `<a class="skip" href="#main">跳转到主要内容</a><header class="header"><nav class="nav wrap" aria-label="主导航">
    <a class="brand" href="${prefix}" aria-label="鲸鲸首页"><img class="brand-icon" src="${prefix}images/launcher-icon.png" alt="" width="256" height="256"><span>鲸鲸 <span class="brand-en">Whale Girl</span></span></a>
    <button class="menu-toggle icon-button" aria-label="打开导航" aria-expanded="false" aria-controls="nav-links"><span></span><span></span></button>
    <div class="nav-links" id="nav-links">${nav.map(([route, text]) => `<a href="${prefix}${route}"${route === current ? ' aria-current="page"' : ''}>${text}</a>`).join('')}</div>
    <div class="nav-actions"><button id="theme-toggle" class="icon-button" aria-label="切换明暗主题"><svg class="sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg><svg class="moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11Z"/></svg></button><a class="button small" href="${prefix}downloads/">免费下载 <span aria-hidden="true">↗</span></a></div>
  </nav></header>`;
}

function footer(prefix) {
  return `<footer class="footer wrap"><div class="footer-top"><a class="brand" href="${prefix}"><img class="brand-icon" src="${prefix}images/launcher-icon.png" alt="" width="256" height="256">鲸鲸 <span class="brand-en">Whale Girl</span></a><span>A little whale in your digital world.</span>${link(APP, 'GitHub')}</div><div class="footer-bottom"><span>© <span id="year">2026</span> Whale Girl. 开源，让美好继续发生。</span><div><a href="${prefix}support/transparency/">打赏公示</a>${link(`${APP}/blob/main/docs/PRIVACY.md`, '隐私说明')}${link(`${APP}/blob/main/LICENSE`, '开源许可')}</div></div></footer>`;
}

function layout(route, title, description, content, current) {
  const depth = route.split('/').filter(Boolean).length;
  const prefix = depth ? '../'.repeat(depth) : './';
  const page = route.startsWith('downloads/') && depth > 1 ? 'release' : route.startsWith('plugins/') && depth > 1 ? 'plugin' : depth > 1 ? 'transparency' : route.split('/')[0];
  return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#191c1a"><meta name="description" content="${e(description)}"><title>${e(title)} — 鲸鲸 Whale Girl</title><link rel="canonical" href="${ORIGIN}${route}"><link rel="icon" href="${prefix}images/launcher-icon.png" type="image/png"><script src="${prefix}theme.js"></script><link rel="stylesheet" href="${prefix}style.css"><link rel="stylesheet" href="${prefix}pages.css"><link rel="stylesheet" href="${prefix}polish.css"><script src="${prefix}site-motion.js" defer></script><script src="${prefix}site.js" defer></script></head><body class="content-page page-${page}" data-page="${page}">${ambient()}${header(prefix, current)}<main id="main" class="wrap page-main">${pageBrand(prefix, page)}${content}</main>${footer(prefix)}</body></html>\n`;
}

function pageBrand() {
  return '';
}

function ambient() {
  return '<div class="site-ambient" aria-hidden="true"><div class="ambient-glow"></div><svg viewBox="0 0 1400 700" preserveAspectRatio="none"><path class="current current-one" d="M-100 430C200 80 650 850 1500 150"/><path class="current current-two" d="M-100 500C350 150 800 780 1500 240"/><path class="current current-three" d="M-100 550C500 250 900 730 1500 340"/></svg><i class="ambient-dot dot-a"></i><i class="ambient-dot dot-b"></i><i class="ambient-dot dot-c"></i></div>';
}

function intro(kicker, title, description) {
  return `<div class="page-intro"><div><p class="eyebrow">${e(kicker)}</p><h1>${title}</h1></div><p class="page-lead">${description}</p></div>`;
}

function guidePage() {
  return intro('使用教程', '让鲸鲸回你第一条微信', '从下载、配置模型到微信里收到回复。已装好的用户也可以直接跳到对应功能。') + `
  <article class="guide-content prose">
    <nav class="info-panel" aria-label="本页教程目录">
      <h2>本页目录</h2>
      <div class="inline-links"><a href="#install">下载与安装</a><a href="#model">配置模型</a><a href="#wechat-bridge">接入微信</a><a href="#first-reply">测试第一条回复</a><a href="#troubleshooting">常见问题</a><a href="#phone-control">手机远程控制</a><a href="#plugins">安装插件</a><a href="#data">备份与隐私</a><a href="#recovery">升级与恢复</a></div>
    </nav>

    <section class="page-section" aria-labelledby="install">
      <h2 id="install">下载与安装</h2>
      <p>准备一台 Windows 10 或 11 电脑、已登录的微信 4.x 桌面版，以及一个可用的模型 API Key。第一次建议用微信小号和测试群。</p>
      <ol class="steps">
        <li>打开<a href="../downloads/">下载中心</a>，选择最新正式发行，在发行文件里下载以 <code>-setup.exe</code> 结尾的 Windows 安装包。</li>
        <li>运行安装包。安装路径建议使用英文，例如 <code>D:\\whale-girl</code>。安装包自带运行环境。</li>
        <li>从桌面打开「鲸鲸」。已有旧版的用户可先阅读<a href="#data">备份与更新说明</a>。</li>
      </ol>
    </section>

    <section class="page-section" aria-labelledby="model">
      <h2 id="model">配置模型</h2>
      <ol class="steps">
        <li>以 DeepSeek 为例，在<a href="https://api-docs.deepseek.com/zh-cn/">DeepSeek 官方 API 文档</a>点「申请一个 API key」，登录平台创建并复制 Key。</li>
        <li>打开「设置 → API 接入 → 聊天」，在「服务商」选择 DeepSeek，填入 API Key，选择可用的模型。使用其他服务商时，选择对应的预设并填写它的 Key。</li>
        <li>保存设置。模型调用按你选择的服务商规则计费，分享截图或日志前请遮住 Key。</li>
      </ol>
    </section>

    <section class="page-section" aria-labelledby="wechat-bridge">
      <h2 id="wechat-bridge">接入微信</h2>
      <ol class="steps">
        <li>在同一台电脑登录要让鲸鲸使用的微信账号。微信和鲸鲸以同一级别的权限运行，通常双击正常打开两个程序即可。</li>
        <li>在鲸鲸的「微信桥接」页选择刚登录的账号，点右上角「启动」。</li>
        <li>打开「状态」，确认内核和桥接均已运行。回到「设置」点「测试连通」，看到「模型调用成功」后，再测试微信回复。首次测试时保持微信窗口可用，避免最小化。</li>
      </ol>
    </section>

    <section class="page-section" aria-labelledby="first-reply">
      <h2 id="first-reply">测试第一条回复</h2>
      <p>把机器人账号和另一个微信号放进同一个测试群。用另一个号在群里实际选中并 <strong>@ 机器人账号</strong>，发一句「在吗？」。看到机器人账号在群里发出回复，就完成了第一次配置。</p>
      <p>想先限制发言范围，可在「微信桥接 → 发言范围」把测试群加入白名单，并开启仅允许白名单会话发言。暂停时在启动器点「停止」。</p>
    </section>

    <section class="page-section" aria-labelledby="troubleshooting">
      <h2 id="troubleshooting">常见问题</h2>
      <details><summary>微信账号没识别，或者桥接起不来</summary><p>先确认微信已在同一台电脑登录，微信和鲸鲸以同一级别权限运行。回到「微信桥接」检查账号选择和日志，再启动一次。</p></details>
      <details><summary>桥接在运行，但鲸鲸没回复</summary><p>先从另一个微信号在测试群实际 @ 机器人账号，确认测试群在允许发言范围内。再看日志有没有收到这条消息，以及模型请求是否报错。鉴权报错时核对服务商与 Key，余额或限流报错时检查服务商账户。</p></details>
      <details><summary>日志显示生成了回复，微信里没有消息</summary><p>确认电脑没有锁屏、微信窗口没有最小化，且桥接绑定的是测试群里的机器人账号。查看「微信桥接」日志里的发送结果。</p></details>
      <p>还卡住时，打开「诊断 → 导出日志」，提交鲸鲸版本、微信版本和复现步骤。发送前检查日志及截图里的账号、Key 和聊天原文。<a href="${APP}/issues">去 GitHub 反馈</a></p>
    </section>

    <section class="page-section" aria-labelledby="phone-control">
      <h2 id="phone-control">手机远程控制</h2>
      <p>适用于包含手机控制台的鲸鲸版本，例如 4.2.0。使用普通权限启动微信和鲸鲸，电脑与手机要能加入同一个 Tailscale 网络。</p>
      <ol class="steps">
        <li>安装时保留「安装手机远程控制」。打开安装目录中的「手机远程控制」文件夹。如果希望让手机启动内核，在鲸鲸「状态 → 主机」勾选「允许手机启动内核」。</li>
        <li>在电脑双击「1 - 下载或安装 Tailscale」。手机也安装 Tailscale，确认两台设备已连接到同一个网络。</li>
        <li>双击「2 - 一键打开控制台」，记下配对 Key，保持窗口开启。再双击「3 - 一键复制手机访问地址」，按提示完成首次授权。</li>
        <li>在手机浏览器打开复制的地址，输入配对 Key。能看到「主机」状态，就完成配对。配对 Key 只在自己的设备上使用。</li>
      </ol>
      <details><summary>手机打不开地址，或电脑显示离线</summary><p>检查手机的 Tailscale 已连接，并确认电脑在线且第 2 步窗口仍开着。遇到 DNS 错误时核对手机的 Tailscale DNS 设置。电脑睡眠或断网会让控制台离线，锁屏也会影响依赖截图的功能。</p></details>
      <p><a href="${APP}/blob/main/tools/remote-console/README.md">查看手机控制的完整排障说明</a></p>
    </section>

    <section class="page-section" aria-labelledby="plugins">
      <h2 id="plugins">安装插件</h2>
      <p>在<a href="../plugins/">插件市场</a>查看插件用途、权限和最低客户端版本。然后在鲸鲸启动器的「插件市场」安装，也可以下载 ZIP 后选择「从本地安装」。根据插件卡片提示启用并配置。</p>
      <p>完整系统权限的 JavaScript 插件需要单独授权。授权前核对作者和用途。</p>
    </section>

    <section class="page-section" aria-labelledby="data">
      <h2 id="data">备份、更新与隐私</h2>
      <p>更新前请退出启动器、内核和桥接，复制完整安装目录到另一处。至少保存完整 <code>data/</code>（包含记忆、<code>data/config.json</code>、<code>data/plugins/</code>）以及旧版根目录的 <code>config.json</code>（若存在）。常规更新可在启动器里点「检查更新」。备份可能包含聊天、记忆、配置和密钥，请仅保存在自己的设备上。</p>
      <p>记忆保存在本机。调用配置好的云模型时，模型请求会发往对应服务商。详见<a href="${APP}/blob/main/docs/PRIVACY.md">鲸鲸隐私政策</a>。</p>
    </section>
    <section class="page-section" aria-labelledby="recovery">
      <h2 id="recovery">从 4.2.1 升级到 4.3：更新与恢复</h2>
      <p>以下流程适用于 4.3。请先核对下载中心的正式发布版本；开发中的版本不等于已发布版本。</p>
      <ol>
        <li><strong>更新前备份。</strong>退出鲸鲸及桥接，复制完整安装目录，并保留这份升级前的完整备份。不要只备份启动器 EXE，也不要让两个版本同时使用同一份数据。</li>
        <li><strong>安装并首次启动。</strong>从启动器检查更新，或在<a href="../downloads/">下载中心</a>下载官方安装包并选择原安装目录。安装器保留用户数据，但首次启动会转换旧记忆，并扫描旧协议插件。</li>
        <li><strong>等待记忆转换。</strong>首次启动会在内核和桥接启动前自动检查旧记忆，校验备份 <code>data/backups/memory-pre-v3-*.zip</code>，默认保留 30 天。它只覆盖记忆文件，不能替代完整备份，也不包含全部配置和插件。转换失败时会保留备份、原目录和提示信息并阻止启动，下次启动自动重试；不要直接删除数据或锁文件。</li>
        <li><strong>确认插件更新。</strong>旧协议插件会先停用，再按相同 ID、相同作者寻找兼容的新协议包；旧包与设置先备份到 <code>data/backups/plugin-pre-protocol/</code>。兼容设置自动保留，不兼容设置保存在备份中并提示重新配置。更新后需在插件设置中重新确认权限。断网或没有新版时保持停用，在插件市场点刷新重试。</li>
        <li><strong>检查实际使用。</strong>核对模型与微信配置、记忆数量和插件设置，测试一条私聊回复，确认正常后再继续使用；妥善保留升级前备份。</li>
      </ol>
      <h3>更新失败或需要手工恢复旧版</h3>
      <ol>
        <li>完全退出启动器、内核与桥接，把当前完整目录另存，保留升级后新增的数据与错误提示。</li>
        <li>优先恢复升级前复制的整个安装目录；也可从<a href="../downloads/">官网下载历史安装包</a>安装到单独目录，再恢复与该版本配套的升级前完整数据和配置。</li>
        <li>只启动恢复后的一个实例，核对配置、记忆与微信连接。不要将升级后的新记忆格式直接覆盖给旧程序，也不要混合新旧插件目录。</li>
      </ol>
      <p>只有记忆 ZIP 时，请先解压到独立临时目录核对内容；它不能还原完整安装环境。没有升级前完整备份时，保留当前数据并联系项目维护者，根据提示排查，避免反复覆盖。启动器不再提供历史版本入口，恢复说明和历史下载统一在官网维护。</p>
    </section>
  </article>`;
}

function searchFilters(label, placeholder, selects = '') {
  return `<div class="filter-bar" data-filters hidden><label class="search-field">${e(label)}<input type="search" placeholder="${e(placeholder)}" autocomplete="off"></label>${selects}</div><p class="filter-status" id="filter-status" role="status" aria-live="polite"></p>`;
}

function selectFilter(label, key, options) {
  return `<label>${e(label)}<select data-key="${key}"><option value="">全部</option>${options.map(([value, text]) => `<option value="${e(value)}">${e(text)}</option>`).join('')}</select></label>`;
}

function teamCards(team, prefix, preview = false) {
  return `<div class="team-grid">${team.members.map(member => `<article class="person-card"><div class="person-heading"><img class="person-avatar" src="${prefix}images/team/${e(member.login)}.png" alt="" width="96" height="96" loading="lazy"><div><h${preview ? '3' : '2'}>${e(member.login)}</h${preview ? '3' : '2'}><p class="person-role">${e(member.role)}</p></div></div>${preview ? '' : `<blockquote>${e(member.message)}</blockquote>`}${link(`https://github.com/${member.login}`, 'GitHub')}</article>`).join('')}</div>`;
}

function downloads(releases, latest) {
  const years = [...new Set(releases.map(item => date(item.published_at).slice(0, 4)))].sort().reverse();
  return intro('DOWNLOAD / RELEASE ARCHIVE', '把鲸鲸带回你的日常。', '最新正式版、完整更新记录与历史安装文件，都在这里。')
    + starPrompt()
    + `<div class="download-overview"><section class="highlight-panel"><div><span class="tag"><span class="live-dot"></span>最新正式发行</span><h2>${e(releaseTitle(latest))}</h2><p>发布于 ${date(latest.published_at)} · Windows · ${latest.assets?.length || 0} 个发行文件</p><a class="button" href="./${releaseSlug(latest.tag_name)}/">查看下载与更新说明 <span aria-hidden="true">↗</span></a></div><span class="release-mark" aria-hidden="true">${e(latest.tag_name.replace(/^v/, ''))}</span></section><aside class="install-brief info-panel"><p class="eyebrow">FIRST HELLO</p><h2>三步，开始相处。</h2><ol><li>下载对应版本的安装文件</li><li>准备微信账号与模型 API Key</li><li>在桌面启动器中配置并启动</li></ol><a class="text-link" href="../guide/#install">阅读安装教程 <span aria-hidden="true">↗</span></a></aside></div>`
    + `<section class="page-section" aria-labelledby="history-heading"><div class="section-heading"><div><p class="eyebrow">RELEASE ARCHIVE</p><h2 id="history-heading">下载历史</h2></div>${link(`${APP}/releases`, 'GitHub 发行记录')}</div>`
    + searchFilters('搜索版本', '版本号或更新标题', selectFilter('发布年份', 'year', years.map(year => [year, year])) + selectFilter('发行类型', 'kind', [['stable', '正式版'], ['preview', '预览版']]))
    + `<div class="archive-list">${releases.map(item => `<article class="archive-row" data-filter-item data-search="${e(item.tag_name + ' ' + releaseTitle(item))}" data-year="${date(item.published_at).slice(0, 4)}" data-kind="${item.prerelease ? 'preview' : 'stable'}"><div class="archive-version"><span class="timeline-dot"></span><strong>${e(item.tag_name)}</strong><span>${item.prerelease ? '预览版' : item.tag_name === latest.tag_name ? '最新正式版' : '正式版'}</span></div><div class="archive-description"><h3><a href="./${releaseSlug(item.tag_name)}/">${e(releaseTitle(item))}</a></h3><span>${item.assets?.length || 0} 个发行文件</span></div><time datetime="${date(item.published_at)}">${date(item.published_at)}</time><a class="text-link" href="./${releaseSlug(item.tag_name)}/" aria-label="查看 ${e(item.tag_name)} 下载页面">版本详情 <span aria-hidden="true">↗</span></a></article>`).join('')}</div><p class="empty-state" id="filter-empty" hidden>没有找到符合条件的版本，试试其他关键词。</p></section>`;
}

function releasePage(item, latest) {
  const slug = releaseSlug(item.tag_name);
  const renderedNotes = notes(item.body);
  const assets = (item.assets || []).filter(asset => {
    try {
      const url = new URL(asset.browser_download_url);
      return url.protocol === 'https:' && url.origin === 'https://github.com' && !url.username && !url.password
        && url.pathname.startsWith(`/Banan1cee/whale_girl/releases/download/${encodeURIComponent(item.tag_name)}/`)
        && Number.isSafeInteger(asset.size) && asset.size >= 0;
    } catch { return false; }
  });
  return `<a class="back-link" href="../">← 全部发行版本</a>`
    + starPrompt()
    + intro(item.prerelease ? 'PREVIEW RELEASE' : 'WHALE GIRL / RELEASE', e(releaseTitle(item)), `<time datetime="${date(item.published_at)}">${date(item.published_at)}</time> · ${item.prerelease ? '预览版' : '正式版'}`)
    + (item.prerelease ? '<div class="notice">这是预览版本，可能存在不稳定行为。安装前请备份配置与数据。</div>' : item.tag_name !== latest.tag_name ? '<div class="notice">这是历史版本，可能缺少后续修复。恢复旧版前请阅读<a href="../../guide/#recovery">升级与恢复步骤</a>，并使用配套的升级前完整备份。</div>' : '')
    + `<div class="release-layout"><section class="release-notes"><p class="eyebrow">WHAT CHANGED</p><h2>完整更新说明</h2>${renderedNotes.html}</section>
      <aside class="release-downloads info-panel"><p class="eyebrow">OFFICIAL RELEASE FILES</p><h2>下载 ${e(slug)}</h2><p>选择这个版本的官方发行文件。Windows 安装包通常以 <code>-setup.exe</code> 结尾。</p>
      <div class="asset-list">${assets.length ? assets.map(asset => `<article class="asset-row"><div><h3>${e(asset.name)}</h3><p>${size(asset.size)}</p>${/^sha256:[a-f0-9]{64}$/i.test(asset.digest || '') ? `<p class="hash">SHA-256 <code>${e(asset.digest.slice(7))}</code></p>` : ''}</div>${link(asset.browser_download_url, '下载文件', 'button secondary')}</article>`).join('') : '<p class="empty-state">此版本未附带可下载文件，请查看原始发行页。</p>'}</div>
      <p>如提供 <code>SHA256SUMS.txt</code>，请一并下载并核对。</p><div class="stack-links">${link(`${APP}/releases/tag/${encodeURIComponent(slug)}`, '原始发行页')}${link(`${APP}/blob/main/docs/DOWNLOAD.md`, '下载与校验指南')}</div>
      <nav class="note-toc" aria-label="更新说明目录"><h3>本页目录</h3>${renderedNotes.headings.map(heading => `<a href="#${heading.id}">${e(heading.title)}</a>`).join('')}</nav></aside></div>`;
}

function pluginKind(item) { return item.Kind === 'persona' ? 'persona' : 'plugin'; }
const kinds = { persona: '人设预设', plugin: '插件' };

function atLeastVersion(value, minimum) {
  const parts = String(value).replace(/^v/i, '').split('.');
  if (!parts.every(part => /^\d+$/.test(part))) return false;
  const floor = minimum.split('.').map(Number);
  for (let i = 0; i < Math.max(parts.length, floor.length); i += 1) {
    const difference = Number(parts[i] || 0) - (floor[i] || 0);
    if (difference) return difference > 0;
  }
  return true;
}

function validatePlugins(plugins, commit) {
  if (!Array.isArray(plugins) || !/^[a-f0-9]{40}$/.test(commit)) throw new Error('插件市场快照无效');
  const ids = new Set();
  return plugins.map(item => {
    if (!/^[a-z][a-z0-9-]{0,79}$/.test(item.Id) || ids.has(item.Id)) throw new Error('插件 ID 无效或重复');
    ids.add(item.Id);
    if (!INDEXES.has(item.SourceIndex) || ![1, 5].includes(item.Api) || !item.Name || !item.Author
      || !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(item.Version) || !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(item.MinAppVersion)
      || (item.MaxAppVersion !== undefined && !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(item.MaxAppVersion))
      || !/^[a-f0-9]{64}$/i.test(item.Sha256)) throw new Error(`插件清单无效：${item.Id}`);
    // 兼容上界和分段范围只做展示与核对，不参与下载校验；写错不如不写，所以格式和先后顺序都要挡。
    if (item.MaxAppVersion !== undefined && !atLeastVersion(item.MaxAppVersion, item.MinAppVersion)) {
      throw new Error(`插件兼容区间无效：${item.Id}`);
    }
    if (item.AppCompatibility !== undefined) {
      const ranges = item.AppCompatibility;
      if (!Array.isArray(ranges) || ranges.length < 1 || ranges.length > 2
        || ranges.some(range => !range || ![1, 2].includes(range.appEpoch)
          || !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(range.minAppVersion)
          || (range.maxAppVersion !== undefined && (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(range.maxAppVersion)
            || !atLeastVersion(range.maxAppVersion, range.minAppVersion))))
        || new Set(ranges.map(range => range.appEpoch)).size !== ranges.length) {
        throw new Error(`插件兼容范围无效：${item.Id}`);
      }
    }
    const persona = item.Kind === 'persona';
    if (item.SourceIndex !== (persona ? 'index-personas.json' : 'index-v5.json')
      || (item.Kind && !['plugin', 'persona'].includes(item.Kind))
      || (persona && item.Api !== 1) || (!persona && (item.Api !== 5 || !item.Level || ![1, 2, 3, 4].includes(item.Level)))) {
      throw new Error(`插件类型与目录不符：${item.Id}`);
    }
    if (item.Hooks || item.Permissions) throw new Error(`旧接口字段不能进入市场目录：${item.Id}`);
    if (item.Level === 1 && !atLeastVersion(item.MinAppVersion, '4.3.0')) throw new Error(`插件最低客户端须为 4.3.0 或以上：${item.Id}`);
    const packageName = `${item.Id}-${item.Version}.zip`;
    const validDownloads = [`https://raw.githubusercontent.com/Banan1cee/whale-girl-plugins/main/packages/${packageName}`, `https://raw.githubusercontent.com/Banan1cee/whale-girl-plugins/${commit}/packages/${packageName}`];
    if (!validDownloads.includes(item.Download)) throw new Error(`插件下载地址无效：${item.Id}`);
    return { ...item, Download: validDownloads[1] };
  });
}

function pluginCards(plugins, prefix = './') {
  return `<div class="plugin-grid" data-motion-list>${plugins.map((item, index) => `<article class="plugin-card" data-filter-item data-order="${index}" data-name="${e(item.Name)}" data-author="${e(item.Author)}" data-kind="${pluginKind(item)}" data-search="${e([item.Name, item.Id, item.Author, item.Description].join(' '))}"><div class="card-top"><span class="plugin-emblem" aria-hidden="true">${pluginKind(item) === 'persona' ? 'P' : 'W'}<i></i></span><span class="tag">${kinds[pluginKind(item)]}</span><span class="plugin-api">等级 ${e(String(item.Level ?? "-"))}</span></div><h${prefix === './' ? '2' : '3'}><a href="${prefix}${item.Id}/">${e(item.Name)}</a></h${prefix === './' ? '2' : '3'}><p class="plugin-id">${e(item.Id)}</p><p class="plugin-description">${e(item.Description)}</p><dl class="plugin-meta"><div><dt>作者</dt><dd>${e(item.Author)}</dd></div><div><dt>版本</dt><dd>${e(item.Version)}</dd></div><div><dt>${item.MaxAppVersion ? '兼容客户端' : '最低客户端'}</dt><dd>${e(item.MaxAppVersion ? `${item.MinAppVersion} – ${item.MaxAppVersion}` : item.MinAppVersion)}</dd></div></dl><a class="text-link" href="${prefix}${item.Id}/">了解与下载 <span aria-hidden="true">↗</span></a></article>`).join('')}</div>`;
}

function pluginAuthorEntry() {
  const prompt = "从 Banan1cee/whale-girl-plugins 的 scripts/skills/whale-plugin-author 安装鲸鲸插件作者 skill。\n先解析 main 的完整提交并记录，优先使用现有 skill-installer，不覆盖已有版本，不安装或启用任何插件。\n安装后用 $whale-plugin-author 帮我制作：【填写你的需求】。\n先明确制作范围，优先 0–3 级，必要能力确实不足才用 4 级；4 级仍不足时才定向调查源码，不擅自修改宿主。\n交付源码、构建方式、测试、安装 ZIP、权限说明和未验证事项，不自动真实发送或投稿。";
  return `<section id="author-skill" class="page-section author-skill" aria-labelledby="author-skill-title">
    <div><h2 id="author-skill-title">让 AI 帮你制作插件。</h2><p>把需求交给编码 AI，用官方 whale-plugin-author 从模板开始，完成构建、测试和打包。默认不需要下载鲸鲸宿主源码。</p>
    <p>优先 0–3 级，必要能力不足才用 4 级；4 级仍不足，先列缺口再定向调查，不擅自修改宿主。</p>
    <div class="inline-links">${link('https://github.com/Banan1cee/whale-girl-plugins/tree/main/scripts/skills/whale-plugin-author', '查看官方 Skill')}${link(`${APP}/blob/main/docs/插件作者入门.md`, '阅读作者入门')}</div></div>
    <div class="author-skill-start"><h3>复制提示词，填写你的需求。</h3><p>Skill 是编码 AI 的作者工具，不是安装到鲸鲸的插件。需支持文件和构建工具的编码 AI；不是给聊天机器人发消息。</p>
    <details open><summary>安装与制作提示词</summary><pre id="author-skill-prompt">${e(prompt)}</pre></details>
    <button type="button" class="button secondary" data-copy-prompt="author-skill-prompt" hidden>复制安装与制作提示词</button><p class="copy-status" data-copy-status role="status" aria-live="polite"></p>
    <p>只制作，不自动启用、真实发送或投稿。whale-plugin/1 需 4.3.0 及兼容客户端，正式发行以<a href="../downloads/">下载中心</a>为准。</p></div>
  </section><script src="../author-skill.js" defer></script>`;
}

function pluginsPage(plugins, data) {
  const categories = [['', '全部插件'], ...Object.entries(kinds)];
  return intro('DISCOVER / COMMUNITY PLUGINS', '给鲸鲸，更多可能。', '人设、工具与消息扩展。找到适合自己的那一款，在桌面客户端中安装与管理。')
    + pluginAuthorEntry()
    + `<div class="catalog-layout"><aside class="catalog-sidebar"><p class="eyebrow">EXPLORE</p><h2>插件市场 <span>${plugins.length}</span></h2><div class="category-choices">${categories.map(([key, label]) => `<button type="button" data-kind-choice="${key}" aria-pressed="${key === ''}"><span>${label}</span><span>${key ? plugins.filter(item => pluginKind(item) === key).length : plugins.length}</span></button>`).join('')}</div><div class="sidebar-note"><span class="live-dot"></span> 同一来源快照<p>版本、作者与下载包均可追溯；收录不等于安全保证。</p></div>${link(`${MARKET}/blob/main/README.md`, '提交你的插件')}</aside><section class="catalog-content" aria-label="插件目录">`
    + searchFilters('搜索插件', '名称、用途、作者或插件 ID', selectFilter('插件类型', 'kind', Object.entries(kinds)) + '<label>排序<select data-sort><option value="catalog">目录顺序</option><option value="name">名称 A–Z</option><option value="author">作者 A–Z</option></select></label>')
    + (plugins.length ? pluginCards(plugins) : '<p class="empty-state">暂时没有已收录插件，欢迎提交你的作品。</p>')
    + '<p class="empty-state" id="filter-empty" hidden>没有找到符合条件的插件，试试其他关键词或类型。</p></section></div>'
    + `<section class="page-section split-panel"><div><p class="eyebrow">HOW IT WORKS</p><h2>先看清，再安装。</h2><ol class="steps"><li>打开插件详情，核对功能、权限和所需客户端版本。</li><li>在鲸鲸桌面启动器的「插件市场」安装；也可下载 ZIP，选择「从本地安装」。</li><li>在插件卡片中启用，并在「设置」内配置和使用。安装不等于授权。</li></ol></div><div class="info-panel"><h3>你的创意，也可以在这里。</h3><p>人设 ZIP 可以直接分享，无需 GitHub 账号。公开投稿通过市场仓库提交；没有账号也可请协作者代交。</p>${link(`${MARKET}/blob/main/README.md`, '阅读投稿指南')}${link(`${MARKET}/pulls`, '前往市场仓库')}</div></section>`
    + `<section class="page-section prose"><h2>收录不是安全保证。</h2><p>校验、模拟测试和 GitHub 签署不代表无毒保证，也不是现实实名认证。安装前请核对来源、权限与版本，备份数据并谨慎启用。</p><p>新安全门禁须先合并市场检测流程并设为必需检查后才生效，具体版本以 Actions 报告为准。客户端尚未自动验证 GitHub 签署证明或远程撤回名单。</p><p>API 3 Wasm 消息插件适用于 4.1.0 起的兼容客户端，不提供 Node.js、文件、网络或定时能力。JavaScript API 4 从 4.1.2 起支持，发布前仅供开发测试，以 GitHub Releases 为准；它不是沙箱，具有完整系统权限，实验总开关默认关闭，必须逐个确认后启用。更新后需要重新授权。</p><div class="inline-links">${link(`${MARKET}/tree/${data.sourceCommit}`, '查看本次目录快照')}${link(`${MARKET}/actions`, '检测记录')}${link(`${APP}/blob/main/docs/插件免责声明.md`, '第三方插件风险说明')}${link(`${APP}/blob/main/docs/插件协议.md`, '插件协议（whale-plugin/1）')}</div><p>目录同步时间：${date(data.fetchedAt)}</p></section>`;
}

function pluginDetail(item, data) {
  const kind = pluginKind(item);
  const activation = kind === 'persona' ? '启用后，在插件卡片「设置」预览人设，并确认应用。'
    : '启用时按等级确认授权；停用即撤销授权，更新后需重新启用。';
  const fields = [
    ['ID', item.Id], ['作者', item.Author], ['版本', item.Version], ['类型', kinds[kind]],
    ['等级', `${item.Level ?? '-'} 级`],
    ['兼容客户端', item.MaxAppVersion ? `${item.MinAppVersion} – ${item.MaxAppVersion}` : `${item.MinAppVersion} 及以上`],
    ['许可证', item.License || '目录未声明'],
  ];
  return '<a class="back-link" href="../">← 浏览全部插件</a>'
    + intro(kinds[kind], e(item.Name), e(item.Description))
    + (kind === 'plugin' && item.Level === 4 ? `<div class="notice"><strong>4 级插件拥有完整系统权限。</strong>只启用信任的作者；停用或卸载不能撤销已经完成的操作。${atLeastVersion(data.latest.tag_name, item.MinAppVersion) ? '' : '所需客户端功能尚未正式发布，当前仅供开发测试；以 GitHub Releases 实际版本为准。'}</div>` : '')
    + `<div class="detail-grid"><div>
      <section class="info-panel"><h2>安装与使用</h2><ol class="steps">
        <li>核对客户端构建支持此插件所需的 API 与权限；最低声明版本是 ${e(item.MinAppVersion)}${item.MaxAppVersion ? `，最高声明版本是 ${e(item.MaxAppVersion)}` : ''}。</li>
        <li>下载 ZIP，在鲸鲸「插件市场 → 从本地安装」选择文件，不需要解压。</li>
        <li>${activation}</li></ol>${link(item.Download, '下载插件 ZIP', 'button')}
        <p class="notice">网页仅提供浏览和下载，不会连接你的本机程序。消息插件须核对具体客户端构建；开发版能力不等于旧客户端已支持。</p>
      </section>
      <section class="page-section"><h2>权限与数据</h2>
        ${kind === 'plugin' ? `<p>${e(item.Level ?? '-')} 级插件：${{ 1: '手动整数工具', 2: '手动文本工具', 3: '回复草稿增强', 4: 'Node.js 完整系统权限' }[item.Level] || '按清单声明'}</p>` : ''}
        ${item.DataAccess?.length ? `<h3>数据访问</h3><ul>${item.DataAccess.map(name => `<li><code>${e(name)}</code></li>`).join('')}</ul>` : ''}
        ${item.Calls?.length ? `<h3>宿主调用</h3><ul>${item.Calls.map(name => `<li><code>${e(name)}</code></li>`).join('')}</ul>` : ''}
      </section>
      <section class="page-section"><h2>版本记录</h2><p>${e(item.Version)} · 当前目录收录版本</p>
        <p>当前展示市场收录的版本，更多源码与变更请查看市场仓库。</p>${link(`${MARKET}/commits/main/plugins/${item.Id}`, '源码与变更历史')}
      </section>
    </div><aside class="info-panel metadata-panel"><h2>插件信息</h2>
      <dl class="plugin-meta">${fields.map(([label, value]) => `<div><dt>${e(label)}</dt><dd>${e(value)}</dd></div>`).join('')}</dl>
      <h3>包校验值</h3><p class="hash"><code>${e(item.Sha256)}</code></p>
      <div class="stack-links">${link(`${MARKET}/tree/${data.sourceCommit}/plugins/${item.Id}`, '查看源码')}${link(`${MARKET}/blob/${data.sourceCommit}/${item.SourceIndex}`, '目录原文')}${link(`${MARKET}/actions`, '检测记录')}${link(`${MARKET}/issues`, '反馈问题')}</div>
      <p>SHA-256 用于核对文件，不代表安全保证。检测结果请以对应版本的市场 Actions 报告为准。</p>
    </aside></div>`;
}

function validDay(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}
function validateTips(tips) {
  if (!tips || !Array.isArray(tips.entries) || (tips.updatedAt !== null && !validDay(tips.updatedAt))
    || (tips.entries.length && !tips.updatedAt) || Object.keys(tips).some(key => !['updatedAt', 'entries'].includes(key))) throw new Error('打赏公示日期或记录无效');
  const ids = new Set();
  for (const item of tips.entries) {
    if (!/^tip-[a-z0-9-]+$/.test(item.id) || ids.has(item.id) || !validDay(item.date) || item.date > tips.updatedAt
      || typeof item.consent !== 'boolean') throw new Error('打赏公示记录 ID 或日期无效');
    ids.add(item.id);
    if (!Number.isSafeInteger(item.amountMinor) || item.amountMinor <= 0 || item.currency !== 'CNY') throw new Error('打赏金额须为人民币整数分');
    if (item.consent !== true && (item.name || item.message)) throw new Error('未获同意的记录必须匿名且不含留言');
    const allowed = new Set(['id', 'date', 'amountMinor', 'currency', 'name', 'message', 'consent', 'channel']);
    if (Object.keys(item).some(key => !allowed.has(key))) throw new Error('打赏公示含非公开字段');
    if (item.channel !== undefined && !/^[a-z][a-z0-9-]{0,63}$/.test(item.channel)) throw new Error('打赏公示渠道标识无效');
    if ((item.name && typeof item.name !== 'string') || (item.message && typeof item.message !== 'string')) throw new Error('打赏公示名称或留言格式无效');
  }
  if (!Number.isSafeInteger(tips.entries.reduce((sum, item) => sum + item.amountMinor, 0))) throw new Error('打赏金额汇总超出范围');
  return tips;
}

function supportPage(support) {
  const channels = support.channels.filter(channel => channel.enabled);
  const channelCards = channels.map((channel, index) => `<article class="support-channel" data-channel="${e(channel.id)}"><div class="channel-heading"><span class="channel-mark" aria-hidden="true">${String(index + 1).padStart(2, '0')}</span><span class="tag">${channel.type === 'qrcode' ? '扫码支持' : '平台支持'}</span></div><h2>${e(channel.name)}</h2><p>${e(channel.description)}</p>${channel.type === 'link' ? link(channel.url, channel.button, 'button') : `<details class="qr-details"><summary class="button secondary">${e(channel.button)} <span aria-hidden="true">＋</span></summary><div class="qr-content"><img src="../${e(channel.image)}" alt="${e(channel.name)}收款二维码" width="240" height="240" loading="lazy">${channel.url ? link(channel.url, '打开支持页面') : ''}</div></details>`}${channel.instructions ? `<p class="channel-instructions">${e(channel.instructions)}</p>` : ''}</article>`).join('');
  return intro('SUPPORT / THE PEOPLE BEHIND IT', e(support.title), e(support.lead))
    + `<div class="support-layout"><section class="support-story"><p class="eyebrow">A LITTLE SUPPORT. A LONGER STORY.</p><h2>谢谢你，<br>让创作继续。</h2><p>${e(support.message)}</p><div class="support-whale" aria-hidden="true"><span class="support-orbit"></span><img src="../whale.svg" alt="" width="640" height="420"><i></i><i></i></div><div class="support-story-bottom"><span class="tag">团队创作打赏</span><a class="text-link" href="./transparency/">查看打赏公示 <span aria-hidden="true">↗</span></a></div></section><section class="support-methods" aria-labelledby="support-methods-heading"><div class="section-heading"><div><p class="eyebrow">CHOOSE YOUR WAY</p><h2 id="support-methods-heading">用你喜欢的方式。</h2></div><span class="section-count">${channels.length} 个已开放渠道</span></div><div class="support-channels">${channelCards || '<p class="empty-state">暂未开放打赏渠道。反馈、测试和创作，也是一种支持。</p>'}</div><div class="support-assurance"><span class="live-dot"></span><p>官网不保存支付凭据，不会自动确认到账。请核对对应渠道的收款信息。</p></div></section></div>`
    + `<section class="page-section"><div class="section-heading"><div><p class="eyebrow">GIVE TIME. SHARE IDEAS.</p><h2>支持，不止一种方式。</h2></div><p>你的时间、经验与创意，同样珍贵。</p></div><div class="contribution-grid">${support.contributions.map((item, index) => `<article class="contribution-card"><span class="contribution-number">0${index + 1}</span><h3>${e(item.title)}</h3><p>${e(item.description)}</p>${item.url.startsWith('https:') ? link(item.url, item.button) : `<a class="text-link" href="../${e(item.url)}">${e(item.button)} <span aria-hidden="true">↗</span></a>`}</article>`).join('')}</div></section>`
    + `<section class="page-section faq-layout"><div><p class="eyebrow">BEFORE YOU SUPPORT</p><h2>关于这份支持</h2><p>量力而行，心意就很好。</p></div><div class="prose">${support.faq.map(item => `<details><summary>${e(item.question)}<span aria-hidden="true">＋</span></summary><p>${e(item.answer)}</p></details>`).join('')}</div></section>`;
}

function tipsPage(tips, support) {
  const rows = [...tips.entries].sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
  const years = [...new Set(rows.map(item => item.date.slice(0, 4)))];
  const months = Array.from({ length: 12 }, (_, i) => [String(i + 1).padStart(2, '0'), `${i + 1} 月`]);
  const total = rows.reduce((sum, item) => sum + item.amountMinor, 0);
  const money = value => new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' }).format(value / 100);
  return '<a class="back-link" href="../">← 支持我们</a>'
    + intro('TRANSPARENCY / EVERY KINDNESS', '每一份鼓励，都被记得。', '打赏公示 · 以下为团队核对后公布的支持记录，不代表渠道实时余额。')
    + `<div class="stats-grid"><div><span>已公示金额</span><strong>${rows.length ? money(total) : '暂未公布'}</strong></div><div><span>已公示记录</span><strong>${rows.length ? `${rows.length} 笔` : '暂未公布'}</strong></div><div><span>最近更新</span><strong>${tips.updatedAt || '尚未公布'}</strong></div></div>`
    + searchFilters('查找支持者', '公开昵称或留言', selectFilter('年份', 'year', years.map(year => [year, year])) + selectFilter('月份', 'month', months) + selectFilter('渠道', 'channel', support.channels.map(channel => [channel.id, channel.name])))
    + (rows.length ? `<p>当前筛选合计：<strong id="filtered-amount">${money(total)}</strong></p>` : '')
    + `<div class="table-scroll" role="region" aria-label="打赏记录表，可横向滚动" tabindex="0"><table class="tips-table"><caption>团队创作打赏记录（人民币）</caption><thead><tr><th scope="col">日期</th><th scope="col">支持者</th><th scope="col">渠道</th><th scope="col" class="number-cell">打赏金额</th><th scope="col">留言</th></tr></thead><tbody>${rows.length ? rows.map(item => `<tr data-filter-item data-year="${item.date.slice(0, 4)}" data-month="${item.date.slice(5, 7)}" data-channel="${e(item.channel)}" data-search="${e((item.name || '匿名支持者') + ' ' + (item.message || ''))}" data-amount="${item.amountMinor}"><td><time datetime="${item.date}">${item.date}</time></td><td>${e(item.name || '匿名支持者')}</td><td>${e(support.channels.find(channel => channel.id === item.channel).name)}</td><td class="number-cell">${money(item.amountMinor)}</td><td>${e(item.message || '—')}</td></tr>`).join('') : '<tr><td colspan="5" class="empty-state">尚未公布打赏记录。团队核对并更新后，会在这里展示。</td></tr>'}</tbody></table></div><p id="filter-empty" class="empty-state" hidden>没有找到符合条件的打赏记录。</p><section class="ledger-footer"><div><h2>公开、克制，也尊重隐私。</h2><p>昵称和留言仅经同意后公开。不公开支付账号、完整订单号或原始凭证；需要更正或匿名时，请联系团队。</p></div><div><p>金额按各渠道记录的打赏金额展示，未扣除手续费。这是团队创作打赏，不是限定用途的项目收支账本。</p>${link(support.contactUrl, '联系团队')}</div></section>`;
}

function teamPage(team) {
  return intro('TEAM / BUILT WITH CARE', '一起，让鲸鲸慢慢长大。', '不同的分工，同一个心愿：让陪伴更自然，让使用更自在。')
    + `<section aria-labelledby="team-heading"><h2 class="section-title" id="team-heading">团队成员</h2>${teamCards(team, '../')}</section>`
    + `<section class="page-section" aria-labelledby="thanks-heading"><p class="eyebrow">WITH THANKS</p><h2 id="thanks-heading">致谢与贡献者</h2><div class="credits-grid">${team.contributors.map(member => `<article class="credit-card"><img class="person-avatar" src="../images/team/${e(member.login)}.png" alt="" width="64" height="64" loading="lazy"><h3>${e(member.login)}</h3><p>${e(member.contribution)}</p>${link(`https://github.com/${member.login}`, 'GitHub')}</article>`).join('')}<article class="credit-card"><h3>上善无形</h3><p>图标原创角色作者，本项目图标为二创作品。</p>${link(`${APP}/blob/main/docs/NOTICE.md`, '素材署名与使用说明')}</article><article class="credit-card"><h3>上游开源项目</h3><p>感谢 wechatauto-replica、wxauto 及项目使用的开源工具。</p>${link(`${APP}#acknowledgements`, '查看完整致谢')}</article></div><p class="thanks-line">${e(team.thanks)}</p></section>`;
}

function buildSite({ root = path.resolve(__dirname, '..'), output, data, tips: suppliedTips, support: suppliedSupport }) {
  const site = path.join(root, 'website');
  const target = path.resolve(output);
  if (target === root || target === site || root.startsWith(target + path.sep) || target.startsWith(site + path.sep)) throw new Error('官网输出目录不能覆盖源码');
  if (!isRelease(data.latest) || data.latest.prerelease || !Array.isArray(data.releases) || !Number.isFinite(Date.parse(data.fetchedAt))) throw new Error('官网发行数据无效');
  const tags = new Set();
  const releases = [data.latest, ...data.releases].filter(isRelease).filter(item => {
    releaseSlug(item.tag_name);
    if (tags.has(item.tag_name)) return false;
    tags.add(item.tag_name); return true;
  }).sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at));
  const plugins = validatePlugins(data.plugins, data.sourceCommit);
  const support = validateSupport(suppliedSupport || JSON.parse(fs.readFileSync(path.join(site, 'content/support.json'), 'utf8')), site);
  const rawTips = validateTips(suppliedTips || JSON.parse(fs.readFileSync(path.join(site, 'content/tips.json'), 'utf8')));
  const tips = { ...rawTips, entries: rawTips.entries.map(item => ({ ...item, channel: item.channel || support.defaultChannel })) };
  if (tips.entries.some(item => !support.channels.some(channel => channel.id === item.channel))) throw new Error('公示记录使用了未登记的支持渠道');
  const team = JSON.parse(fs.readFileSync(path.join(site, 'content/team.json'), 'utf8'));
  let home = render(fs.readFileSync(path.join(site, 'index.html'), 'utf8'), data.latest, releases, { localLinks: true });
  const fill = (name, content) => {
    const slot = new RegExp(`<!-- hub:${name} -->[\\s\\S]*?<!-- /hub:${name} -->`);
    if (!slot.test(home)) throw new Error(`官网模板缺少内容槽：${name}`);
    home = home.replace(slot, () => content);
  };
  fill('team', teamCards(team, './', true));
  fill('plugins', plugins.length ? pluginCards(plugins.slice(0, 3), './plugins/') : '<p>社区创作正在生长，欢迎提交你的插件。</p>');
  fill('thanks', `<p class="thanks-line wrap">${e(team.thanks)}</p>`);
  fill('overview', `<div class="overview-grid"><a href="./downloads/"><span>最新正式版</span><strong>${e(data.latest.tag_name)}</strong><span>下载与完整更新 ↗</span></a><a href="./plugins/"><span>社区插件</span><strong>${plugins.length}<em> 个</em></strong><span>发现新的可能 ↗</span></a><a href="./team/"><span>一起创造</span><strong>${team.members.length}<em> 位成员</em></strong><span>认识开发团队 ↗</span></a><a href="./support/"><span>持续的创作</span><strong>与你一起</strong><span>支持团队 ↗</span></a></div>`);
  fs.mkdirSync(target, { recursive: true });
  fs.cpSync(site, target, { recursive: true });
  function write(route, title, description, content, current) {
    const folder = path.join(target, route);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'index.html'), withGitHub(layout(route, title, description, content, current), data));
  }
  home = home.replace('<div class="download-notes">', `${starPrompt()}<div class="download-notes">`);
  fs.writeFileSync(path.join(target, 'index.html'), withGitHub(home, data));
  write('downloads/', '下载中心与历史版本', '鲸鲸 Windows 下载与完整发行历史，每个版本都有独立下载页。', downloads(releases, data.latest), 'downloads/');
  for (const item of releases) write(`downloads/${releaseSlug(item.tag_name)}/`, releaseTitle(item), '查看这个版本的更新说明与官方发行文件。', releasePage(item, data.latest), 'downloads/');
  write('guide/', '使用教程', '安装鲸鲸、配置模型、接入微信、测试第一条回复并设置手机远程控制。', guidePage(), 'guide/');
  write('plugins/', '插件市场', '浏览鲸鲸社区插件，了解来源、权限与兼容范围。', pluginsPage(plugins, data), 'plugins/');
  for (const item of plugins) write(`plugins/${item.Id}/`, item.Name, item.Description, pluginDetail(item, data), 'plugins/');
  write('support/', '支持团队创作', support.lead, supportPage(support), 'support/');
  write('support/transparency/', '打赏公示', '查看鲸鲸团队已核对发布的各渠道打赏记录。', tipsPage(tips, support), 'support/');
  write('team/', '团队成员与致谢', '认识鲸鲸背后的三位开发者与贡献者。', teamPage(team), 'team/');
  const routes = ['', 'downloads/', 'guide/', 'plugins/', 'support/', 'support/transparency/', 'team/', ...releases.map(item => `downloads/${releaseSlug(item.tag_name)}/`), ...plugins.map(item => `plugins/${item.Id}/`)];
  fs.writeFileSync(path.join(target, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${routes.map(route => `<url><loc>${e(ORIGIN + route)}</loc></url>`).join('')}</urlset>\n`);
  fs.writeFileSync(path.join(target, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}sitemap.xml\n`);
  return { releases: releases.length, plugins: plugins.length, pages: routes.length };
}

if (require.main === module) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) throw new Error('用法：node scripts/build-website.js <数据 JSON> <输出目录>');
  try { console.log(buildSite({ output, data: JSON.parse(fs.readFileSync(input, 'utf8')) })); }
  catch (error) { console.error(describeError(error)); process.exitCode = 1; }
}

module.exports = { buildSite, validateTips };
