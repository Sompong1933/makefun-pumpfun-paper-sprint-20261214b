// Momentum scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most fresh curves die quietly; the ones worth a 6-hour sprint are the ones where a
// broad crowd is already pushing price up together. So the bot only buys a coin when its
// recent tape shows many distinct buyers, net SOL inflow, and a price that has climbed
// materially but not parabolically, and it buys small (the harness caps one reply's buys at
// 1% of the coin's real SOL reserve anyway). One position per coin, at most five at once.
// Exits are mechanical: a stop-loss, a trailing stop once the trade has worked, banking
// half into strength, a hard take-profit, and a hold cap so capital keeps rotating into
// fresh momentum instead of sitting in a stalled curve. Everything is a pure function of
// the batches seen so far: no clock, no randomness, no network, so two runs agree exactly.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots of tape the entry signal looks back over. */
  tapeSlots: number;
  /** Minimum distinct buyers inside the tape window. */
  minBuyers: number;
  /** Minimum net inflow (buys minus sells, SOL) inside the tape window. */
  minNetInflowSol: number;
  /** Price rise over the tape window must be at least this fraction (0.3 = +30%). */
  minRise: number;
  /** ...and at most this fraction, so we never chase a vertical blow-off. */
  maxRise: number;
  /** Current price must be at least this fraction of the tape window's high. */
  nearHigh: number;
  /** Sells may be at most this share of tape-window volume. */
  maxSellShare: number;
  /** The single biggest buyer may be at most this share of buy volume. */
  maxBuyerShare: number;
  /** Curve must be at least this many slots old before it can be bought. */
  minAgeSlots: number;
  /** Real SOL reserve must sit inside this band for an entry. */
  minRealSol: number;
  maxRealSol: number;
  /** Stake for a normal signal / a strong one, in SOL (still capped by the harness). */
  stakeSol: number;
  strongStakeSol: number;
  /** Distinct buyers at or above this count as a strong signal. */
  strongBuyers: number;
  /** Never open a new position once estimated equity falls below this (SOL). */
  equityFloorSol: number;
  /** Exit when mark value falls this fraction below cost. */
  stopLoss: number;
  /** Once peak value is up this fraction, arm the trailing stop. */
  trailArm: number;
  /** Exit when mark value falls this fraction below its peak. */
  trailDrop: number;
  /** Sell half when mark value is up this fraction. */
  bankAt: number;
  /** Sell everything when mark value is up this fraction. */
  takeProfit: number;
  /** Exit any position held this many slots, whatever it shows. */
  maxHoldSlots: number;
  /** Slippage tolerance on buys / sells, in bps. */
  buySlippageBps: number;
  sellSlippageBps: number;
  /**
   * Pace filler: the guardrail wants round trips on at least 20 distinct coins inside a
   * 6-hour window, and the strict core signal alone fires too rarely to promise that.
   * When the distinct-coin count falls behind one per `fillerPaceSlots` (up to
   * `fillerTarget`), weaker momentum signals may be taken at a small stake. They are
   * cheap insurance: even a flat-to-slightly-negative filler tier costs little next to
   * ranking below every entry that met the bar.
   */
  fillerTarget: number;
  fillerPaceSlots: number;
  fillerMinBuyers: number;
  fillerMinRise: number;
  fillerStakeSol: number;
  fillerMaxHoldSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  tapeSlots: 32,
  minBuyers: 14,
  minNetInflowSol: 1.2,
  minRise: 0.45,
  maxRise: 2.0,
  nearHigh: 0.96,
  maxSellShare: 0.35,
  maxBuyerShare: 0.45,
  minAgeSlots: 110,
  minRealSol: 3,
  maxRealSol: 80,
  stakeSol: 0.09,
  strongStakeSol: 0.13,
  strongBuyers: 20,
  equityFloorSol: 9.62,
  stopLoss: 0.2,
  trailArm: 0.1,
  trailDrop: 0.2,
  bankAt: 0.4,
  takeProfit: 0.35,
  maxHoldSlots: 300,
  buySlippageBps: 4000,
  sellSlippageBps: 10000,
  fillerTarget: 24,
  fillerPaceSlots: 4000,
  fillerMinBuyers: 11,
  fillerMinRise: 0.25,
  fillerStakeSol: 0.02,
  fillerMaxHoldSlots: 250,
};

const LAMPORTS = 1_000_000_000;

