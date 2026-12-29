import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomCases } from './random.ts';

const DOCUMENTS = 300;

test(`no missed break with ${DOCUMENTS} random documents, a change to each and random consumers`, async () => {
  const breaks = { response: 0, request: 0 };
  for (let seed = 0; seed < DOCUMENTS; seed++) {
    for (const result of await randomCases(seed)) {
      if (!result.isHit) continue;
      breaks[result.kind]++;
      assert.ok(result.isPredicted, `missed a break\n${result.describe()}`);
    }
  }
  assert.ok(breaks.response > 50 && breaks.request > 40, JSON.stringify(breaks));
});
