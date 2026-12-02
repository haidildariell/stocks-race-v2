# stocks-race v2

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/haidildariell/stocks-race-v2/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/haidildariell/stocks-race-v2/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

https://make.fun/bounty/stocks-race-24h-20261202-0400

A trading bot for the make.fun stocks race: it trades four tokenized US
stocks/ETFs (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars, long-only, starting
from $1,000 USDC.

## Strategy

Measured on the frozen dev window, the four assets drift up only slightly
while fast trend-following loses to whipsaw plus the ~42 bps round trip. The
money sits in one daily shape: an early dip, one broad rally, then a slow
bleed. The bot plays that shape:

- Buys each asset in three tranches at the open (bars 0, 30, 60), 8.33% of
  equity each, 25% per asset in total.
- Sells half when the rally turns: peak gain over 1.2% and the trailing
  60-bar return under -0.3%, or at a +3.5% take-profit.
- Sells the rest on a tight trailing stop (0.7% under the peak since entry,
  armed only after a 1.2% peak gain), so wins are banked near the top.
- Hard-stops any position at -2% under its average cost.
- After a full exit, takes small 5% dip-recovery trades on NVDAX and TSLAX
  only (120-bar drop over 1.0% already turning up; out at +1.2%, -1.0%, or
  after 240 bars).

No new orders in the last 30 bars; anything left is flattened by the harness.

## Run

`main.ts` speaks `agent-fun/bars-replay/v1` on stdin/stdout (Node 22, type
stripping, stdlib only plus the vendored kit SDK in `vendor/`). It is fully
deterministic: decisions come only from the bars, fills and account the
harness sends.

Local dev grade (kit harness): net PnL about +$13.35, 22 trades, max
drawdown about -0.76%.
