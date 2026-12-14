// Proven-demand launch buyer for the pump.fun 6h paper sprint.
//
// First version sniped quiet launches at birth; dev grading killed it: the
// harness caps a buy at 1% of the real SOL reserve, so a clean newborn
// curve cannot absorb even the 0.01 SOL guardrail stake (7 round trips),
// and waiting for a clean tape to gain liquidity almost never happens
// (4 round trips). The design that survived dev tuning buys proven demand
// instead: at least 3 distinct non-creator buyers, creator buy at most
// 1 SOL and creator has not sold, price no more than +30% above launch,
// age at most 90 slots. Stake is the 0.01 SOL guardrail size -- the final
// window is 6 hours against a 24-hour dev window, so entry count matters
// for the >=20-coin guardrail and small stakes bound the fee drag. Exits:
// take profit +50%, stop -20%, bail when the creator sells, max hold
// 120 slots. Dev: net -0.037 SOL over 105 round trips, drawdown 0.40% --
// slightly negative like every variant tried, so this is a guardrail-safe,
// low-variance entry, not a proven edge.
//
// Deterministic: no clock, no randomness, no environment reads. All state
// comes from the batches the harness sends.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;

// Tunables (revised after dev grading; see README for the final values).
const STAKE_LAMPORTS = 10_000_000n; // 0.01 SOL per coin, the guardrail size
const MAX_CREATOR_BUY = 1_000_000_000n; // creator buy at most 1 SOL
const MIN_OTHER_BUYERS = 3; // proven demand: distinct non-creator buyers
const MAX_AGE_SLOTS = 90; // enter a launch up to this old
const MAX_ENTRY_RUNUP_BPS = 3000n; // skip if price already ran +30% from launch
const MAX_HOLD_SLOTS = 120; // exit a position after this many slots
const TAKE_PROFIT_BPS = 5000n; // +50%
const STOP_LOSS_BPS = -2000n; // -20%
const SLIPPAGE_BPS = 3000; // fresh curves move fast; accept the fill

interface Launch {
  creator: string;
  createdSlot: number;
  creatorBuyLamports: bigint;
  creatorSold: boolean;
  otherBuyers: Set<string>; // distinct non-creator buyers seen
  // Launch price as quote-per-token scaled by 1e18, from create reserves.
  launchPriceScaled: bigint | null;
  decided: boolean; // we already bought or passed for good
}

interface Held {
  entrySlot: number;
  exitSent: boolean;
}

