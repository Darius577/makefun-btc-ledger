// BTC Ledger bot: EMA trend-following with momentum filter and drawdown guard.
//
// Strategy (see STRATEGY.md for the full write-up): for each of ETH, SOL and
// RAY, quoted in BTC, follow the medium-term trend and sit out the rest.
//   - Enter when the fast EMA (10 candles) is above the slow EMA (40 candles)
//     and the 10-candle log-momentum is positive: the asset is rising against
//     BTC. Buy 33% of total holdings.
//   - Exit 100% when the trend turns (fast EMA below slow EMA while the
//     10-candle momentum is worse than -1.2%), or when the close falls 3%
//     below the peak since entry (trailing stop), or 3% below the fill price
//     (hard stop). A 4-step cooldown after an exit stops whipsaw re-entries.
//   - No new buys in the last 4 steps: an order decided on the last step
//     never fills, so late buys only add risk.
//
// The protocol (agent-fun/btc-ledger/v1): one JSON candle line in on stdin,
// exactly one JSON decision line out on stdout, in lockstep, until stdin
// closes. Prices are exact integer strings in pBTC per whole unit; all money
// math here is BigInt so no rounding ever leaks in. Indicators use log
// prices (plain numbers) only for comparisons, never for money.
//
// The bot tracks its own ledger, mirroring the harness rules, so it knows
// its BTC balance, its positions and its total holdings E at every line:
//   - A buy of N spends floor(E * N / 100) and fills at the next candle's
//     open, less the 0.3% fee; it is only sent when the BTC balance covers
//     it after pending buys are reserved.
//   - A sell of N sells that much at the latest close (or the whole position
//     when that is more) and fills at the next candle's open, less the fee.
//   - An order fills only when this asset's next line closes exactly one
//     step (15 minutes) later; otherwise it was rejected and nothing changed.
//   - Deterministic: no randomness, no clock, no network, no stderr output.

const STEP_MS = 15 * 60_000;
const TOTAL_STEPS = 288;
const NO_BUY_LAST_STEPS = 4;
const SCALE = 1_000_000_000_000n; // 10^12: pBTC per BTC, and 10^-12 units per qty unit
const FEE_NUM = 9970n; // 0.3% fee: keep 9970 / 10000
const FEE_DEN = 10000n;

// Indicator parameters, tuned on the practice window (see STRATEGY.md).
const FAST_SPAN = 10;
const SLOW_SPAN = 40;
const MOM_N = 10;
const MOM_ENTER = 0.001; // 10-candle log-momentum must beat +0.1% to enter
const MOM_EXIT = -0.01; // ... and be worse than -1.0% (with fast < slow) to exit
const TRAIL_DROP = Math.log(0.97); // exit 3% below the peak since entry
const STOP_DROP = Math.log(0.97); // exit 3% below the fill price
const BUY_PCT = 33;
const COOLDOWN_STEPS = 4;

const HOLD = '{"action":"hold"}\n';

interface Pending {
  side: "buy" | "sell";
  amount: bigint; // buy: pBTC spend; sell: quantity in 10^-12 units
  t: number;
}

interface AssetState {
  logCloses: number[]; // log of each close price, oldest first
  emaFast: number | null;
  emaSlow: number | null;
  qty: bigint; // position, in 10^-12 units
  latestClose: bigint; // latest close price, pBTC per whole unit
  pending: Pending | null;
  entryLog: number; // log fill price of the current position
  peakLog: number; // log of the highest close (or fill open) since entry
  coolUntilStep: number; // earliest step index at which a new buy is allowed
}

const assets = new Map<string, AssetState>();

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = {
      logCloses: [],
      emaFast: null,
      emaSlow: null,
      qty: 0n,
      latestClose: 0n,
      pending: null,
      entryLog: 0,
      peakLog: 0,
      coolUntilStep: 0,
    };
    assets.set(asset, s);
  }
  return s;
}

// The bot's own ledger: BTC balance in pBTC, starting at 1 BTC.
let btcBalance = 1_000_000_000_000n;
let lastT = -1;
let stepIndex = -1; // increments once per distinct candle timestamp

function totalHoldings(): bigint {
  let e = btcBalance;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.latestClose > 0n) e += (s.qty * s.latestClose) / SCALE;
  }
  return e;
}

