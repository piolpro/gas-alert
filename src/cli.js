#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CHAINS, resolveChain } from './chains.js';
import { estimate, GAS_TYPES, prices } from './cost.js';
import { describeGas, readGas, readHistory } from './gas.js';
import { notifier } from './notify.js';
import { createRpc, gwei } from './rpc.js';

const HELP = `Usage: gas-alert <command> [options]

Commands:
  now       [--chains ethereum,base]        Show current prices and transfer costs
  check     --chain base --below 0.05       Check once; alert if strictly below
  watch     --chain ethereum --below 8      Poll until below or timed out
  history   --chain ethereum --blocks 1024  Show base fee percentiles
  estimate  --chain base --type swap        Estimate transaction cost

Shared options: --chain, --rpc, --chain-id, --json
Check/watch: --metric total|base|priority, --webhook, --discord, --slack,
             --telegram-token, --telegram-chat, --message
Watch:       --interval <seconds>, --timeout <seconds>, --continuous,
             --cooldown <seconds>
Estimate:    --gas <units> or --type transfer|erc20|swap|nft-mint,
             --tx <serialized-unsigned-hex> (Base and Optimism only)
Exit codes:  0 success/below, 1 at or above threshold (check) or timeout (watch),
             2 invalid input, unavailable data or delivery failure.
`;

const SHARED = ['chain', 'rpc', 'chain-id', 'json', 'help'];
const ALERT = ['below', 'metric', 'webhook', 'discord', 'slack', 'telegram-token', 'telegram-chat', 'message'];
const OPTIONS = {
  now: ['chains'], check: ALERT, watch: [...ALERT, 'interval', 'timeout', 'continuous', 'cooldown'],
  history: ['blocks'], estimate: ['gas', 'type', 'tx'],
};

function whole(value, name, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`--${name} must be an integer between ${min} and ${max}`);
  }
  return number;
}

function thresholdWei(value) {
  if (value === undefined || value.length > 30 || !/^(?:\d+(?:\.\d{1,9})?|\.\d{1,9})$/.test(value)) {
    throw new Error('--below is required and must be non-negative gwei with at most 9 decimal places');
  }
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 1_000_000_000n + BigInt(fraction.padEnd(9, '0'));
}

function optionsFor(command, args) {
  const booleans = new Set(['json', 'help', 'continuous']);
  const names = [...SHARED, ...OPTIONS[command]];
  const options = Object.fromEntries(names.map((name) => [name, {
    type: booleans.has(name) ? 'boolean' : 'string',
    ...(name === 'help' ? { short: 'h' } : {}),
  }]));
  try {
    return parseArgs({ args, options }).values;
  } catch {
    throw new Error(`Invalid arguments for ${command}; see gas-alert ${command} --help`);
  }
}

function inputs(opts) {
  const id = whole(opts['chain-id'], 'chain-id');
  return resolveChain(opts.chain, opts.rpc, id);
}

function usd(value) {
  return value === null ? 'unavailable' : `$${value.toPrecision(4)}`;
}

async function now(opts, io) {
  if (opts.chains !== undefined && (opts.chain !== undefined || opts.rpc !== undefined || opts['chain-id'] !== undefined)) {
    throw new Error('--chains cannot be combined with --chain, --rpc or --chain-id');
  }
  const selected = opts.chain !== undefined || opts.rpc !== undefined || opts['chain-id'] !== undefined
    ? [inputs(opts)]
    : [...new Set(opts.chains === undefined ? Object.keys(CHAINS) : opts.chains.split(',').map((name) => name.trim()))]
        .map((name) => {
          if (!name) throw new Error('--chains requires non-empty chain names');
          return resolveChain(name);
        });
  const price = prices();
  const rows = await Promise.all(selected.map(async (chain) => {
    try {
      const rpc = createRpc(chain);
      const gas = await readGas(chain, rpc);
      const cost = await estimate(chain, rpc, gas, GAS_TYPES.transfer, null, await price(chain.token));
      return { chain: chain.name, ...describeGas(gas), transferUsd: cost.usdCost, scope: cost.scope };
    } catch (error) {
      return { chain: chain.name, error: error.message };
    }
  }));
  if (opts.json) io.log(JSON.stringify(rows));
  else {
    const fields = ['Chain', 'Base (gwei)', 'Priority (gwei)', 'Total (gwei)', '21k gas (USD)'];
    const data = rows.filter((row) => !row.error).map((row) => [
      row.chain, row.baseGwei ?? '-', row.priorityGwei ?? '-', row.totalGwei, usd(row.transferUsd),
    ]);
    const widths = fields.map((label, i) => Math.max(label.length, ...data.map((row) => String(row[i]).length)));
    for (const row of [fields, ...data]) io.log(row.map((cell, i) => String(cell).padEnd(widths[i])).join('  ').trimEnd());
    io.log('Transfer costs are execution only.');
    for (const row of rows) if (row.error) io.error(`${row.chain}: ${row.error}`);
  }
  return { code: rows.some((row) => row.error) ? 2 : 0 };
}

function showAlert(result, opts, io) {
  const { chain, metric, value, threshold, below } = result;
  io.log(opts.json ? JSON.stringify(result)
    : `${chain} ${metric}: ${value} gwei (${below ? 'below' : 'at or above'} ${threshold} gwei)`);
}

