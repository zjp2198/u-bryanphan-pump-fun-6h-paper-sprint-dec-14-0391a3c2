// Pump.fun 6H Paper Sprint (Dec 14) entry: a clean-tape launch sniper.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and
// the wire protocol in the vendored kit shim (vendor/makefun-bot.ts, a copy
// of the kit's sdk/ts file). Paper trading only: every fill is simulated by
// the house replay scorer, nothing is traded for real.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
