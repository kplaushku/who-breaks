import assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import { check, isFailure } from '../src/check.ts';
import { Spec } from '../src/spec.ts';
import type { OperationUsage, Usage } from '../src/usage.ts';
import { documentFile, json } from './support.ts';

const text = { type: 'string' };
const object = (properties: object, required: string[] = [], more: object = {}) => ({
  type: 'object',
  properties,
  required,
  ...more,
});
const query = (name: string, schema: object, required = false) => ({ in: 'query', name, schema, required });

const person = object({ name: text, phone: text });
const before = {
  openapi: '3.1.0',
  paths: {
    '/orders/{id}': {
      put: {
        parameters: [query('notify', { enum: ['mail', 'sms'] }), query('page', { type: 'integer', default: 1 })],
        requestBody: json(
          object({ note: text, buyer: person, lines: { type: 'array', items: object({ sku: text }) } }),
        ),
        responses: {
          200: json(
            object({ total: { type: 'number' }, buyer: person, rates: object({}, [], { additionalProperties: text }) }),
          ),
          404: {},
        },
      },
    },
  },
};

// biome-ignore lint/suspicious/noExplicitAny: edits reach anywhere into the document
const edited = (edit: (operation: any, document: any) => void) => {
  const document = JSON.parse(JSON.stringify(before));
  edit(document.paths['/orders/{id}'].put, document);
  return document;
};
// biome-ignore lint/suspicious/noExplicitAny: see above
const response = (operation: any) => operation.responses[200].content['application/json'].schema.properties;
// biome-ignore lint/suspicious/noExplicitAny: see above
const request = (operation: any) => operation.requestBody.content['application/json'].schema;

const usage = (calls: Partial<OperationUsage>, consumer = 'shop', name = 'PUT /orders/{id}'): Usage => ({
  consumer,
  operations: { [name]: { test: 'calls', sends: {}, omits: {}, values: {}, responses: {}, ...calls } },
});
const sending = (...paths: string[]) => ({ sends: Object.fromEntries(paths.map((path) => [path, `sends ${path}`])) });
const reading = (...paths: string[]) => ({
  responses: { 200: Object.fromEntries(paths.map((path) => [path, `reads ${path}`])) },
});

const run = (after: object, usages: Usage[], publicPaths: string[] = []) =>
  check(new Spec(documentFile(before)), new Spec(documentFile(after)), usages, publicPaths);

const noticed = (after: object, calls: Partial<OperationUsage>): string[] => {
  const { breaking, additions } = run(after, [usage(calls)]);
  return [...breaking, ...additions].flatMap(({ path, hits }) =>
    hits.map(({ how, test }) => `${path}: ${how} (${test})`),
  );
};

suite('a field that disappears from a response', () => {
  const after = edited((operation) => delete response(operation).buyer.properties.phone);
  const cases: [string, string[]][] = [
    ['body.buyer.phone', ['body.buyer.phone: reads it (reads body.buyer.phone)']],
    ['body.buyer.phone.length', ['body.buyer.phone: reads it (reads body.buyer.phone.length)']],
    ['body.buyer.*', ['body.buyer.phone: reads it (reads body.buyer.*)']],
    ['body.**', ['body.buyer.phone: reads it (reads body.**)']],
    ['body.buyer.name', []],
    ['body.buyer', []],
    ['body.*', []],
    ['body.total', []],
  ];
  for (const [path, expected] of cases) {
    test(`${expected.length ? 'is noticed' : 'is not noticed'} by whoever reads ${path}`, () => {
      assert.deepEqual(noticed(after, reading(path)), expected);
    });
  }
  test('is not noticed by whoever only got another status, or sends a field of that name', () => {
    assert.deepEqual(noticed(after, { responses: { 404: { 'body.buyer.phone': 'a' } } }), []);
    assert.deepEqual(noticed(after, sending('body', 'body.buyer', 'body.buyer.phone')), []);
  });
});

