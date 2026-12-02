'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { search } = require('../src/services/search');
const apiSearch = require('../src/adapters/search/apiSearch');
const { result, formatResult } = require('../src/core/search/result');
const { parseRoute, systemFor } = require('../src/adapters/searchRouter');
const { weatherSnippet } = require('../src/adapters/search/weather');

const evidence = provider => result([{ title: '测试资料', snippet: '可核实的事实', url: 'https://example.test/source',
  provider, fetchedAt: '2026-11-06T00:00:00Z', publishedAt: null }]);

function fixture(route = {}) {
  const calls = [];
  const deps = {
    route: async () => ({ need: true, query: '测试检索', fresh: 'normal', ...route }),
    providers: Object.fromEntries(['weatherResult', 'hotlistResult', 'searchResult'].map(method => [method, async (...args) => {
      calls.push({ method, args });
      return evidence(method);
    }])),
    places: { geocodeCity: async () => null, ipCity: async () => '' },
  };
  const run = (text, extra = {}) => search({ text, config: { timeoutMs: 1000 }, ...extra }, deps);
  return { calls, deps, run };
}

for (const spec of [
  { kind:'time' }, { kind:'place' }, { kind:'weather',city:'厦门' },
  ...['bilibili','weibo','toutiao'].map(site=>({kind:'hotlist',site})), {kind:'web'},
]) test('新旧入口对同一意图取同一证据：' + spec.kind + (spec.site || ''), async () => {
  const route={need:true,query:'夹具查询',...spec};
  const options={text:route.query,now:new Date('2026-12-01T04:05:00Z'),timeZone:'Asia/Shanghai',config:{city:'杭州',timeoutMs:1000}};
  const old=fixture(route), next=fixture(route);
  const a=await search(options,old.deps);
  next.deps.route=()=>assert.fail('新路径不应再调用搜索路由模型');
  const b=await search({...options,selectedRoute:route},next.deps);
  assert.equal(a.status,'ok'); assert.equal(b.status,'ok');
  const normalize = value => {
    if (!['time','place'].includes(spec.kind)) return { items:value.items,text:value.text };
    const stamp=value.items[0].fetchedAt; assert.ok(Number.isFinite(Date.parse(stamp)));
    return { items:value.items.map(({fetchedAt,...rest})=>rest),text:value.text.replace(stamp,'<captured>') };
  };
  assert.deepEqual(normalize(b),normalize(a));
  assert.deepEqual(next.calls.map(x=>x.method),old.calls.map(x=>x.method));
});

test('路由完整意图直接驱动数据源，旧格式仍能解析', async () => {
  const parsed = parseRoute('{"need":true,"kind":"weather","query":"北京 降水","city":"北京","timeRange":"tomorrow"}');
  assert.equal(parsed.kind, 'weather');
  assert.equal(parsed.timeRange, 'tomorrow');
  assert.equal(parseRoute('{"need":true,"kind":"unknown","query":"x"}'), null);
  assert.equal(parseRoute('{"need":true,"query":"x","timeRange":"broken"}'), null);
  const f = fixture(parsed);
  const value = await f.run('明天出门需要带点什么');
  assert.equal(f.calls[0].method, 'weatherResult');
  assert.equal(value.status, 'ok');
  assert.match(value.text, /open|weatherResult/);
});

test('API 开启时先走 API，成功就不再跑本地', async (t) => {
  const f = fixture();
  const api = t.mock.method(apiSearch, 'apiSearch', async () => evidence('deepseek'));
  const value = await f.run('查一下最新消息', {
    config: { timeoutMs: 1000, api: { enabled: true, providers: ['deepseek'] } },
  });
  assert.equal(api.mock.callCount(), 1);
  assert.deepEqual(f.calls.map(x => x.method), []);
  assert.equal(value.status, 'ok');
  assert.equal(value.items[0].provider, 'deepseek');
});

test('API 开启但没有结果时回退本地', async (t) => {
  const f = fixture();
  const api = t.mock.method(apiSearch, 'apiSearch', async () => result([], { status: 'failed', reason: 'no_results' }));
  const value = await f.run('查一下最新消息', {
    config: { timeoutMs: 1000, api: { enabled: true, providers: ['deepseek'] } },
  });
  assert.equal(api.mock.callCount(), 1);
  assert.deepEqual(f.calls.map(x => x.method), ['searchResult']);
  assert.equal(value.status, 'ok');
});

test('空气质量、台风、远期和指定日期不拿今明天气冒充答案', async () => {
  for (const text of ['北京空气质量', '北京台风路径', '北京后天天气', '北京周末天气', '北京2027年1月1日天气']) {
    const f = fixture({ kind: 'web', city: '北京', query: text });
    await f.run(text);
    assert.deepEqual(f.calls.map(x => x.method), ['searchResult'], text);
  }
});

