'use strict';
// Preloaded by helpers.js so that a session's expiry can be tested without waiting for it.
const now = Date.now, start = now(), jump = Number(process.env.CLOCK_JUMP_MS || 0);
Date.now = () => now() + (now() - start > 3000 ? jump : 0);