test('a status is looked up in the document the way a client would, from the exact one to 2XX to default', () => {
  const documented = (status: string, phone: boolean) =>
    edited((operation) => {
      const { 200: ok } = operation.responses;
      if (!phone) delete response(operation).buyer.properties.phone;
      operation.responses = { [status]: ok };
    });
  const readsPhone = usage(reading('body.buyer.phone'));
  const files = (status: string) => [documented(status, true), documented(status, false)].map(documentFile);
  for (const status of ['200', '2XX', 'default']) {
    const [old = '', now = ''] = files(status);
    const { breaking } = check(new Spec(old), new Spec(now), [readsPhone], []);
    assert.deepEqual(
      breaking.map(({ side, path, hits }) => [side, path, hits.length]),
      [[status, 'body.buyer.phone', 1]],
    );
  }
});

test('a change to map entries is noticed by whoever reads any key, and one to a single key too', () => {
  const entries = edited((operation) => {
    response(operation).rates.additionalProperties = { type: 'number' };
  });
  const oneKey = edited((operation) => {
    response(operation).rates.properties.EUR = { type: 'number' };
  });
  assert.equal(noticed(entries, reading('body.rates{}')).length, 1);
  assert.equal(noticed(oneKey, reading('body.rates{}')).length, 1);
  assert.equal(noticed(oneKey, reading('body.rates')).length, 0);
});

suite('an input that becomes required', () => {
  const note = edited((operation) => request(operation).required.push('note'));
  const sku = edited((operation) => request(operation).properties.lines.items.required.push('sku'));
  test('is noticed by whoever never sends it, or leaves it out at times', () => {
    assert.deepEqual(noticed(note, sending('body')), ['body.note: leaves it out (sends body)']);
    const sometimes = { ...sending('body', 'body.note'), omits: { 'body.note': 'omits it' } };
    assert.deepEqual(noticed(note, sometimes), ['body.note: leaves it out (omits it)']);
    assert.deepEqual(noticed(note, sending('body', 'body.**')), ['body.note: leaves it out (sends body)']);
  });
  test('is not noticed by whoever always sends it, or never sends what it belongs to', () => {
    assert.deepEqual(noticed(note, sending('body', 'body.note')), []);
    assert.deepEqual(noticed(note, {}), []);
    assert.deepEqual(noticed(sku, sending('body', 'body.lines')), []);
    assert.deepEqual(noticed(sku, sending('body', 'body.lines', 'body.lines[]')), [
      'body.lines[].sku: leaves it out (sends body.lines[])',
    ]);
  });
  test('is listed for whoever already sends it although it was not documented', () => {
    const gift = edited((operation) => {
      request(operation).properties.gift = text;
      request(operation).required.push('gift');
    });
    assert.deepEqual(noticed(gift, sending('body', 'body.gift')), ['body.gift: sends it (sends body.gift)']);
  });
  test('is noticed by every caller when it is a query parameter', () => {
    const shop = edited((operation) => operation.parameters.push(query('shop', text, true)));
    assert.deepEqual(noticed(shop, {}), ['query.shop: leaves it out (calls)']);
    assert.deepEqual(run(shop, [usage(sending('query.shop'))]).breaking[0]?.hits, []);
  });
});

test('another default is noticed by whoever relies on it', () => {
  const after = edited((operation) => {
    operation.parameters[1].schema.default = 2;
  });
  assert.deepEqual(noticed(after, {}), ['query.page: leaves it out (calls)']);
  assert.deepEqual(noticed(after, sending('query.page')), []);
});

test('a value that is no longer accepted is noticed by whoever sends it, or may send it', () => {
  const after = edited((operation) => operation.parameters[0].schema.enum.pop());
  const values = (...sent: string[]) => ({ ...sending('query.notify'), values: { 'query.notify': sent } });
  assert.equal(noticed(after, values('mail', 'sms')).length, 1);
  assert.equal(noticed(after, values('mail')).length, 0);
  assert.equal(noticed(after, sending('query.notify')).length, 1);
  assert.equal(noticed(after, {}).length, 0);
});