test('模型明确要求普通检索时按路由结果执行', async () => {
  const f = fixture({ kind: 'web', site: 'weibo', query: '微博 某事件 热搜 原因' });
  await f.run('微博某事件为什么上热搜');
  assert.equal(f.calls[0].method, 'searchResult');
  assert.match(f.calls[0].args[0], /site:weibo\.com$/);
});

test('路由失败时不猜关键词，直接跳过搜索', async () => {
  const f = fixture({ need: false, failed: true });
  const value = await f.run('今天小米汽车的新闻有哪些');
  assert.equal(value.status, 'skipped');
  assert.equal(value.reason, 'router_failed');
  assert.equal(f.calls.length, 0);
});

test('模型给出的地点优先于配置城市', async () => {
  const f = fixture({ kind: 'weather', city: '杭州', query: '杭州 明天 天气' });
  await f.run('杭州明天会下雨吗', { config: { city: '上海' } });
  assert.equal(f.calls[0].args[0], '杭州');
});

test('省略地点时使用配置或 IP，天气失败保留明天需求', async () => {
  const f = fixture({ kind: 'weather', query: '明天 下雨' });
  f.deps.places.ipCity = async () => '杭州';
  f.deps.providers.weatherResult = async (city, opts) => {
    assert.equal(city, '杭州');
    assert.ok(opts.timeoutMs < 1000);
    return result([], { status: 'failed', reason: 'http_error', attempts: [{ provider: 'open-meteo', status: 'failed', statusCode: 503 }] });
  };
  const value = await f.run('明天会下雨吗');
  assert.equal(value.status, 'ok');
  assert.match(f.calls[0].args[0], /杭州.*明天/);
  assert.ok(value.attempts.some(x => x.provider === 'open-meteo' && x.status === 'failed'));
});

test('关闭联网不读取历史，空结果与异常有不同状态', async () => {
  const f = fixture();
  const off = await f.run('查一下价格', { config: { enabled: false }, history: () => { throw new Error('must not read'); } });
  assert.equal(off.status, 'skipped');
  assert.equal(f.calls.length, 0);
  f.deps.providers.searchResult = async () => result();
  assert.equal((await f.run('查一下价格')).status, 'empty');
  f.deps.providers.searchResult = async () => { throw new Error('query and private response'); };
  const logs = [];
  const failed = await f.run('查一下价格', { trace: (stage, data) => logs.push({ stage, ...data }) });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.text, '');
  assert.ok(logs.some(x => x.description?.includes('detail=network_error')));
  assert.doesNotMatch(JSON.stringify(logs), /private|查一下价格/);
});

test('调用者取消能打断路由，不触发后续检索', async () => {
  const controller = new AbortController();
  let routeSignal;
  const value = await search({ text: '查一下显卡价格', signal: controller.signal, llm: { complete: args => {
    routeSignal = args.signal;
    queueMicrotask(() => controller.abort());
    return new Promise(() => {});
  } }, config: { timeoutMs: 1000 } });
  assert.equal(value.status, 'failed');
  assert.equal(value.reason, 'aborted');
  assert.equal(routeSignal.aborted, true);
});

test('总预算为零不启动任何路由或网络', async () => {
  const f = fixture();
  f.deps.route = async () => { throw new Error('must not route'); };
  const value = await f.run('查一下价格', { config: { timeoutMs: 0 } });
  assert.equal(value.status, 'failed');
  assert.equal(value.reason, 'deadline_exceeded');
  assert.equal(f.calls.length, 0);
});

test('天气缺失温度不能只凭标题伪装成成功，缺失降水不能写成零', () => {
  const place = { timezone: 'Asia/Shanghai' };
  assert.equal(weatherSnippet(place, {}), '');
  const text = weatherSnippet(place, { current: { time: '2026-11-06T12:00', temperature_2m: 10 },
    daily: { time: ['2026-11-06'], temperature_2m_min: [5], temperature_2m_max: [15] } });
  assert.match(text, /2026-11-06/);
  assert.doesNotMatch(text, /undefined|null|降水概率 0%/);
});

test('格式化保留来源和获取时间，不把它们写成发布时间', () => {
  const value = evidence('bing');
  value.items[0].snippet = '长摘要'.repeat(1000);
  const text = formatResult(value, { maxChars: 300 });
  assert.ok(text.length <= 300);
  assert.match(text, /https:\/\/example\.test\/source/);
  assert.match(text, /发布时间未确认/);
  assert.match(text, /获取时间：2026-11-06/);
});

test('路由北京时间与机器本地时区无关', () => {
  assert.match(systemFor(new Date('2026-11-06T20:30:00Z')), /2026-11-07 周六 04:30（北京时间）/);
});

test('模型识别出的时间范围不会在改写查询后丢失', async () => {
  const f = fixture({ kind: 'web', timeRange: 'today', fresh: 'any', query: '发布会 新闻' });
  await f.run('今儿有什么发布会消息');
  assert.equal(f.calls[0].args[1].maxAgeDays, 2);
});

