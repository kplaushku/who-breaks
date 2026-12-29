import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

test('prints its version', () => {
  const output = execFileSync(process.execPath, [`${import.meta.dirname}/../src/cli.ts`], { encoding: 'utf8' });
  assert.match(output, /^who-breaks \d+\.\d+\.\d+\n$/);
});
