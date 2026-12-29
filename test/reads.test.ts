import assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import { recordUsage } from '../src/index.ts';
import { documentFile, json, recorded, temporaryFile } from './support.ts';

const text = { type: 'string' };
const address = { type: 'object', properties: { city: text, zip: text } };
const order = {
  type: 'object',
  properties: {
    id: text,
    note: text,
    shippedAt: { type: ['string', 'null'] },
    customer: { type: 'object', properties: { name: text, address } },
    items: { type: 'array', items: { type: 'object', properties: { sku: text, price: { type: 'number' } } } },
    rates: { type: 'object', additionalProperties: { type: 'number' } },
  },
};
const spec = documentFile({
  openapi: '3.1.0',
  paths: { '/orders/{id}': { get: { responses: { 200: json(order) } } } },
});

const data = {
  id: '42',
  shippedAt: null,
  customer: { name: 'Ada', address: { city: 'Turin', zip: '10121' } },
  items: [
    { sku: 'tea', price: 4 },
    { sku: 'cup', price: 9 },
  ],
  rates: { EUR: 1, GBP: 0.85 },
};

async function readsOf(read: (response: Response) => unknown, body: unknown = data): Promise<string[]> {
  const out = temporaryFile('usage.json');
  const answer = async () => Response.json(body, { headers: { 'x-total-count': '2' } });
  const fetch = recordUsage(answer, { consumer: 'web-shop', spec, out });
  await read(await fetch('http://localhost/orders/42'));
  return Object.keys(recorded(out).responses[200] ?? {}).filter((path) => path !== 'status');
}

// biome-ignore lint/suspicious/noExplicitAny: consumers read untyped JSON
type Body = any;

class Order {
  declare id: string;
  constructor(from: object) {
    Object.assign(this, from);
  }
  get label() {
    return `Order ${this.id}`;
  }
}

const bodyReads: [name: string, read: (body: Body) => unknown, expected: string[]][] = [
  ['nothing but the body itself', () => {}, ['body']],
  ['a nested field', (body) => body.customer.address.city, ['body.customer.address.city']],
  ['a field of every element', (body) => body.items.map((item: Body) => item.price), ['body.items[].price']],
  ['a field of one element', ({ items: [{ sku }] }) => sku, ['body.items[].sku']],
  ['the length of an array', (body) => body.items.length, ['body.items']],
  ['a sorted array', (body) => body.items.sort((a: Body, b: Body) => a.price - b.price), ['body.items[].price']],
  ['a concatenated array', (body) => [].concat(body.items), ['body.items[]']],
  ['null', (body) => body.shippedAt === null, ['body.shippedAt']],
  ['an absent field', (body) => body.note?.length, ['body.note']],
  ['an absent field with a default', ({ note = 'none' }) => note, ['body.note']],
  ['a field that the document does not mention', (body) => body.gift, ['body.gift']],
  ['in', (body) => 'note' in body, ['body.note']],
  ['Object.hasOwn', (body) => Object.hasOwn(body, 'note'), ['body.note']],
  // biome-ignore lint/suspicious/noPrototypeBuiltins: consumers do write this
  ['hasOwnProperty', (body) => body.hasOwnProperty('note'), ['body.note']],
  ['destructuring with a rest', ({ id, ...rest }) => [id, rest], ['body.*']],
  ['spread', (body) => ({ ...body, seen: true }), ['body.*']],
  ['spread, then a nested field', (body) => ({ ...body }).customer.name, ['body.*', 'body.customer.name']],
  ['Object.keys', (body) => Object.keys(body.customer), ['body.customer.*']],
  ['Object.entries', (body) => Object.entries(body.customer), ['body.customer.*']],
  [
    'for in',
    (body) => {
      for (const key in body.customer) assert.ok(key);
    },
    ['body.customer.*'],
  ],
  ['a class instance built from it', (body) => new Order(body.customer), ['body.customer.*']],
  ['a prototype set on it', (body) => Object.setPrototypeOf(body, Order.prototype).label, ['body.id']],
  ['JSON.stringify', (body) => JSON.stringify(body), ['body.**']],
  ['JSON.stringify of a part', (body) => JSON.stringify({ to: body.customer }), ['body.customer.**']],
  ['structuredClone', (body) => assert.deepEqual(structuredClone(body), data), ['body.**']],
  ['structuredClone of a part', (body) => structuredClone({ to: [body.customer] }), ['body.customer.**']],
  ['a key of a map', (body) => body.rates.EUR, ['body.rates{}']],
  ['the keys of a map', (body) => Object.keys(body.rates), ['body.rates.*']],
  ['freezing, which visits every field', (body) => Object.freeze(body).customer.name, ['body.*', 'body.customer.name']],
  ['a field that the consumer added', (body) => Object.assign(body, { label: 'x' }).label, ['body']],
  ['String', (body) => `${body}`, ['body']],
  [
    'deepStrictEqual',
    (body) => assert.deepStrictEqual(body, data),
    ['body.*', 'body.customer.*', 'body.customer.address.*', 'body.items[].*', 'body.rates.*'],
  ],
  ['partialDeepStrictEqual', (body) => assert.partialDeepStrictEqual(body, { id: '42' }), ['body.id']],
];

suite('reading the body is recorded for', () => {
  for (const [name, read, expected] of bodyReads) {
    test(name, async () => assert.deepEqual(await readsOf(async (response) => read(await response.json())), expected));
  }
});

suite('reading the response is recorded for', () => {
  test('text, which could be used in any way', async () => {
    assert.deepEqual(await readsOf((response) => response.text()), ['body.**']);
  });
  test('a clone', async () => {
    const read = async (response: Response) => (await response.clone().json()).id;
    assert.deepEqual(await readsOf(read), ['body.id']);
  });
  test('a header', async () => {
    const read = (response: Response) => response.headers.get('X-Total-Count');
    assert.deepEqual(await readsOf(read), ['header.x-total-count']);
  });
  test('all headers', async () => {
    assert.deepEqual(await readsOf((response) => [...response.headers]), ['header.*']);
  });
  test('an array at the top', async () => {
    const read = async (response: Response) => (await response.json())[0].id;
    assert.deepEqual(await readsOf(read, [{ id: 1 }]), ['body[].id']);
  });
  test('a scalar at the top', async () => {
    assert.deepEqual(await readsOf((response) => response.json(), 7), ['body']);
  });
});

test('a watched body cannot be told from the original', async () => {
  await readsOf(async (response) => {
    assert.ok(response instanceof Response);
    assert.equal(response.ok, true);
    const body: Body = await response.json();
    assert.deepStrictEqual(body as unknown, data);
    assert.equal(JSON.stringify(body), JSON.stringify(data));
    assert.equal(body.customer, body.customer);
    assert.ok(Array.isArray(body.items) && body.items.includes(body.items[1]));
    body.items.push('spare');
    delete body.id;
    assert.deepEqual([body.items.length, 'id' in body], [3, false]);
    assert.equal(response.bodyUsed, true);
  });
});
