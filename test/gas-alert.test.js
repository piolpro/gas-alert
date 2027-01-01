import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { run } from '../src/cli.js';
import { readGas, readHistory } from '../src/gas.js';
import { createRpc, hex } from '../src/rpc.js';

const exec = promisify(execFile);
const fee = (pending = '0x5', priority = '0x2') => ({
  oldestBlock: '0x20', baseFeePerGas: ['0x4', pending], reward: [[priority]],
});
const chain = { id: 8453, name: 'base' };
const mock = (method) => {
  if (method === 'eth_chainId') return '0x2105';
  if (method === 'eth_feeHistory') return fee();
  throw new Error(method);
};

async function local(t, dispatch) {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    res.setHeader('content-type', 'application/json');
    try {
      const result = await dispatch(input.method, input.params, req.url, input);
      res.end(JSON.stringify(input.jsonrpc ? { jsonrpc: '2.0', id: input.id, result } : { ok: true }));
    } catch {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: input.id, error: { code: -32601 } }));
      if (!input.jsonrpc) res.destroy();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function cli(args, env = {}) {
  const output = [];
  const errors = [];
  const result = await run(args, { log: (x) => output.push(x), error: (x) => errors.push(x) }, env);
  return { ...result, output, errors };
}

test('gas uses the pending base fee plus the latest p50 reward and verifies fallback chain IDs', async (t) => {
  const bad = await local(t, () => '0x1');
  const good = await local(t, (method, params) => {
    if (method === 'eth_feeHistory') assert.deepEqual(params, ['0x1', 'latest', [50]]);
    return mock(method);
  });
  const rpc = createRpc({ ...chain, urls: [bad, good] });
  assert.deepEqual(await readGas(chain, rpc), { base: 5n, priority: 2n, total: 7n, source: 'eth_feeHistory' });
  await assert.rejects(readGas(chain, createRpc({ ...chain, urls: [bad] })), /expected chain ID 8453, received 1/);
});

test('missing fee history falls back to legacy gas price, without invented components', async (t) => {
  const url = await local(t, (method) => {
    if (method === 'eth_gasPrice') return '0x9';
    if (method === 'eth_feeHistory') return null;
    return mock(method);
  });
  const res = await cli(['check', '--chain', 'base', '--rpc', url, '--below', '1', '--json']);
  assert.equal(res.code, 0);
  assert.deepEqual(JSON.parse(res.output[0]), res.sample);
  assert.equal(res.sample.totalGwei, 9e-9);
  assert.equal(res.sample.baseGwei, null);
  assert.equal(res.sample.priorityGwei, null);
  const base = await cli(['check', '--chain', 'base', '--rpc', url, '--below', '1', '--metric', 'base']);
  assert.equal(base.code, 2);
  assert.match(base.errors[0], /base fee unavailable/);
});

test('check posts once when below, skips equality and rejects malformed inputs', async (t) => {
  const events = [];
  const url = await local(t, (method, _, path, payload) => {
    if (path === '/alert') return events.push(payload);
    return mock(method);
  });
  const args = ['check', '--chain', 'base', '--rpc', url, '--json', '--message', '{chain}:{gwei}<{threshold}'];
  const env = { GAS_ALERT_WEBHOOK: url + '/alert' };
  const hit = await cli([...args, '--below', '.000000008'], env);
  assert.equal(hit.code, 0);
  assert.deepEqual(events, [{ chain: 'base', chainId: 8453, metric: 'total', value: 7e-9,
    threshold: 8e-9, timestamp: hit.sample.timestamp, message: 'base:7e-9<8e-9' }]);
  assert.equal((await cli([...args, '--below', '.000000007'], env)).code, 1);
  assert.equal(events.length, 1);
  assert.equal((await cli([...args, '--below', ''], env)).code, 2);
  assert.equal((await cli([...args, '--below', '1'], { GAS_ALERT_TELEGRAM_TOKEN: '123:secret' })).code, 2);
});

test('all notification formats can be combined and errors never echo credentials', async (t) => {
  const urls = [];
  const url = await local(t, mock);
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (target, options) => {
    if (target === url + '/') return fetch(target, options);
    urls.push([target, JSON.parse(options.body)]);
    return new Response('{"ok":true}', { status: target.endsWith('/slack-secret') ? 500 : 200 });
  });
  const res = await cli(['check', '--chain', 'base', '--rpc', url, '--below', '1'], {
    GAS_ALERT_DISCORD: url + '/discord', GAS_ALERT_SLACK: url + '/slack-secret',
    GAS_ALERT_TELEGRAM_TOKEN: '123:secret', GAS_ALERT_TELEGRAM_CHAT: '@dest',
  });
  assert.equal(res.code, 2);
  assert.deepEqual(res.errors, ['gas-alert: slack delivery failed']);
  const message = 'base gas: 7e-9 gwei (below 1 gwei)';
  assert.deepEqual(urls, [
    [url + '/discord', { content: message, allowed_mentions: { parse: [] } }],
    [url + '/slack-secret', { text: message }],
    ['https://api.telegram.org/bot123:secret/sendMessage', { chat_id: '@dest', text: message }],
  ]);
});

test('finite watch succeeds on a later reading and times out while waiting', async (t) => {
  let reads = 0;
  const url = await local(t, (method) => method === 'eth_feeHistory' && reads++ === 0 ? fee('0xff') : mock(method));
  const args = ['watch', '--chain', 'base', '--rpc', url, '--json', '--interval', '1'];
  const result = await cli([...args, '--below', '.000000008', '--timeout', '3']);
  assert.equal(result.code, 0);
  assert.deepEqual(result.output.map((x) => JSON.parse(x).below), [false, true]);
  const timeout = await cli([...args, '--below', '0', '--timeout', '1']);
  assert.equal(timeout.code, 1);
  assert.equal(JSON.parse(timeout.output.at(-1)).timedOut, true);
});

