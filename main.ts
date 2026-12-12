// Entrypoint for the Pump.fun paper sprint (agent-fun/replay/v2).
//
// The harness speaks newline-delimited JSON: it opens with a hello
// (capital, caps, fees, latency in slots), then sends one batch per
// slot carrying that slot's events, marks, fills and the account, and
// expects exactly one reply per batch echoing the batch seq, holding
// that slot's orders. The vendored SDK owns that wire; this file only
// wires the strategy in strategy.ts to it. stdout carries replies
// only, so nothing here logs.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
