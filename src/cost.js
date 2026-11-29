import { CHAINS } from './chains.js';
import { createRpc, hex, quantity } from './rpc.js';

const FEEDS = {
  ETH: ['ethereum', '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419'],
  BNB: ['ethereum', '0x14e613AC84a31f709eadbdF89C6CC390fDc9540A'],
  POL: ['bsc', '0x081195B56674bb87b2B92F6D58F7c5f449aCE19d'],
  AVAX: ['ethereum', '0xFF3EEb22B5E3dE6e705b44749C2559d704923FD7'],
};

export function prices() {
  const cache = new Map();
  return (token) => {
    const feed = Object.hasOwn(FEEDS, token) ? FEEDS[token] : null;
    if (!feed) return Promise.resolve(null);
    if (!cache.has(token)) {
      const [name, to] = feed;
      const rpc = createRpc({ name, ...CHAINS[name] });
      const call = (data, decode) => rpc('eth_call', [{ to, data }, 'latest'], decode);
      cache.set(token, Promise.all([
        call('0x313ce567', (value) => {
          const decimals = Number(quantity(value));
          if (decimals > 36) throw new Error('invalid feed decimals');
          return decimals;
        }),
        call('0xfeaf968c', (value) => {
          if (typeof value !== 'string' || !/^0x[\da-f]{320}$/i.test(value)) throw new Error('invalid feed round');
          const price = BigInt(`0x${value.slice(66, 130)}`);
          const updated = Number(`0x${value.slice(194, 258)}`);
          const age = Date.now() / 1000 - updated;
          if (price <= 0n || price >= 2n ** 255n || age > 86400 || age < -300) throw new Error('invalid or stale feed price');
          return price;
        }),
      ]).then(([decimals, answer]) => Number(answer) / 10 ** decimals, () => null));
    }
    return cache.get(token);
  };
}

export const GAS_TYPES = { transfer: 21000, erc20: 65000, swap: 150000, 'nft-mint': 120000 };

export async function estimate(chain, rpc, gas, units, transaction, price) {
  const execution = gas.total * BigInt(units);
  let l1 = null;
  if (transaction) {
    const bytes = transaction.slice(2);
    const word = (number) => hex(number).slice(2).padStart(64, '0');
    const data = `0x49948e0e${word(32)}${word(bytes.length / 2)}${bytes.padEnd(Math.ceil(bytes.length / 64) * 64, '0')}`;
    l1 = await rpc('eth_call', [{ to: '0x420000000000000000000000000000000000000F', data }, 'latest'], quantity);
  }
  const nativeCost = Number(execution + (l1 ?? 0n)) / 1e18;
  return {
    gasUnits: units, nativeToken: chain.token, nativeCost, usdCost: price === null ? null : nativeCost * price,
    l1DataFee: l1 === null ? null : Number(l1) / 1e18,
    scope: transaction ? 'execution + L1 data fee (excludes any operator fee)' : 'execution only',
  };
}