test('continuous watch alerts again only after recovery and honors cooldown', async (t) => {
  let reads = 0;
  const url = await local(t, (method) => {
    if (method === 'eth_feeHistory') return fee(['0x5', '0x5', '0x99', '0x5', '0x5'][reads++] ?? '0x5');
    return mock(method);
  });
  const result = await cli(['watch', '--chain', 'base', '--rpc', url, '--below', '.000000008',
    '--json', '--continuous', '--interval', '1', '--cooldown', '4', '--timeout', '5']);
  assert.equal(result.code, 1);
  assert.deepEqual(result.output.slice(0, -1).map((x) => JSON.parse(x).fired), [true, false, false, false, true]);
});

test('history chunks rejected requests, excludes pending values and rejects empty data', async (t) => {
  const url = await local(t, (method, params) => {
    if (method !== 'eth_feeHistory') return mock(method);
    const count = Number(params[0]);
    if (count > 2) throw new Error('block cap');
    const last = params[1] === 'latest' ? 10 : Number(params[1]);
    return { oldestBlock: hex(last - count + 1),
      baseFeePerGas: [...Array.from({ length: count }, (_, i) => hex(last - count + 1 + i)), '0x9'] };
  });
  const rpc = createRpc({ ...chain, urls: [url] });
  assert.deepEqual(await readHistory(rpc, 4), {
    blocks: 4, min: 7e-9, p10: 7e-9, p25: 7e-9, median: 8e-9,
    p75: 9e-9, p90: 1e-8, max: 1e-8, currentGwei: 9e-9, currentPercentile: 75,
  });
  const bad = await local(t, (method) => method === 'eth_feeHistory' ? {} : mock(method));
  const empty = await cli(['history', '--chain', 'base', '--rpc', bad, '--blocks', '1', '--json']);
  assert.equal(empty.code, 2);
  assert.match(empty.errors[0], /no usable block history/);
});

test('now and estimate report pricing, OP data fees, and unsupported currencies safely', async (t) => {
  const url = await local(t, (method, params) => {
    if (method === 'eth_call') {
      assert.equal(params[0].to.toLowerCase(), '0x420000000000000000000000000000000000000f');
      assert.equal(params[0].data.slice(0, 10), '0x49948e0e');
      assert.equal(Number('0x' + params[0].data.slice(74, 138)), 2);
      assert.equal(params[0].data.slice(138, 142), 'c102');
      return '0x64';
    }
    return mock(method);
  });
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (target, options) => {
    if (target === url + '/') return fetch(target, options);
    const request = JSON.parse(options.body);
    const word = (value) => value.toString(16).padStart(64, '0');
    const result = request.method === 'eth_chainId' ? '0x1'
      : request.params[0].data === '0x313ce567' ? hex(8)
      : '0x' + [1, 2000 * 1e8, 1, Math.floor(Date.now() / 1000), 1].map(word).join('');
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
  });
  const args = ['--chain', 'base', '--rpc', url, '--json'];
  const table = await cli(['now', ...args]);
  assert.equal(table.code, 0);
  assert.equal(JSON.parse(table.output[0])[0].transferUsd, (21000 * 7 / 1e18) * 2000);
  const cost = await cli(['estimate', ...args, '--type', 'swap', '--tx', '0xc102']);
  assert.equal(cost.code, 0);
  assert.equal(JSON.parse(cost.output[0]).l1DataFee, 1e-16);
  assert.equal(JSON.parse(cost.output[0]).nativeCost, (150000 * 7 + 100) / 1e18);
  const unknown = await cli(['estimate', '--chain', 'custom', '--chain-id', '8453', '--rpc', url, '--json']);
  assert.equal(JSON.parse(unknown.output[0]).usdCost, null);
  assert.equal((await cli(['now', '--chains', 'base,'])).code, 2);
  assert.equal((await cli(['estimate', ...args, '--type', 'unknown'])).code, 2);
});

test('Action writes outputs and only fails above when configured to do so', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gas-alert-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const url = await local(t, mock);
  const launch = (file, below, fail) => exec(process.execPath, ['src/action.js'], {
    env: { ...process.env, GITHUB_OUTPUT: join(dir, file), GAS_ACTION_COMMAND: 'check',
      GAS_ACTION_RPC: url, GAS_ACTION_CHAIN: 'base', GAS_ACTION_BELOW: below, GAS_ACTION_FAIL_WHEN_ABOVE: fail },
  });
  await launch('hit', '1', 'true');
  await launch('miss', '0', 'false');
  await assert.rejects(launch('fail', '0', 'true'), (e) => e.code === 1);
  await assert.rejects(launch('error', '', 'false'), (e) => e.code === 2);
  assert.equal(await readFile(join(dir, 'hit'), 'utf8'), 'gwei=7e-9\nbelow=true\n');
  assert.equal(await readFile(join(dir, 'miss'), 'utf8'), 'gwei=7e-9\nbelow=false\n');
});

test('watch timeout cancels a pending webhook delivery', async (t) => {
  const events = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.jsonrpc) return Response.json({jsonrpc: '2.0', id: body.id, result: mock(body.method)});
    events.push('started');
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => {
      events.push('cancelled');
      reject(options.signal.reason);
    }, { once: true }));
  });
  const result = await cli(['watch', '--chain', 'base', '--rpc', 'http://fixture.invalid', '--below', '1',
    '--webhook', 'http://fixture.invalid/alert', '--timeout', '1', '--json']);
  assert.deepEqual(events, ['started', 'cancelled']);
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.output.at(-1)).timedOut, true);
});
