'use strict';

const web = require('../adapters/websearch');
const weather = require('../adapters/search/weather');
const router = require('../adapters/searchRouter');
const apiSearch = require('../adapters/search/apiSearch');
const { resolveSearchConfig } = require('../infra/config');
const { effectiveMaxAgeDays } = require('../core/search/quality');
const { result, formatResult } = require('../core/search/result');
const { remaining, errorInfo, report, searchError } = require('../adapters/search/transport');
const clock = require('../infra/time');

const DOMAINS = { bilibili: 'bilibili.com', weibo: 'weibo.com', toutiao: 'toutiao.com' };
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function localTimeText(now, timeZone) {
  const p = clock.parts(new Date(now).getTime(), timeZone);
  const weekday = WEEKDAYS[new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()];
  return `${p.year}年${p.month}月${p.day}日 ${weekday} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

/** 本地结果和 API 结果合并：API 在前，按 URL 去重，最多保留 limit 条。 */
function mergeResults(local, api, limit = 4) {
  const items = [];
  const seen = new Set();
  for (const item of [...(api?.items || []), ...(local?.items || [])]) {
    const url = String(item?.url || '').trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    items.push(item);
  }
  const attempts = [...(api?.attempts || []), ...(local?.attempts || [])];
  const failed = local?.status === 'failed' || api?.status === 'failed';
  return result(items.slice(0, Math.max(1, limit)), {
    status: items.length ? 'ok' : failed ? 'failed' : 'empty',
    reason: items.length ? 'available'
      : api?.reason === 'quota_exceeded' ? 'quota_exceeded'
        : local?.reason || api?.reason || 'no_results',
    attempts,
    staleItems: local?.staleItems || [],
    elapsedMs: Math.max(Number(local?.elapsedMs) || 0, Number(api?.elapsedMs) || 0),
  });
}

/** 单轮搜索的唯一入口；只返回证据，不读写会话存储或决定聊天回复。 */
async function search({ text = '', history = [], llm, config = {}, now = new Date(), timeZone = '', signal, trace, force = false, selectedRoute, freshness, dateRange: requestedRange, dataDir = 'data' } = {}, deps = {}) {
  // 搜索路线以当前聊天模型能力为准；不能只在旧开关为 true 时才解析，
  // 否则 DS Pro / 千问的强制锁定会被旧配置绕过。
  if (llm?.config) config = resolveSearchConfig({ ...llm.config, websearch: config });
  const providers = deps.providers || web;
  const places = deps.places || weather;
  const routeSearch = deps.route || router.route;
  const ageDays = { today: 1, yesterday: 2, week: 7, month: 31, year: 366 }[freshness];
  const localDay = clock.parts(new Date(now).getTime(), timeZone);
  const dayAt = offset => new Date(Date.UTC(localDay.year, localDay.month - 1, localDay.day + offset))
    .toISOString().slice(0, 10);
  const validDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  if (requestedRange && (!validDay(requestedRange.start) || !validDay(requestedRange.end)
    || requestedRange.end < requestedRange.start)) throw searchError('invalid_date_range');
  const dateRange = requestedRange ? { from: requestedRange.start,
    before: new Date(Date.parse(requestedRange.end) + 86400000).toISOString().slice(0, 10) }
    : ageDays ? { from: dayAt(freshness === 'yesterday' ? -1 : 1 - ageDays),
      before: dayAt(freshness === 'yesterday' ? 0 : 1) } : null;
  const started = Date.now();
  const deadline = started + remaining({ timeoutMs: config.timeoutMs ?? 8000 });
  const controller = new AbortController();
  const attempts = [], staleItems = [];
  let completed;
  const say = (stage, data) => report(trace, stage, data);
  const options = () => ({ deadline, timeoutMs: Math.max(0, deadline - Date.now()), signal: controller.signal, trace: say });
  const active = () => !controller.signal.aborted && Date.now() < deadline;
  // 上游时间筛选并非所有供应商都支持；已知发布日期再过滤，未知日期保留为未知。
  const filterDates = value => {
    if (dateRange && value?.items) {
      const items = value.items.filter(item => {
        const stamp = Date.parse(item.publishedAt);
        if (!Number.isFinite(stamp)) return true;
        const day = clock.dayKey(stamp, timeZone);
        return day >= dateRange.from && day < dateRange.before;
      });
      value = { ...value, items, status: value.status === 'ok' && !items.length ? 'empty' : value.status };
    }
    return value;
  };
  const finish = value => {
    if (completed) return completed;
    value = filterDates(value);
    const out = { ...value, requested: { query: String(text).slice(0, 2000), freshness: freshness || '', dateRange: requestedRange || null },
      dateFilter: dateRange ? 'query-and-publishedAt' : '', attempts: [...attempts, ...(value.attempts || [])], staleItems: [...staleItems, ...(value.staleItems || [])], elapsedMs: Date.now() - started };
    out.text = formatResult(out);
    completed = out;
    say('complete', { status: out.status, reason: out.reason, selected: out.items.length, chars: out.text.length, elapsedMs: out.elapsedMs });
    return out;
  };
  const skipped = reason => {
    say('decision', { decision: 'skip', reason });
    return finish(result([], { status: 'skipped', reason }));
  };
  if (config.enabled === false) return skipped('disabled');
  text = String(text).trim();
  if (!text) return skipped('empty_input');
  if (signal?.aborted) return finish(result([], { status: 'failed', reason: 'aborted' }));

  const remember = value => {
    attempts.push(...(value.attempts || []));
    staleItems.push(...(value.staleItems || []));
  };
  const call = async (provider, fn) => {
    try { return await fn(); } catch (err) {
      const info = errorInfo(err);
      say('failed', { provider, ...info });
      return result([], { status: 'failed', reason: info.code, attempts: [{ provider, status: 'failed', code: info.code, error: info }] });
    }
  };
  const locate = async (provider, fn) => {
    try { return await fn(); } catch (err) {
      const info = errorInfo(err);
      attempts.push({ provider, status: 'failed', code: info.code, error: info });
      say('failed', { provider, ...info });
      return null;
    }
  };
  const run = async () => {
    let route = selectedRoute || (force
      ? { failed: false, need: true, query: text, kind: 'web', site: '', city: '', timeRange: null, fresh: undefined }
      : { failed: true, need: false });
    // 只用模型路由决定是否搜索。路由失败、输出损坏或没有查询词都直接跳过，
    // 不再用关键词猜用户意图。
    if (!selectedRoute && !force && active()) {
      const routeStarted = Date.now();
      try {
        route = await routeSearch(llm, text, { ...options(), now, timeZone,
          place: String(config.city || llm?.config?.env?.location || '').trim(),
          history: typeof history === 'function' ? history() : history,
          timeoutMs: Math.min(2000, options().timeoutMs) });
      } catch (err) { say('route_failed', errorInfo(err)); }
      attempts.push({ provider: 'router', status: route.failed ? 'failed' : 'ok', elapsedMs: Date.now() - routeStarted });
    }
    if (!active()) throw searchError(controller.signal.aborted ? 'aborted' : 'deadline_exceeded');
    if (route.failed) return skipped('router_failed');
    if (!route.need) return skipped('router_not_needed');
    if (!String(route.query || '').trim()) return skipped('router_failed');
    say('decision', { decision: 'run', reason: 'router_requested', budgetMs: options().timeoutMs });
    const intent = {
      kind: route.kind || 'web',
      site: route.site || '',
      city: route.city || '',
      timeRange: route.timeRange || null,
      query: String(route.query).trim().slice(0, 100),
      fresh: route.fresh,
    };
    let q = intent.query;
    const nativeMode = config.searchPolicy?.mode === 'deepseek-native';
    if (intent.kind === 'time') {
      const out = result([{
        title: '当前系统时间',
        url: 'local://current-time',
        snippet: localTimeText(now, timeZone),
        provider: 'local',
        fetchedAt: new Date().toISOString(),
        publishedAt: null,
      }]);
      return finish({ ...out, kind: 'time' });
    }
    if (intent.kind === 'place') {
      let city = String(intent.city || config.city || llm?.config?.env?.location || '').trim();
      if (!city && active()) city = await locate('ip-city', () => places.ipCity(options())) || '';
      const out = result([{
        title: '当前所在地',
        url: 'local://current-place',
        snippet: city ? `当前城市：${city}` : '当前城市未确认。',
        provider: 'local',
        fetchedAt: new Date().toISOString(),
        publishedAt: null,
      }]);
      return finish({ ...out, kind: 'place' });
    }
    if (nativeMode && !['weather', 'hotlist'].includes(intent.kind)) return skipped('native_search_available');
    const specializedDeadline = Math.min(deadline, Date.now() + Math.floor(options().timeoutMs * 0.6));
    const specializedOptions = () => ({ ...options(), deadline: specializedDeadline,
      timeoutMs: Math.max(0, specializedDeadline - Date.now()) });
    if (intent.kind === 'weather') {
      let city = intent.city;
      let place = null;
      let unresolvedCity = false;
      // 用户本句的地点优先于配置；只有没说地点时才用配置和本机公网 IP。
      if (!city && !unresolvedCity) city = String(config.city || '').trim();
      if (!city && !unresolvedCity && active()) city = await locate('ip-city', () => places.ipCity(specializedOptions())) || '';
      if (city && active()) {
        const value = await call('open-meteo', () => providers.weatherResult(city, { ...specializedOptions(), ...(place ? { place } : {}) }));
        if (value.status === 'ok') return finish(value);
        remember(value);
      }
      // 补地点时保留“明天/带伞”等原需求，避免天气失败后退化成泛查城市天气。
      if (city && !q.includes(city)) q = city + ' ' + q;
    }
    if (intent.kind === 'hotlist' && active()) {
      const value = await call(intent.site || 'toutiao', () => providers.hotlistResult(intent.site || 'toutiao', { ...specializedOptions(), limit: 10 }));
      if (value.status === 'ok') return finish(value);
      remember(value);
    }
    if (!active()) throw searchError(controller.signal.aborted ? 'aborted' : 'deadline_exceeded');
    if (nativeMode) return skipped('native_search_available');
    if (DOMAINS[intent.site]) q = q.replace(/\bsite:[a-z0-9.-]+/gi, '').trim() + ' site:' + DOMAINS[intent.site];
    if (dateRange) q += ` after:${dateRange.from} before:${dateRange.before}`;
    // API 搜索开启时先走 API；API 失败或没有结果才回退本地。
    // 这样启用付费/限额 API 后，本地搜索不会和它重复跑一遍。
    const apiOn = config?.api?.enabled === true
      && Array.isArray(config.api.providers) && config.api.providers.length > 0;
    let api = null;
    if (apiOn) {
      // 自动服务可能较慢，给本地兜底保留预算，避免 API 一次耗尽整轮搜索时间。
      const apiDeadline = config.api.followChat === true
        ? Math.min(deadline, Date.now() + Math.floor(options().timeoutMs * 0.6)) : deadline;
      api = await apiSearch.apiSearch({
        query: q, text, websearch: config, dataDir,
        deadline: apiDeadline, signal: controller.signal, timeoutMs: Math.max(0, apiDeadline - Date.now()), trace: say,
      }).catch((err) => {
        const info = errorInfo(err);
        say('api_failed', info);
        return result([], { status: 'failed', reason: info.code });
      });
      api = filterDates(api);
      if (api?.items?.length) return finish(api);
    }
    const local = await call('web', () => providers.searchResult(q, { ...options(), limit: 4,
      maxAgeDays: requestedRange ? Math.max(1, Math.ceil((Date.parse(dayAt(1)) - Date.parse(requestedRange.start)) / 86400000)) : ageDays ?? effectiveMaxAgeDays(`${text} ${q}`, intent.fresh, intent.timeRange) }));
    return finish(api ? mergeResults(local, api, 4) : local);
  };
  let timer, abort;
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise((_, reject) => {
        abort = () => { controller.abort(); reject(searchError('aborted')); };
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => { controller.abort(); reject(searchError('deadline_exceeded')); }, Math.max(0, deadline - Date.now()));
      }),
    ]);
  } catch (err) {
    const info = errorInfo(err);
    say('failed', info);
    return finish(result([], { status: 'failed', reason: info.code }));
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
    controller.abort();
  }
}

module.exports = { search };