test('a change to the whole operation or response is noticed by whoever calls it or gets it', () => {
  const removed = edited(
    (_, document) =>
      delete document.paths['/orders/{id}'].put && Object.assign(document.paths['/orders/{id}'], { get: {} }),
  );
  assert.deepEqual(noticed(removed, {}), [': calls it (calls)']);
  const no404 = edited((operation) => delete operation.responses[404]);
  assert.deepEqual(noticed(no404, { responses: { 404: { status: 'gets 404' } } }), [': gets it (gets 404)']);
  assert.deepEqual(noticed(no404, { responses: { 404: {} } }), [': gets it (calls)']);
  assert.deepEqual(noticed(no404, reading('status')), []);
  const typedId = edited((operation) =>
    operation.parameters.push({ in: 'path', name: 'id', required: true, schema: { type: 'integer' } }),
  );
  assert.deepEqual(noticed(typedId, {}), ['path.id: calls it (calls)']);
});

test('an added field is listed only for whoever will see it, and is not a failure', () => {
  const after = edited((operation) => {
    response(operation).buyer.properties.vip = { type: 'boolean' };
  });
  assert.deepEqual(noticed(after, reading('body.buyer.*')), ['body.buyer.vip: reads it (reads body.buyer.*)']);
  assert.deepEqual(noticed(after, reading('body.buyer.vip')), ['body.buyer.vip: reads it (reads body.buyer.vip)']);
  assert.deepEqual(noticed(after, reading('body.buyer.name')), []);
  assert.equal(isFailure(run(after, [usage(reading('body.**'))])), false);
});

suite('the check fails', () => {
  const after = edited((operation) => delete response(operation).total);
  test('when a known consumer notices a breaking change, and not otherwise', () => {
    assert.equal(isFailure(run(after, [usage(reading('body.total'))])), true);
    assert.equal(isFailure(run(after, [usage(reading('body.buyer'))])), false);
    assert.equal(run(after, [usage({})]).breaking.length, 1);
  });
  test('when the path is public, whoever calls it', () => {
    for (const glob of ['/orders/{id}', '/orders/*', '/**', '/orders/**'])
      assert.equal(isFailure(run(after, [], [glob])), true, glob);
    for (const glob of ['/orders', '/*', '/order?/*', '/v1/**'])
      assert.equal(isFailure(run(after, [], [glob])), false, glob);
  });
});

test('a consumer whose copy names the path parameter differently is still found', () => {
  const after = edited((operation) => delete response(operation).total);
  const { breaking } = run(after, [usage(reading('body.total'), 'shop', 'PUT /orders/{orderId}')]);
  assert.equal(breaking[0]?.hits.length, 1);
});

test('a consumer whose calls are all unknown is refused, because it would never be hit', () => {
  assert.throws(() => run(before, [usage({}, 'shop', 'GET /carts')]), /nothing that shop calls is in .*openapi\.json/);
});

test('another kind of success is listed for every caller', () => {
  const after = edited((operation) => {
    operation.responses[202] = {};
    operation.responses[429] = {};
  });
  assert.deepEqual(noticed(after, reading('status')), [': calls it (calls)']);
});

test('what cannot be checked is said', () => {
  const shop = {
    consumer: 'shop',
    operations: { ...usage({}).operations, ...usage({}, 'shop', 'GET /carts').operations },
  };
  const after = edited((operation, document) => {
    operation.callbacks = { paid: { '{$request.body#/url}': { post: {} } } };
    document.webhooks = { shipped: { post: {} } };
  });
  assert.deepEqual(
    run(after, [shop]).notes.map((note) => note.replace(/which .* does/, 'which <old> does')),
    [
      'webhooks changed, and are not compared',
      'the callbacks of PUT /orders/{id} changed, and are not compared',
      'shop calls GET /carts, which <old> does not describe',
    ],
  );
});
