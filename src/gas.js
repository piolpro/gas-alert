import { gwei, hex, quantity } from './rpc.js';

export async function readGas(chain, rpc) {
  let feeError;
  if (!chain.legacy) {
    try {
      return await rpc('eth_feeHistory', ['0x1', 'latest', [50]], ({ baseFeePerGas, reward } = {}) => {
        if (baseFeePerGas?.length !== 2 || reward?.length !== 1) throw new Error('invalid fee history');
        const base = quantity(baseFeePerGas[1]);
        const priority = quantity(reward[0]?.[0]);
        return { base, priority, total: base + priority, source: 'eth_feeHistory' };
      });
    } catch (error) {
      feeError = error;
    }
  }
  try {
    return { base: null, priority: null, total: await rpc('eth_gasPrice', [], quantity), source: 'eth_gasPrice' };
  } catch (error) {
    if (!feeError) throw error;
    throw new Error(`${feeError.message}; ${error.message}`);
  }
}

export function describeGas({ base, priority, total, source }) {
  return { baseGwei: gwei(base), priorityGwei: gwei(priority), totalGwei: gwei(total), source };
}

export async function readHistory(rpc, blocks) {
  const values = [];
  let newest = 'latest';
  let pending;
  let chunkSize = 256;
  while (values.length < blocks) {
    const count = Math.min(chunkSize, blocks - values.length);
    let page;
    try {
      page = await rpc('eth_feeHistory', [hex(count), newest, []], ({ baseFeePerGas, oldestBlock } = {}) => {
        if (!Array.isArray(baseFeePerGas) || baseFeePerGas.length < 2 || baseFeePerGas.length > count + 1) {
          throw new Error('no usable block history');
        }
        const oldest = quantity(oldestBlock);
        if (newest !== 'latest' && oldest + BigInt(baseFeePerGas.length - 2) !== quantity(newest)) {
          throw new Error('non-contiguous block history');
        }
        return { fees: baseFeePerGas.map(quantity), oldest };
      });
    } catch (error) {
      if (count === 1) throw error;
      chunkSize = Math.floor(count / 2);
      continue;
    }
    const next = page.fees.pop();
    pending ??= next;
    values.push(...page.fees);
    if (page.oldest === 0n) break;
    newest = hex(page.oldest - 1n);
  }
  values.sort((a, b) => a < b ? -1 : Number(a > b));
  const percentile = (p) => gwei(values[Math.max(0, Math.ceil(values.length * p / 100) - 1)]);
  return {
    blocks: values.length,
    min: percentile(0), p10: percentile(10), p25: percentile(25), median: percentile(50),
    p75: percentile(75), p90: percentile(90), max: percentile(100),
    currentGwei: gwei(pending),
    currentPercentile: Math.round(values.filter((value) => value <= pending).length * 100 / values.length),
  };
}
