import { httpUrl, request } from './rpc.js';

export function notifier(options, env) {
  const get = (name) => options[name] ?? env[`GAS_ALERT_${name.toUpperCase().replaceAll('-', '_')}`];
  const targets = [];
  for (const name of ['webhook', 'discord', 'slack']) {
    const value = get(name);
    if (value !== undefined && value !== '') targets.push([name, httpUrl(value, `--${name}`)]);
  }
  const token = get('telegram-token');
  const chat = get('telegram-chat');
  if (Boolean(token) !== Boolean(chat)) throw new Error('Telegram requires both token and chat ID');
  if (token) {
    if (!/^\d+:[\w-]+$/.test(token)) throw new Error('Invalid Telegram token format');
    targets.push(['telegram', `https://api.telegram.org/bot${token}/sendMessage`]);
  }
  const template = get('message') ?? '{chain} gas: {gwei} gwei (below {threshold} gwei)';

  return async (event, signal) => {
    const message = template.replace(/\{(chain|gwei|threshold)\}/g, (_, key) => (
      String(key === 'gwei' ? event.value : event[key])
    ));
    const results = await Promise.allSettled(targets.map(async ([name, url]) => {
      const payload = {
        webhook: { ...event, message },
        discord: { content: message, allowed_mentions: { parse: [] } },
        slack: { text: message },
        telegram: { chat_id: chat, text: message },
      }[name];
      try {
        await request(url, { payload, async read(response) {
          if (!response.ok) return false;
          if (name === 'telegram') return (await response.json()).ok === true;
          await response.body?.cancel();
          return true;
        } }, signal).then((ok) => {
          if (!ok) throw new Error('request rejected');
        });
      } catch {
        throw new Error(`${name} delivery failed`);
      }
    }));
    signal?.throwIfAborted();
    const failed = results.filter((result) => result.status === 'rejected').map((result) => result.reason.message);
    if (failed.length) throw new Error(failed.join('; '));
  };
}