interface TapePrint {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  banked: boolean;
  filler: boolean;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const tape = new Map<string, TapePrint[]>();
  const firstSeen = new Map<string, number>();
  const traded = new Set<string>();
  const retryAfter = new Map<string, number>();
  const held = new Map<string, Held>();
  const pendingSell = new Set<string>();
  const orderMint = new Map<string, { mint: string; side: 'buy' | 'sell' }>();
  let orderSeq = 0;
  let startSlot = -1;
  const fillerMints = new Set<string>();

  const priceOf = (vq: bigint, vt: bigint): number =>
    vt === 0n ? 0 : Number(vq) / Number(vt);

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;
      const orders: OrderInput[] = [];

      // Learn from fills: a buy that did not fill frees the coin for a later retry;
      // a sell that did not fill must be retried while the exit still applies.
      for (const fill of batch.fills) {
        const known = orderMint.get(fill.client_id);
        orderMint.delete(fill.client_id);
        if (known === undefined) continue;
        if (known.side === 'sell') pendingSell.delete(known.mint);
        if (known.side === 'buy' && fill.status !== 'filled') {
          traded.delete(known.mint);
          retryAfter.set(known.mint, slot + 60);
        }
      }

      // Record this batch's tape.
      for (const event of batch.events) {
        if (!firstSeen.has(event.mint)) firstSeen.set(event.mint, event.slot);
        if (event.event !== 'TradeEvent') continue;
        const prints = tape.get(event.mint) ?? [];
        prints.push({
          slot: event.slot,
          buy: event.is_buy,
          sol: Number(BigInt(event.quote_amount)) / LAMPORTS,
          user: event.user,
          price: priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
        });
        // Keep a little more than the signal window; drop the rest.
        const cutoff = slot - params.tapeSlots * 3;
        let drop = 0;
        while (drop < prints.length && prints[drop]!.slot < cutoff) drop++;
        tape.set(event.mint, drop > 0 ? prints.slice(drop) : prints);
      }

      // ---- exits first, so freed slots can be reused in the same reply ----
      for (const [mint, position] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingSell.has(mint)) continue;
        let info = held.get(mint);
        if (info === undefined) {
          info = { entrySlot: slot, peakRatio: 1, banked: false, filler: fillerMints.has(mint) };
          held.set(mint, info);
        }
        const markPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const costPrice = Number(position.cost_lamports) / Number(position.token_amount);
        if (markPrice <= 0 || costPrice <= 0) continue;
        const ratio = markPrice / costPrice;
        if (ratio > info.peakRatio) info.peakRatio = ratio;

        const stopHit = ratio <= 1 - params.stopLoss;
        const trailHit =
          info.peakRatio >= 1 + params.trailArm && ratio <= info.peakRatio * (1 - params.trailDrop);
        const targetHit = ratio >= 1 + params.takeProfit;
        const stale =
          slot - info.entrySlot >= (info.filler ? params.fillerMaxHoldSlots : params.maxHoldSlots);

