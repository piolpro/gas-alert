export const CHAINS = {
  ethereum: { id: 1, token: 'ETH', urls: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org'] },
  base: { id: 8453, token: 'ETH', opStack: true, urls: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'] },
  arbitrum: { id: 42161, token: 'ETH', urls: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum-one-rpc.publicnode.com'] },
  optimism: { id: 10, token: 'ETH', opStack: true, urls: ['https://mainnet.optimism.io', 'https://optimism-rpc.publicnode.com'] },
  polygon: { id: 137, token: 'POL', urls: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org'] },
  bsc: { id: 56, token: 'BNB', legacy: true, urls: ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org'] },
  avalanche: { id: 43114, token: 'AVAX', urls: ['https://api.avax.network/ext/bc/C/rpc', 'https://avalanche-c-chain-rpc.publicnode.com'] },
  linea: { id: 59144, token: 'ETH', urls: ['https://rpc.linea.build', 'https://linea.drpc.org'] },
  scroll: { id: 534352, token: 'ETH', urls: ['https://rpc.scroll.io', 'https://scroll.drpc.org'] },
  zksync: { id: 324, token: 'ETH', urls: ['https://mainnet.era.zksync.io', 'https://zksync.drpc.org'] },
};

export function resolveChain(name, rpc, id) {
  if (name === '') throw new Error('--chain requires a non-empty name');
  if (rpc === '') throw new Error('--rpc requires a non-empty URL');
  const known = name
    ? (Object.hasOwn(CHAINS, name) ? [name, CHAINS[name]] : undefined)
    : id === undefined ? ['ethereum', CHAINS.ethereum] : Object.entries(CHAINS).find(([, chain]) => chain.id === id);
  if (known) {
    const [key, chain] = known;
    if (id !== undefined && id !== chain.id) throw new Error(`--chain-id does not match ${key}`);
    return { name: key, ...chain, urls: rpc ? [rpc] : chain.urls };
  }
  if (!rpc || id === undefined) throw new Error('Unknown chain: provide both --rpc and --chain-id for a custom chain');
  if (name && !/^[a-z0-9][a-z0-9_-]*$/i.test(name)) throw new Error('Invalid custom chain name');
  return { name: name ?? `chain-${id}`, id, token: null, urls: [rpc] };
}
