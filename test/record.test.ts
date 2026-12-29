import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { suite, test } from 'node:test';
import { recordUsage } from '../src/index.ts';
import { readUsage } from '../src/usage.ts';
import { documentFile, json, recorded, temporaryFile } from './support.ts';

const ok = { responses: { 200: json({ type: 'object', properties: { id: { type: 'string' } } }) } };
const spec = documentFile({
  openapi: '3.1.0',
  servers: [{ url: '/v2' }],
  paths: {
    '/orders/{id}': { get: { responses: { ...ok.responses, '4XX': json({}), default: json({}) } } },
    '/orders/latest': { get: ok },
    '/files/{name}.csv': { get: ok },
  },
});
const settings = (out = temporaryFile('usage.json')) => ({ consumer: 'web-shop', spec, out });

test('reads the document once, however often fetch is wrapped', () => {
  const file = documentFile({ openapi: '3.1.0', paths: { '/x': { get: ok } } });
  recordUsage(async () => Response.json({}), { ...settings(), spec: file });
  writeFileSync(file, 'no longer a document');
  assert.doesNotThrow(() => recordUsage(async () => Response.json({}), { ...settings(), spec: file }));
});

test('finds the operation behind a URL', async () => {
  const options = settings();
  const fetch = recordUsage(async () => Response.json({}), options);
  await fetch('http://localhost:3000/v2/orders/42?x=1');
  await fetch(new URL('http://localhost:3000/orders/latest'));
  await fetch(new Request('http://localhost:3000/v2/files/a%2Fb.csv'));
  const names = ['GET /files/{name}.csv', 'GET /orders/latest', 'GET /orders/{id}'];
  assert.deepEqual(Object.keys(readUsage(options.out).operations), names);
});

test('refuses a call that the document does not describe', async () => {
  const fetch = recordUsage(async () => Response.json({}), settings());
  await assert.rejects(
    async () => fetch('http://localhost/v3/orders/42'),
    /GET .*\/v3\/orders\/42 is not an operation/,
  );
  await assert.rejects(async () => fetch('http://localhost/v2/orders/42', { method: 'delete' }), /DELETE .* is not an/);
});

test('with a base URL, leaves calls to other services alone', async () => {
  const options = { ...settings(), baseUrl: 'http://gateway/shop' };
  const fetch = recordUsage(async () => Response.json({ id: 1 }), options);
  await (await fetch('http://payments/charges')).json();
  await (await fetch('http://gateway/shopping/orders/1')).json();
  assert.throws(() => readUsage(options.out), /Cannot read/);
  await fetch('http://gateway/shop/orders/1');
  assert.deepEqual(Object.keys(readUsage(options.out).operations), ['GET /orders/{id}']);
  await assert.rejects(async () => fetch('http://gateway/shop/carts/1'), /is not an operation/);
});

test('calls the wrapped fetch at once and with the same arguments', async () => {
  const calls: unknown[][] = [];
  const spy = async (...args: unknown[]) => {
    calls.push(args);
    return Response.json({});
  };
  const init = { headers: { a: 'b' } };
  const pending = recordUsage(spy as typeof fetch, settings())('http://x/orders/1', init);
  assert.deepEqual(calls, [['http://x/orders/1', init]]);
  assert.equal(calls[0]?.[1], init);
  await pending;
});

test('leaves the body of a Request to the wrapped fetch', async () => {
  const echo = async (input: unknown) => new Response(await (input as Request).text());
  const document = { openapi: '3.0.0', paths: { '/orders': { post: { responses: {} } } } };
  const options = { ...settings(), spec: documentFile(document) };
  const request = new Request('http://x/orders', { method: 'POST', body: '{"id":1}' });
  const response = await recordUsage(echo as typeof fetch, options)(request);
  assert.equal(await response.text(), '{"id":1}');
  assert.deepEqual(Object.keys(recorded(options.out).sends), ['body', 'body.id']);
});

test('records a call that fails, and passes the failure on', async () => {
  const offline = new TypeError('offline');
  const throws = () => {
    throw offline;
  };
  for (const failing of [async () => Promise.reject(offline), throws]) {
    const options = settings();
    await assert.rejects(async () => recordUsage(failing, options)('http://x/orders/1'), offline);
    assert.deepEqual(recorded(options.out).responses, {});
  }
});

test('keeps statuses apart', async () => {
  const options = settings();
  const statuses = [200, 404];
  const fetch = recordUsage(async () => Response.json({ id: 1 }, { status: statuses.shift() }), options);
  assert.equal((await (await fetch('http://x/orders/1')).json()).id, 1);
  assert.equal((await (await fetch('http://x/orders/2')).json()).message, undefined);
  const reads = Object.entries(recorded(options.out).responses).map(([status, facts]) => [status, Object.keys(facts)]);
  assert.deepEqual(reads, [
    ['200', ['body.id', 'status']],
    ['404', ['body.message', 'status']],
  ]);
});

suite('a mock that is not a Response', () => {
  test('is fine without a status when only one success is documented', async () => {
    const options = settings();
    const fetch = recordUsage((async () => ({ ok: true, json: () => ({ id: 7 }) })) as never, options);
    assert.equal((await (await fetch('http://x/orders/1')).json()).id, 7);
    assert.deepEqual(Object.keys(recorded(options.out).responses), ['200']);
  });
  test('is refused without a status when it reports a failure', async () => {
    const fetch = recordUsage((async () => ({ ok: false })) as never, settings());
    await assert.rejects(
      async () => fetch('http://x/orders/1'),
      /mocked response to GET \/orders\/\{id\} has no status/,
    );
  });
});

suite('the test in which something was seen', () => {
  test('is the one that is running', async (context) => {
    const options = settings();
    await recordUsage(async () => Response.json({}), options)('http://x/orders/1');
    const { getTestContext } = process.getBuiltinModule('node:test') as { getTestContext?: () => unknown };
    assert.equal(recorded(options.out).test, getTestContext ? context.fullName : 'test/record.test.ts');
  });
  test('is the first by name when there are several, so that the file does not depend on their order', async () => {
    const options = settings();
    for (const name of ['b', 'a', 'c']) {
      const fetch = recordUsage(async () => Response.json({ id: 1 }), { ...options, test: () => name });
      assert.equal((await (await fetch('http://x/orders/1')).json()).id, 1);
    }
    assert.deepEqual(recorded(options.out).responses, { 200: { 'body.id': 'a', status: 'a' } });
  });
});
