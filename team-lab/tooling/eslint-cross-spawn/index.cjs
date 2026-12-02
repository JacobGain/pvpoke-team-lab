const { spawn, spawnSync } = require("cross-spawn-v8");

// ESLint still calls the CommonJS API from cross-spawn 7.
module.exports = Object.assign(spawn, { spawn, sync: spawnSync });
