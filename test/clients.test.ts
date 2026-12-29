import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { suite, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { recordUsage } from '../src/index.ts';
import { readUsage } from '../src/usage.ts';
import { documentFile, json, temporaryFile } from './support.ts';

const folder = join(temporaryFile('app'), 'node_modules', 'client');
mkdirSync(folder, { recursive: true });
writeFileSync(
  join(folder, 'index.mjs'),
  `export const parsed = async (fetch, url) => {
     const response = await fetch(url);
     if (!response.body) return undefined;
     const text = await response.text();
     return text ? JSON.parse(text) : undefined;
   };
   export const revived = async (fetch, url) => JSON.parse(await (await fetch(url)).text(), (key, value) => value);
   export const replaced = async (fetch, url) => {
     const response = await fetch(url);
     response.json = async () => JSON.parse(await response.text());
     return response.json();
   };
   export const text = async (fetch, url) => (await fetch(url)).text();
   export const stream = async (fetch, url) => (await fetch(url)).body;`,
);
const client = await import(join(folder, 'index.mjs'));

const order = { type: 'object', properties: { id: { type: 'string' }, total: { type: 'number' } } };
const get = { get: { responses: { 200: json(order) } } };
const spec = documentFile({ openapi: '3.1.0', paths: { '/orders/{id}': get, '/drafts/{id}': get } });

async function readsOf(
  use: (fetch: typeof globalThis.fetch) => Promise<unknown>,
  body: BodyInit = '{"id":"42","total":7}',
) {
  const out = temporaryFile('usage.json');
  await use(recordUsage(async () => new Response(body), { consumer: 'shop', spec, out }));
  await setImmediate();
  const operations = Object.values(readUsage(out).operations);
  return operations.map(({ responses }) => Object.keys(responses[200] ?? {}).filter((path) => path !== 'status'));
}
const url = 'http://localhost/orders/42';

suite('a package that takes the body as text', () => {
  test('and parses it is followed like json()', async () => {
    for (const way of ['parsed', 'replaced']) {
      assert.deepEqual(await readsOf(async (fetch) => (await client[way](fetch, url)).total), [['body.total']], way);
    }
  });
  test('and gives it away has everything in it read', async () => {
    assert.deepEqual(await readsOf((fetch) => client.text(fetch, url)), [['body.**']]);
    assert.deepEqual(await readsOf(async (fetch) => JSON.parse(await client.text(fetch, url)).total), [['body.**']]);
  });
  test('and looks at every value while parsing has everything in it read', async () => {
    assert.deepEqual(await readsOf(async (fetch) => (await client.revived(fetch, url)).total), [['body.**']]);
  });
  test('and gets the same text twice at once is not told apart', async () => {
    const both = (fetch: typeof globalThis.fetch) =>
      Promise.all([client.parsed(fetch, url), client.parsed(fetch, 'http://localhost/drafts/1')]);
    assert.deepEqual(await readsOf(both), [['body.**'], ['body.**']]);
  });
});

test("the consumer's own code is not trusted with the text", async () => {
  const own = async (fetch: typeof globalThis.fetch) => JSON.parse(await (await fetch(url)).text()).total;
  assert.deepEqual(await readsOf(own), [['body.**']]);
});

test('a replaced stack trace costs precision, and nothing else', async () => {
  const { prepareStackTrace } = Error;
  Error.prepareStackTrace = (_, calls) => calls;
  try {
    assert.deepEqual(await readsOf(async (fetch) => (await client.parsed(fetch, url)).total), [['body.**']]);
  } finally {
    Error.prepareStackTrace = prepareStackTrace;
  }
});

suite('the body as a stream', () => {
  test('is not read by checking that it is there', async () => {
    assert.deepEqual(await readsOf((fetch) => client.stream(fetch, url)), [[]]);
  });
  test('is read by taking data out of it, now or later', async () => {
    const drain = async (fetch: typeof globalThis.fetch) => {
      const chunks: unknown[] = [];
      for await (const chunk of await client.stream(fetch, url)) chunks.push(chunk);
      return chunks;
    };
    assert.deepEqual(await readsOf(drain), [['body.**']]);
    const wrap = async (fetch: typeof globalThis.fetch) => new Response(await client.stream(fetch, url)).text();
    assert.deepEqual(await readsOf(wrap), [['body.**']]);
  });
});

test('JSON.parse does what it always did for other texts', () => {
  assert.deepEqual(JSON.parse('{"a":[1]}'), { a: [1] });
  assert.equal(
    JSON.parse('"x"', () => 'y'),
    'y',
  );
  assert.throws(() => JSON.parse('{'), SyntaxError);
});
