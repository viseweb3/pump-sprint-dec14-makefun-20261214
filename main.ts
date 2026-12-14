// SPDX-License-Identifier: MIT
// Paper-trading bot for make.fun's pumpfun-replay template. No real funds.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
