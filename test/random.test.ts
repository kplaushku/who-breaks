import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomCases } from './random.ts';

const DOCUMENTS = Number(process.env.DOCUMENTS ?? 300);

test(`no missed break with ${DOCUMENTS} random documents, a change to each and random consumers`, async (context) => {
  const breaks = { response: 0, request: 0 };
  for (let seed = 0; seed < DOCUMENTS; seed++) {
    for (const result of await randomCases(seed)) {
      if (!result.isHit) continue;
      breaks[result.kind]++;
      assert.ok(result.isPredicted, `missed a break\n${result.describe()}`);
    }
  }
  context.diagnostic(`${breaks.response} consumers computed something else, ${breaks.request} had a request refused`);
  assert.ok(breaks.response > DOCUMENTS / 6 && breaks.request > DOCUMENTS / 8, JSON.stringify(breaks));
});
