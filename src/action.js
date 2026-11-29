import { appendFile } from 'node:fs/promises';
import { run } from './cli.js';

const { GAS_ACTION_COMMAND: command = 'check', GAS_ACTION_FAIL_WHEN_ABOVE: fail = 'false',
  GITHUB_OUTPUT: output } = process.env;

if (!['check', 'watch'].includes(command) || !['true', 'false'].includes(fail) || !output) {
  console.error('Invalid action command, fail-when-above value or missing GITHUB_OUTPUT');
  process.exitCode = 2;
} else {
  const args = [command];
  const fields = ['chain', 'chain-id', 'below', 'metric', 'rpc', 'webhook', 'discord', 'slack',
    'telegram-token', 'telegram-chat', 'message'];
  if (command === 'watch') fields.push('interval', 'timeout');
  for (const field of fields) {
    const value = process.env[`GAS_ACTION_${field.toUpperCase().replaceAll('-', '_')}`];
    if (value) args.push(`--${field}=${value}`);
  }
  const { code, sample } = await run(args);
  if (code !== 2) await appendFile(output, `gwei=${sample?.value ?? ''}\nbelow=${code === 0}\n`);
  process.exitCode = code === 1 && fail === 'false' ? 0 : code;
}
