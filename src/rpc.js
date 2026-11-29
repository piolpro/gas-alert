export function quantity(value) {
  if (typeof value !== 'string' || !/^0x[\da-f]+$/i.test(value)) throw new Error('invalid RPC quantity');
  return BigInt(value);
}

export const hex = (value) => `0x${value.toString(16)}`;
export const gwei = (wei) => wei === null ? null : Number(wei) / 1e9;

export function httpUrl(value, option) {
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol)) return url.href;
  } catch {}
  throw new Error(`${option} must be an HTTP(S) URL`);
}

export async function request(url, options, signal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(abort, 8000);
  try {
    return await options.read(await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(options.payload),
      redirect: 'error',
      signal: controller.signal,
    }));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export function createRpc(chain, signal) {
  const verified = new Set();
  const urls = chain.urls.map((url) => httpUrl(url, '--rpc'));

  async function call(url, method, params) {
    return request(url, { payload: { jsonrpc: '2.0', id: 1, method, params }, async read(response) {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      let body;
      try { body = await response.json(); } catch { throw new Error('invalid JSON response'); }
      if (body?.error) {
        const code = Number.isInteger(body.error.code) ? ` ${body.error.code}` : '';
        throw new Error(`JSON-RPC error${code}`);
      }
      if (body?.jsonrpc !== '2.0' || body.id !== 1 || !Object.hasOwn(body, 'result')) {
        throw new Error('invalid JSON-RPC response');
      }
      return body.result;
    } }, signal);
  }

  return async (method, params = [], decode = (value) => value) => {
    const errors = [];
    for (const url of urls) {
      signal?.throwIfAborted();
      try {
        if (!verified.has(url)) {
          const id = quantity(await call(url, 'eth_chainId', []));
          if (id !== BigInt(chain.id)) throw new Error(`expected chain ID ${chain.id}, received ${id}`);
          verified.add(url);
        }
        return decode(await call(url, method, params));
      } catch (error) {
        signal?.throwIfAborted();
        errors.push(error.name === 'AbortError' ? 'request timed out' : error.message);
      }
    }
    throw new Error(`${chain.name} ${method}: ${errors.join('; ')}`);
  };
}