test('默认先让语义路由器判断，不靠关键词门禁拦截少见的说法', async () => {
  const f = fixture({ need: true, query: '小蓝鲸 是什么梗' });
  let routed = 0;
  f.deps.route = async () => { routed++; return { need: true, query: '小蓝鲸 是什么梗', fresh: 'normal' }; };
  const value = await search({ text: '小蓝鲸到底哪来的', config: { timeoutMs: 1000 } }, f.deps);
  assert.equal(routed, 1);
  assert.equal(value.status, 'ok');
  assert.equal(f.calls[0].method, 'searchResult');
});

test('语义路由器明确说不用搜时，不再被正则关键词强行唤醒', async () => {
  const f = fixture({ need: false });
  f.deps.route = async () => ({ need: false, query: '', fresh: 'normal' });
  const value = await search({ text: '最新显卡多少钱，但只是在开玩笑', config: { timeoutMs: 1000 } }, f.deps);
  assert.equal(value.status, 'skipped');
  assert.equal(value.reason, 'router_not_needed');
  assert.equal(f.calls.length, 0);
});

test('模型问时间时由搜索 Agent 返回本地系统时间，不跑网络', async () => {
  const f = fixture({ need: true, kind: 'time', query: '当前时间' });
  const value = await search({
    text: '现在几点了',
    now: new Date('2026-12-01T04:05:00Z'),
    timeZone: 'Asia/Shanghai',
    config: { timeoutMs: 1000, searchPolicy: { mode: 'deepseek-native' } },
  }, f.deps);
  assert.equal(value.status, 'ok');
  assert.equal(value.kind, 'time');
  assert.match(value.text, /2026年12月1日 周二 12:05/);
  assert.equal(f.calls.length, 0);
});

test('模型问城市时由搜索 Agent 返回路由收到的已知城市', async () => {
  const f = fixture({ need: true, kind: 'place', city: '杭州', query: '当前城市' });
  const value = await search({
    text: '你现在在哪个城市',
    config: { timeoutMs: 1000, searchPolicy: { mode: 'deepseek-native' } },
  }, f.deps);
  assert.equal(value.status, 'ok');
  assert.equal(value.kind, 'place');
  assert.match(value.text, /杭州/);
  assert.equal(f.calls.length, 0);
});

test('原生搜索模型遇到普通网页问题时交给原生工具，不跑独立搜索', async () => {
  const f = fixture({ need: true, kind: 'web', query: '最新显卡价格' });
  const value = await search({
    text: '显卡现在多少钱',
    config: { timeoutMs: 1000, searchPolicy: { mode: 'deepseek-native' } },
  }, f.deps);
  assert.equal(value.status, 'skipped');
  assert.equal(value.reason, 'native_search_available');
  assert.equal(f.calls.length, 0);
});

for(const [freshness,from,before] of [['today','2026-12-02','2026-12-03'],['yesterday','2026-12-01','2026-12-02'],['week','2026-11-26','2026-12-03'],['month','2026-11-02','2026-12-03'],['year','2025-12-02','2026-12-03']]) test('插件日期查询按配置时区执行：'+freshness,async()=>{
 const f=fixture(); const value=await f.run('日期查询',{force:true,freshness,now:new Date('2026-12-01T18:00:00Z'),timeZone:'Asia/Shanghai'});
 assert.match(f.calls[0].args[0],new RegExp('after:'+from+' before:'+before));
 assert.equal(value.items[0].publishedAt,null); assert.equal(value.requested.freshness,freshness);
});
test('显式日期包含结束日；API 日期无匹配时继续本地；未知发布日期不冒充已知',async(t)=>{
 const f=fixture(); const seen=[];
 t.mock.method(apiSearch,'apiSearch',async input=>{seen.push(input.query);return result([{title:'过期',url:'https://example.test/old',snippet:'合成',publishedAt:'2026-11-27T00:00:00Z'}]);});
 f.deps.providers.searchResult=async(q)=>{seen.push(q);return result([
 {title:'开始',url:'https://example.test/a',publishedAt:'2026-11-30T16:00:00Z'},
 {title:'结束',url:'https://example.test/b',publishedAt:'2026-12-02T15:59:59Z'},
 {title:'越界',url:'https://example.test/c',publishedAt:'2026-12-02T16:00:00Z'},
 {title:'未知',url:'https://example.test/d',publishedAt:null}]);};
 const value=await f.run('日期范围',{force:true,freshness:'today',dateRange:{start:'2026-12-01',end:'2026-12-02'},now:new Date('2026-12-02T17:00:00Z'),timeZone:'Asia/Shanghai',config:{timeoutMs:1000,api:{enabled:true,providers:['deepseek']}}});
 assert.deepEqual(value.items.map(x=>x.title),['开始','结束','未知']); assert.equal(seen.length,2);
 for(const q of seen)assert.match(q,/after:2026-12-01 before:2026-12-03/);
 assert.deepEqual(value.requested.dateRange,{start:'2026-12-01',end:'2026-12-02'});
 await assert.rejects(f.run('invalid',{dateRange:{start:'2026-02-30',end:'2026-12-02'}}),{code:'invalid_date_range'});
});