function pendingBuySpend(): bigint {
  let spend = 0n;
  for (const s of assets.values()) {
    if (s.pending !== null && s.pending.side === "buy") spend += s.pending.amount;
  }
  return spend;
}

/**
 * Resolve the order decided on this asset's previous line. It filled at this
 * candle's open only when this line is exactly one step later; otherwise the
 * replay rejected it and the position is unchanged.
 */
function resolvePending(s: AssetState, t: number, open: bigint): void {
  const p = s.pending;
  s.pending = null;
  if (p === null || t !== p.t + STEP_MS) return;
  if (p.side === "buy") {
    const afterFee = (p.amount * FEE_NUM) / FEE_DEN;
    const bought = (afterFee * SCALE) / open;
    if (bought > 0n) {
      btcBalance -= p.amount;
      s.qty += bought;
      s.entryLog = Math.log(Number(open));
      s.peakLog = s.entryLog;
    }
    // A buy whose quantity floors to 0 is rejected at the fill: no BTC moves.
  } else {
    const sold = p.amount < s.qty ? p.amount : s.qty;
    if (sold > 0n) {
      btcBalance += ((sold * open) / SCALE) * FEE_NUM / FEE_DEN;
      s.qty -= sold;
    }
  }
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== "object") return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== "string" ||
    !Number.isSafeInteger(t) ||
    typeof open !== "string" ||
    typeof close !== "string" ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  const openB = BigInt(open);
  const closeB = BigInt(close);
  if (openB <= 0n || closeB <= 0n) return HOLD;

  if (tNum !== lastT) {
    lastT = tNum;
    stepIndex += 1;
  }

  const s = stateFor(asset);
  resolvePending(s, tNum, openB);
  s.latestClose = closeB;

  const logClose = Math.log(Number(closeB));
  s.logCloses.push(logClose);
  const alphaFast = 2 / (FAST_SPAN + 1);
  const alphaSlow = 2 / (SLOW_SPAN + 1);
  s.emaFast = s.emaFast === null ? logClose : alphaFast * logClose + (1 - alphaFast) * s.emaFast;
  s.emaSlow = s.emaSlow === null ? logClose : alphaSlow * logClose + (1 - alphaSlow) * s.emaSlow;

  const held = s.qty > 0n;
  if (held && logClose > s.peakLog) s.peakLog = logClose;

  const momentum =
    s.logCloses.length > MOM_N
      ? logClose - s.logCloses[s.logCloses.length - 1 - MOM_N]
      : 0;

  // --- Exit: trend turned, trailing stop, or hard stop. Sell everything. ---
  if (held && s.emaFast !== null && s.emaSlow !== null) {
    const trendTurned = s.emaFast < s.emaSlow && momentum < MOM_EXIT;
    const trailedOff = logClose < s.peakLog + TRAIL_DROP;
    const stoppedOut = logClose < s.entryLog + STOP_DROP;
    if (trendTurned || trailedOff || stoppedOut) {
      const e = totalHoldings();
      const wanted = (e * SCALE) / closeB; // sell 100% of E worth, at latest close
      const amount = wanted < s.qty ? wanted : s.qty;
      if (amount > 0n) {
        s.pending = { side: "sell", amount, t: tNum };
        s.coolUntilStep = stepIndex + COOLDOWN_STEPS;
        return '{"action":"sell","pct":100}\n';
      }
    }
    return HOLD;
  }

  // --- Enter: uptrend confirmed, momentum positive, no pending buy. ---
  if (
    !held &&
    s.pending === null &&
    s.emaFast !== null &&
    s.emaSlow !== null &&
    s.logCloses.length > SLOW_SPAN &&
    stepIndex < TOTAL_STEPS - NO_BUY_LAST_STEPS &&
    stepIndex >= s.coolUntilStep &&
    s.emaFast > s.emaSlow &&
    momentum > MOM_ENTER
  ) {
    const e = totalHoldings();
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n && spend <= btcBalance - pendingBuySpend()) {
      s.pending = { side: "buy", amount: spend, t: tNum };
      return `{"action":"buy","pct":${BUY_PCT}}\n`;
    }
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString("utf8");
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString("utf8");
}

for await (const line of stdinLines()) {
  const out = decide(line);
  if (!process.stdout.write(out)) {
    await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
  }
}
