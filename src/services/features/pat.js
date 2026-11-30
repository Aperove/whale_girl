'use strict';

/**
 * 拍一拍内部回执。桥接只能通过宿主路由走到这里，插件清单没有声明入口。
 */
function create(runtime) {
  return {
    'pat.ack@1': input => ({
      ok: true,
      settled: Boolean(runtime.bot && typeof runtime.bot.settlePat === 'function'
        && runtime.bot.settlePat(input.patId, input.ok, input.reason || '')),
    }),
  };
}

module.exports = { create };