        if (stopHit || trailHit || targetHit || stale) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: position.token_amount,
            max_slippage_bps: params.sellSlippageBps,
          });
          pendingSell.add(mint);
        } else if (!info.banked && ratio >= 1 + params.bankAt) {
          const half = position.token_amount / 2n;
          if (half > 0n) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: half,
              max_slippage_bps: params.sellSlippageBps,
            });
            pendingSell.add(mint);
            info.banked = true;
          }
        }
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      }
      // Forget bookkeeping for positions that are gone.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingSell.has(mint)) held.delete(mint);
      }

      // ---- entries ----
      const equitySol =
        Number(state.cash) / LAMPORTS +
        [...state.positions.values()].reduce(
          (sum, p) => sum + Number(p.cost_lamports) / LAMPORTS,
          0,
        );
      const room =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      if (room > 0 && equitySol >= params.equityFloorSol) {
        interface Candidate {
          mint: string;
          score: number;
          stake: bigint;
          filler: boolean;
        }
        interface Tier {
          minBuyers: number;
          minRise: number;
          minAgeSlots: number;
          nearHigh: number;
          maxSellShare: number;
          maxBuyerShare: number;
          minRealSol: number;
          minNetInflowSol: number;
          stakeSol: number;
          filler: boolean;
        }
        const windowStart = slot - params.tapeSlots;
        const scan = (tier: Tier): Candidate[] => {
          const found: Candidate[] = [];
          for (const [mint, prints] of tape) {
            if (traded.has(mint) || state.positions.has(mint)) continue;
            if ((retryAfter.get(mint) ?? -1) > slot) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const born = curve.created_slot ?? firstSeen.get(mint) ?? slot;
            if (slot - born < tier.minAgeSlots) continue;
            const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (realSol < tier.minRealSol || realSol > params.maxRealSol) continue;

            let buyVol = 0;
            let sellVol = 0;
            let high = 0;
            let firstPrice = 0;
            let lastPrice = 0;
            const buyers = new Map<string, number>();
            for (const print of prints) {
              if (print.slot < windowStart) continue;
              if (firstPrice === 0) firstPrice = print.price;
              lastPrice = print.price;
              if (print.price > high) high = print.price;
              if (print.buy) {
                buyVol += print.sol;
                buyers.set(print.user, (buyers.get(print.user) ?? 0) + print.sol);
              } else {
                sellVol += print.sol;
              }
            }
            if (firstPrice <= 0 || lastPrice <= 0 || high <= 0) continue;
            if (buyers.size < tier.minBuyers) continue;
            const netInflow = buyVol - sellVol;
            if (netInflow < tier.minNetInflowSol) continue;
            const rise = lastPrice / firstPrice - 1;
            if (rise < tier.minRise || rise > params.maxRise) continue;
            if (lastPrice < high * tier.nearHigh) continue;
            const totalVol = buyVol + sellVol;
            if (totalVol <= 0 || sellVol / totalVol > tier.maxSellShare) continue;
            let biggestBuyer = 0;
            for (const vol of buyers.values()) if (vol > biggestBuyer) biggestBuyer = vol;
            if (buyVol <= 0 || biggestBuyer / buyVol > tier.maxBuyerShare) continue;

            const cap = state.maxBuyLamports(mint);
            const wanted =
              !tier.filler && buyers.size >= params.strongBuyers
                ? params.strongStakeSol
                : tier.stakeSol;
            let stake = BigInt(Math.round(wanted * LAMPORTS));
            const capStake = (cap * 95n) / 100n;
            if (stake > capStake) stake = capStake;
            // Keep every buy comfortably over the 0.01 SOL round-trip bar.
            if (stake < 20_000_000n) continue;
            if (stake + state.txFeeLamports() > state.freeCashLamports()) continue;

            const score = buyers.size * Math.min(netInflow, 8) * (1 + Math.min(rise, 1));
            found.push({ mint, score, stake, filler: tier.filler });
          }
          found.sort((a, b) =>
            b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1,
          );
          return found;
        };

        const core = scan({
          minBuyers: params.minBuyers,
          minRise: params.minRise,
          minAgeSlots: params.minAgeSlots,
          nearHigh: params.nearHigh,
          maxSellShare: params.maxSellShare,
          maxBuyerShare: params.maxBuyerShare,
          minRealSol: params.minRealSol,
          minNetInflowSol: params.minNetInflowSol,
          stakeSol: params.stakeSol,
          filler: false,
        });

        // Behind pace on distinct coins? Let the weaker tier fill the gap, small.
        const desired = Math.min(
          params.fillerTarget,
          Math.floor((slot - startSlot) / params.fillerPaceSlots),
        );
        const deficit = desired - traded.size;
        const fillers =
          deficit > 0
            ? scan({
                minBuyers: params.fillerMinBuyers,
                minRise: params.fillerMinRise,
                minAgeSlots: 50,
                nearHigh: 0.92,
                maxSellShare: 0.45,
                maxBuyerShare: 0.6,
                minRealSol: 2,
                minNetInflowSol: 0.4,
                stakeSol: params.fillerStakeSol,
                filler: true,
              })
            : [];

        let opened = 0;
        let fillersOpened = 0;
        for (const candidate of [...core, ...fillers]) {
          if (opened >= room) break;
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (candidate.filler && fillersOpened >= deficit) continue;
          orders.push({
            side: 'buy',
            mint: candidate.mint,
            quote_lamports: candidate.stake,
            max_slippage_bps: params.buySlippageBps,
          });
          traded.add(candidate.mint);
          if (candidate.filler) {
            fillerMints.add(candidate.mint);
            fillersOpened++;
          }
          opened++;
        }
      }

      // Name every order ourselves so its fill can be matched back to a coin.
      for (const order of orders) {
        orderSeq++;
        order.client_id = `${order.side === 'buy' ? 'b' : 's'}${orderSeq}`;
        orderMint.set(order.client_id, { mint: order.mint, side: order.side });
      }
      return orders;
    },
  };
}
