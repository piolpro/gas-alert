# gas-alert

Check gas prices, wait for cheaper transactions, and send alerts from a terminal or GitHub Actions. Public RPCs work without API keys; nothing is signed or broadcast.

## Install

Use Node.js 18.13+ (a currently supported Node release is recommended). No runtime dependencies or npm registry publication:

```bash
npx --yes github:piolpro/gas-alert#v0.1.0 now
npm install --global github:piolpro/gas-alert#v0.1.0
gas-alert --help
```

Or download/extract the source from [the release](https://github.com/piolpro/gas-alert/releases/tag/v0.1.0) and run `node src/cli.js --help` from its root.

## CLI

Examples below are snapshots from the public chains; fees will change. With no explicit chain, `check`, `watch`, `history` and `estimate` use Ethereum; `now` queries all built-in chains. All commands support `--json`; `watch --json` emits one object per reading and a final timeout object if it times out. In JSON mode, ordinary command errors are JSON on stderr; a multi-chain `now` includes any failed chain rows in its array.

### Compare chains

```console
$ gas-alert now --chains ethereum,base,optimism
Chain     Base (gwei)  Priority (gwei)  Total (gwei)  21k gas (USD)
ethereum  0.058059369  0.011            0.069059369   $0.002395
base      0.005        0.008385444      0.013385444   $0.0004641
optimism  0.000022701  0.000001         0.000023701   $8.218e-7
Transfer costs are execution only.
```

### Check a threshold

```console
$ gas-alert check --chain base --below 100
base total: 0.055 gwei (below 100 gwei)
$ gas-alert check --chain base --below 0
base total: 0.055 gwei (at or above 0 gwei)
```

Thresholds are non-negative gwei (up to nine decimal places) and comparisons are strictly below. Select `--metric total|base|priority` (default `total`). When available, total is the RPC's next-block base fee plus the prior block's 50th-percentile priority fee, an indication rather than a transaction inclusion guarantee. If fee history is unavailable, or on BNB Smart Chain, gas-alert uses `eth_gasPrice` for total; the base and priority metrics aren't available in that mode.

### Wait for cheaper gas

```console
$ gas-alert watch --chain ethereum --below 8 --interval 30 --timeout 3600
ethereum total: 0.063121829 gwei (below 8 gwei)
```

By default, watch reads immediately, then polls every 30 seconds for up to 3,600 seconds and exits as soon as the threshold is met. Use `--continuous` to keep running (press Ctrl+C to stop); it has no deadline unless you set `--timeout`. Continuous watch alerts once on initial low gas, then rearms after a reading at or above the threshold. A new low period can alert once the cooldown expires if gas is still low. The default cooldown is 300 seconds; set `--cooldown 0` to disable it.

### Pick a threshold from recent history

```console
$ gas-alert history --chain ethereum --blocks 1024
ethereum base fee over 1024 blocks (gwei)
min 0.035389511 | p10 0.041406157 | p25 0.043418574 | median 0.047019329 | p75 0.055241786 | p90 0.099071341 | max 0.179884093
Current is at p79 (0.058059369 gwei).
```

History uses contiguous mined blocks (default 1,024, up to 10,000) and compares the pending base fee against them. Use the resulting percentiles with `--metric base`, not as a total-fee percentile. This requires an RPC that supports `eth_feeHistory`.

### Estimate a transaction cost

```console
$ gas-alert estimate --chain base --type swap
base: 9.24936e-7 ETH ($0.001527) at 150000 gas and 0.00616624 gwei
Scope: execution only.
```

Set `--gas` to a custom gas-unit count or choose a rough preset: `transfer` (21,000, default), `erc20` (65,000), `swap` (150,000), or `nft-mint` (120,000). Actual contracts may use very different amounts. USD prices are approximate, from Chainlink feeds on Ethereum (ETH, BNB, AVAX) and BNB Smart Chain (POL). Estimates still work with no USD value if the price is stale, unavailable, or unknown.

Without transaction bytes this is **execution only**, not the complete cost on rollups. On Base and Optimism, pass `--tx 0x…` with a serialized **unsigned** transaction to include the L1 data fee quoted by that chain's GasPriceOracle. This still excludes any operator fee. `now` always reports execution-only costs for 21,000 gas units.

### Chains and RPC overrides

Built-ins (with public endpoint failover): `ethereum` (1), `base` (8453), `arbitrum` (42161), `optimism` (10), `polygon` (137), `bsc` (56), `avalanche` (43114), `linea` (59144), `scroll` (534352), and `zksync` (324).

Use `--rpc URL` to replace the configured endpoints for one chain. For a different EVM chain, use `--rpc URL --chain-id ID` and optionally `--chain NAME`. The CLI verifies the RPC serves the expected chain ID before reading fees. A custom chain with no built-in metadata has no USD conversion.

### Alerts and exit status

```bash
GAS_ALERT_WEBHOOK=https://example.com/gas gas-alert check --chain base --below 0.05 \
  --message '{chain} gas is {gwei} gwei (target {threshold})'
```

Combine any number of notification channels. A flag takes precedence over its matching environment variable.

| Flag | Environment variable | Notes |
| --- | --- | --- |
| `--webhook` | `GAS_ALERT_WEBHOOK` | POST JSON: `chain`, `chainId`, `metric`, `value`, `threshold` (both in gwei), ISO `timestamp`, and `message`. |
| `--discord` | `GAS_ALERT_DISCORD` | Discord incoming webhook URL. |
| `--slack` | `GAS_ALERT_SLACK` | Slack incoming webhook URL. |
| `--telegram-token` | `GAS_ALERT_TELEGRAM_TOKEN` | Telegram bot token; both Telegram values are required. |
| `--telegram-chat` | `GAS_ALERT_TELEGRAM_CHAT` | Telegram chat ID or channel username. |
| `--message` | `GAS_ALERT_MESSAGE` | Text template: `{chain}`, `{gwei}`, `{threshold}`. |

Prefer environment variables for credentials so they aren't passed on the CLI command line. With no destinations, the CLI simply reports the reading and exit code.

| Code | Meaning |
| --- | --- |
| `0` | Success; for `check` and finite `watch`, gas is below the threshold. |
| `1` | At or above threshold (`check`), or deadline reached (`watch`). |
| `2` | Invalid input, RPC or metric unavailable, or any configured notification failed. Other destinations may still have received it. |

## GitHub Action

The composite action runs on the runner's Node.js (18.13 or newer), with no build or install step. It supports `command` (`check` or finite `watch`), `chain`, `chain-id`, `below` (required), `metric`, `rpc`, `interval`, `timeout`, `webhook`, `discord`, `slack`, `telegram-token`, `telegram-chat`, and `message`. Prefer Actions secrets for private RPC URLs or notification credentials.

The outputs are `gwei` (last selected metric, empty if the watch timed out before any reading) and `below` (`'true'` or `'false'`). By default, a miss or watch timeout is not a step failure. Set `fail-when-above: 'true'` to fail the step on a miss or timeout. Invalid input, RPC and notification errors always fail the step.

### Scheduled Discord check

```yaml
name: Base gas alerts
on:
  schedule:
    - cron: '*/15 * * * *'
  workflow_dispatch:
permissions: {}
jobs:
  alert:
    runs-on: ubuntu-latest
    steps:
      - uses: piolpro/gas-alert@v0.1.0
        with:
          chain: base
          below: '0.05'
          discord: ${{ secrets.DISCORD_WEBHOOK }}
```

Each run checks independently; a sustained low price can trigger more than one alert across scheduled runs.

### Wait for cheap gas before deploying

```yaml
name: Deploy when gas is cheap
on: workflow_dispatch
permissions: {}
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - id: gas
        uses: piolpro/gas-alert@v0.1.0
        with:
          command: watch
          chain: ethereum
          below: '8'
          interval: '30'
          timeout: '900'
          fail-when-above: 'true'
      - name: Deploy
        if: steps.gas.outputs.below == 'true'
        run: echo "Replace this with your deployment command."
```

## Development

Run `npm test` from the repository root. Tests use mocked RPC and notification responses (no external network).

[MIT license](LICENSE).
