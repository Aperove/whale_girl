'use strict';

function create(runtime) {
  return {
    'relay.start@1': (input, plugin) => runtime.relayManager.start(input, plugin),
    'relay.status@1': (_input, plugin) => runtime.relayManager.status(plugin),
    'relay.stop@1': (_input, plugin) => runtime.relayManager.stop(plugin),
  };
}

module.exports = { create };
