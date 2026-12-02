'use strict';
function create(runtime) {
  return {
    'process.start@1': (input, plugin, options) => runtime.plugins.processes.start(input, plugin, options),
    'process.status@1': (input, plugin) => runtime.plugins.processes.status(input, plugin),
    'process.cancel@1': (input, plugin) => runtime.plugins.processes.cancel(input, plugin),
  };
}
module.exports = { create };