async function alert(command, opts, chain, io, env) {
  const threshold = thresholdWei(opts.below);
  const metric = opts.metric ?? 'total';
  if (!['total', 'base', 'priority'].includes(metric)) throw new Error('--metric must be total, base or priority');
  const notify = notifier(opts, env);
  const interval = whole(opts.interval, 'interval', 30, 1, 2147483) * 1000;
  const cooldown = whole(opts.cooldown, 'cooldown', 300, 0, 2147483) * 1000;
  const timeout = whole(opts.timeout, 'timeout', opts.continuous ? undefined : 3600, 1, 2147483);
  if (opts.cooldown !== undefined && !opts.continuous) throw new Error('--cooldown requires --continuous');
  const controller = new AbortController();
  const { signal } = controller;
  const rpc = createRpc(chain, signal);
  const timer = command === 'watch' && timeout !== undefined
    ? setTimeout(() => controller.abort(), timeout * 1000)
    : undefined;
  let lastAlert = -Infinity;
  let alerted = false;
  let sample;
  try {
    do {
      const gas = await readGas(chain, rpc);
      const value = gas[metric];
      if (value === null) throw new Error(`${metric} fee unavailable from ${gas.source}; use --metric total`);
      const below = value < threshold;
      const event = {
        chain: chain.name, chainId: chain.id, metric, value: gwei(value), threshold: gwei(threshold),
        timestamp: new Date().toISOString(),
      };
      let fired = false;
      if (!below) alerted = false;
      if (below && !alerted && performance.now() - lastAlert >= cooldown) {
        await notify(event, signal);
        lastAlert = performance.now();
        alerted = fired = true;
      }
      sample = { ...event, below, fired, ...describeGas(gas) };
      showAlert(sample, opts, io);
      if (command === 'check' || (below && !opts.continuous)) return { code: below ? 0 : 1, sample };
      await delay(interval, undefined, { signal });
    } while (!signal.aborted);
  } catch (error) {
    if (!signal.aborted || error.name !== 'AbortError') throw error;
  } finally {
    clearTimeout(timer);
  }
  if (opts.json) io.log(JSON.stringify({ timedOut: true, chain: chain.name, metric, threshold: gwei(threshold) }));
  else io.error('Watch timed out.');
  return { code: 1, sample };
}

export async function run(argv, io = console, env = process.env) {
  const [command, ...args] = argv;
  try {
    if (command === undefined || command === '--help' || command === '-h') {
      io.log(HELP);
      return { code: 0 };
    }
    if (!Object.hasOwn(OPTIONS, command)) throw new Error('Unknown command; see gas-alert --help');
    const opts = optionsFor(command, args);
    if (opts.help) {
      io.log(HELP);
      return { code: 0 };
    }
    if (command === 'now') return await now(opts, io);
    const chain = inputs(opts);
    if (command === 'check' || command === 'watch') return await alert(command, opts, chain, io, env);
    const rpc = createRpc(chain);
    if (command === 'history') {
      const blocks = whole(opts.blocks, 'blocks', 1024, 1, 10000);
      const stats = { chain: chain.name, ...(await readHistory(rpc, blocks)) };
      if (opts.json) io.log(JSON.stringify(stats));
      else {
        io.log(`${chain.name} base fee over ${stats.blocks} blocks (gwei)`);
        io.log(['min', 'p10', 'p25', 'median', 'p75', 'p90', 'max'].map((key) => `${key} ${stats[key]}`).join(' | '));
        io.log(`Current is at p${stats.currentPercentile} (${stats.currentGwei} gwei).`);
      }
    } else {
      if (opts.gas !== undefined && opts.type !== undefined) throw new Error('Use either --gas or --type, not both');
      const type = opts.type ?? 'transfer';
      if (!Object.hasOwn(GAS_TYPES, type)) throw new Error('--type must be transfer, erc20, swap or nft-mint');
      const units = whole(opts.gas, 'gas', GAS_TYPES[type]);
      if (opts.tx !== undefined && (!chain.opStack || !/^0x(?:[\da-f]{2})+$/i.test(opts.tx))) {
        throw new Error('--tx requires a serialized unsigned transaction in hex on Base or Optimism');
      }
      const gas = await readGas(chain, rpc);
      const cost = { chain: chain.name, ...describeGas(gas),
        ...(await estimate(chain, rpc, gas, units, opts.tx, await prices()(chain.token))) };
      if (opts.json) io.log(JSON.stringify(cost));
      else {
        io.log(`${chain.name}: ${cost.nativeCost} ${cost.nativeToken ?? 'native token'} (${usd(cost.usdCost)}) at ${units} gas and ${cost.totalGwei} gwei`);
        io.log(`Scope: ${cost.scope}.${cost.l1DataFee === null ? '' : ` L1 data fee: ${cost.l1DataFee} ${cost.nativeToken}.`}`);
      }
    }
    return { code: 0 };
  } catch (error) {
    if (args.includes('--json')) io.error(JSON.stringify({ error: error.message }));
    else io.error(`gas-alert: ${error.message}`);
    return { code: 2 };
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = (await run(process.argv.slice(2))).code;
}
