import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

test('the README shows what the command prints', () => {
  const root = join(import.meta.dirname, '..');
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const [, command = '', shown] = /```console\n\$ npx who-breaks (.*)\n([\s\S]*?)```/.exec(readme) ?? [];
  const args = command.replaceAll("'", '').split(' ');
  const { stdout } = spawnSync(process.execPath, ['src/cli.ts', ...args], { cwd: root, encoding: 'utf8' });
  assert.equal(stdout, shown);
});