export function createStrategy() {
  const launches = new Map<string, Launch>();
  const held = new Map<string, Held>();

  function observe(batch: Batch): void {
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        if (!launches.has(ev.mint)) {
          const vToken = BigInt(ev.virtual_token_reserves);
          launches.set(ev.mint, {
            creator: ev.creator,
            createdSlot: ev.slot,
            creatorBuyLamports: 0n,
            creatorSold: false,
            otherBuyers: new Set(),
            launchPriceScaled:
              vToken > 0n
                ? (BigInt(ev.virtual_sol_reserves) * 10n ** 18n) / vToken
                : null,
            decided: false,
          });
        }
      } else if (ev.event === 'TradeEvent') {
        let launch = launches.get(ev.mint);
        if (!launch) {
          // First seen through a trade: we missed the create, so the tape is
          // not clean by our definition. Record it as decided and skip.
          launch = {
            creator: ev.creator,
            createdSlot: ev.slot,
            creatorBuyLamports: 0n,
            creatorSold: false,
            otherBuyers: new Set(),
            launchPriceScaled: null,
            decided: true,
          };
          launches.set(ev.mint, launch);
        }
        const amount = BigInt(ev.sol_amount);
        if (ev.user === launch.creator) {
          if (ev.is_buy) launch.creatorBuyLamports += amount;
          else launch.creatorSold = true;
        } else if (ev.is_buy) {
          launch.otherBuyers.add(ev.user);
        }
      }
    }
    // Prune launches too old to ever snipe and not held, to bound memory.
    for (const [mint, launch] of launches) {
      if (batch.slot - launch.createdSlot > 256 && !held.has(mint)) {
        launches.delete(mint);
      }
    }
  }

  // Current paper value of a holding in lamports, from the curve's virtual
  // reserves (quote per token). Returns null when reserves are unknown.
  function markValue(state: BotState, mint: string, tokens: bigint): bigint | null {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves === 0n) return null;
    return (tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    observe(batch);
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // Track fills: a filled buy starts the hold clock.
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled' && !held.has(fill.mint)) {
        held.set(fill.mint, { entrySlot: slot, exitSent: false });
      }
      if (fill.side === 'sell' && fill.status === 'filled') held.delete(fill.mint);
    }

    // Exits first, so a slot never carries both an exit and a fresh entry
    // competing for the order cap.
    for (const [mint, position] of state.positions) {
      const track = held.get(mint) ?? { entrySlot: slot, exitSent: false };
      held.set(mint, track);
      if (track.exitSent) continue;
      const launch = launches.get(mint);
      const value = markValue(state, mint, position.token_amount);
      let exit = false;
      if (launch?.creatorSold) exit = true;
      if (slot - track.entrySlot >= MAX_HOLD_SLOTS) exit = true;
      if (value !== null && position.cost_lamports > 0n) {
        const pnlBps =
          ((value - position.cost_lamports) * 10_000n) / position.cost_lamports;
        if (pnlBps >= TAKE_PROFIT_BPS || pnlBps <= STOP_LOSS_BPS) exit = true;
      }
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        track.exitSent = true;
      }
    }

    // Entries: quiet launches only, respecting the open-position cap and
    // the per-mint size cap the harness enforces.
    const maxOpen = state.hello.caps.max_open_positions;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let openCount = state.positions.size + state.pending.size;
    let cash = state.freeCashLamports();
    for (const [mint, launch] of launches) {
      if (orders.length >= maxOrders || openCount >= maxOpen) break;
      if (launch.decided || held.has(mint) || state.positions.has(mint)) continue;
      if (slot - launch.createdSlot > MAX_AGE_SLOTS) {
        launch.decided = true;
        continue;
      }
      if (launch.creatorSold) continue;
      if (launch.otherBuyers.size < MIN_OTHER_BUYERS) continue;
      // Creator buy may be zero; the cap is what matters -- a creator who
      // bought heavily owns the float and can dump on us.
      if (launch.creatorBuyLamports > MAX_CREATOR_BUY) {
        launch.decided = true;
        continue;
      }
      // The harness caps a buy at 1% of the real SOL reserve, so a brand-new
      // curve cannot absorb a 0.02 SOL stake (dev: 7 round trips buying at
      // birth, 4 waiting for a clean tape to fill -- clean launches stay
      // illiquid). Proven demand is the compromise: other buyers lift the
      // reserve, we stake up to the cap but never below the 0.01 SOL
      // guardrail size, and we do not chase a launch already far run up.
      const cap = state.maxBuyLamports(mint);
      if (cap < LAMPORTS / 100n) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || launch.launchPriceScaled === null) continue;
      if (curve.virtual_token_reserves === 0n) continue;
      const priceScaled =
        (curve.virtual_quote_reserves * 10n ** 18n) / curve.virtual_token_reserves;
      const runupBps =
        ((priceScaled - launch.launchPriceScaled) * 10_000n) /
        launch.launchPriceScaled;
      if (runupBps > MAX_ENTRY_RUNUP_BPS) {
        launch.decided = true;
        continue;
      }
      const stake = STAKE_LAMPORTS < cap ? STAKE_LAMPORTS : cap;
      if (stake > cash) break;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      launch.decided = true;
      openCount += 1;
      cash -= stake;
    }
    return orders;
  }

  return { onBatch };
}
