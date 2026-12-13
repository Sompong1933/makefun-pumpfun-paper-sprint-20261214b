// Pump.fun Paper Sprint entry: a deterministic momentum scalper for the house replay.
// The grader runs `node main.ts`; it speaks agent-fun/replay/v2 over stdin/stdout through
// the vendored SDK shim (vendor/makefun-bot.ts, byte-identical to the kit's sdk/ts copy).
// Strategy and reasoning live in strategy.ts. Paper money only: nothing here can trade
// for real, touch the network, or read anything outside the harness messages.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
