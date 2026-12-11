# Strategy

## Goal

Start with 1.0 BTC of paper money, trade ETH, SOL and RAY (each quoted in
BTC) on 15-minute candles, and finish the 288-step window with the most BTC.
The score is `final BTC × (1 − worst drawdown)`, so a strategy that gains 5%
and then gives back 5% scores about the same as doing nothing: protecting the
equity peak matters as much as catching the move. Every trade pays a 0.3% fee
and must be at least 20% of total holdings, and every order fills at the next
candle's open, one step after the decision — so signals must survive one bar
of lag and beat the round-trip fee.

## What the practice window showed

On the practice window (2026-12-01 → 12-04) all three assets drifted up
against BTC (+7% to +10% buy-and-hold) with 15-minute noise of roughly
0.3–0.5% per candle against a drift of only ~0.03% per candle. That means:

- A candle-by-candle momentum flip-flop (buy every up candle, sell every
  down candle) churns through fees and whipsaws; in offline simulation it
  scored below 1.0 BTC.
- Buy-and-hold-all scored best on this window (~1.05), but it has no defence
  at all if the final window trends down against BTC.
- A slow trend filter with a demanding exit keeps most of the uptrend while
  still getting out of a real reversal. That is the design below.

## Rules

Per asset, independently, on log prices:

1. **Trend filter.** Fast EMA over 10 candles vs slow EMA over 40 candles
   (2.5 h vs 10 h). The fast EMA must be above the slow EMA to be long.
2. **Entry.** When flat, buy 33% of total holdings when the fast EMA is above
   the slow EMA **and** the 10-candle log-momentum is above +0.1%. The
   momentum gate keeps the bot out of flat, choppy stretches where the EMAs
   cross back and forth. A buy is only sent when the bot's own tracked BTC
   balance covers the spend after reserving pending buys.
3. **Exit (sell 100%).** When long, sell everything on the first of:
   - **Trend turn:** fast EMA below slow EMA while 10-candle momentum is
     worse than −1.0% — a confirmed reversal, not a single red candle.
   - **Trailing stop:** close 3% below the highest close (or fill open)
     since entry — caps the drawdown a position can contribute.
   - **Hard stop:** close 3% below the fill price.
4. **Cooldown.** After an exit, no re-entry in the same asset for 4 steps,
   so a one-bar bounce does not buy straight back into a falling asset.
5. **Endgame.** No new buys in the last 4 steps: an order decided on the
   last step never fills, and a late buy has no time to earn its fee back.
   Exits stay live until the end.

## Bookkeeping

The bot mirrors the harness ledger in BigInt (pBTC): BTC balance, position
quantities, pending orders and total holdings E (balance + positions at
latest close). An order is treated as filled only when the asset's next line
closes exactly 15 minutes later, at that candle's open, less the 0.3% fee;
otherwise it was rejected and the state is unchanged. A buy whose quantity
would floor to 0 moves no BTC.

## Parameters (tuned on the practice window, not fitted bar-by-bar)

| Parameter | Value |
|---|---|
| Fast / slow EMA | 10 / 40 candles |
| Momentum window | 10 candles |
| Enter momentum | > +0.1% |
| Exit momentum | < −1.0% (with fast < slow) |
| Trailing stop / hard stop | 3% / 3% |
| Buy size | 33% of total holdings |
| Exit size | 100% |
| Cooldown after exit | 4 steps |
| No-buy tail | last 4 steps |

Offline simulation of these rules on the practice window scored ≈ 1.03 BTC
(final ≈ 1.055 BTC, worst drawdown ≈ 2.4%, 15 trades), vs ≈ 1.05 for
buy-and-hold-all and below 1.0 for per-candle momentum flipping. The gap to
buy-and-hold is the insurance premium for the exit rules; it is what the bot
pays to avoid riding a downtrend in the final window.

## Properties

- Deterministic: no randomness, no clock, no network, nothing on stderr.
- One decision per input line, in lockstep; exits cleanly at end of input.
- Node 22, standard library only, single file `main.ts`.
