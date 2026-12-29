import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { suite, test } from 'node:test';
import { recordUsage } from '../src/index.ts';
import { documentFile, json, recorded, temporaryFile } from './support.ts';

const text = { type: 'string' };
const method = { type: 'string', enum: ['card', 'cash', 'voucher'] };
const newOrder = {
  type: 'object',
  properties: {
    method,
    customer: { type: 'object', properties: { email: text } },
    items: { type: 'array', items: { type: 'object', properties: { sku: text, note: text } } },
    labels: { type: 'object', additionalProperties: text },
  },
};
const query = (name: string, schema: object, more: object = {}) => ({ in: 'query', name, schema, ...more });
const spec = documentFile({
  openapi: '3.0.3',
  servers: [{ url: 'https://api.example.com/{version}', variables: { version: { default: 'v2' } } }],
  paths: {
    '/orders': {
      get: {
        parameters: [
          query('state', { type: 'array', items: { type: 'string', enum: ['open', 'paid'] } }),
          query('tag', { type: 'array', items: { type: 'integer', enum: [1, 2] } }, { explode: false }),
          query('filter', { type: 'object', properties: { from: text } }, { style: 'deepObject' }),
          query('page', { type: 'integer' }),
          { in: 'header', name: 'X-Region', schema: { type: 'string', enum: ['eu', 'us'] } },
          { in: 'cookie', name: 'session', schema: text },
        ],
        responses: { 200: json({ type: 'array' }) },
      },
      post: {
        requestBody: {
          content: { 'application/json': { schema: newOrder }, 'multipart/form-data': { schema: newOrder } },
        },
        responses: { 201: json({}) },
      },
    },
  },
});

type Call = [url: string, init?: RequestInit];

async function sendsOf(...calls: Call[]) {
  const out = temporaryFile('usage.json');
  let current = 0;
  const fetch = recordUsage(async () => Response.json({}), {
    consumer: 'shop',
    spec,
    out,
    test: () => `call ${current}`,
  });
  for (const [url, init] of calls) {
    current++;
    await fetch(url, init);
  }
  const { sends, omits, values } = recorded(out);
  return { sends: Object.keys(sends), omits, values, file: readFileSync(out, 'utf8') };
}

const orders = 'https://api.example.com/v2/orders';
const post = (body: BodyInit, headers = {}): Call => [orders, { method: 'POST', body, headers }];

suite('what a call sends', () => {
  test('includes query parameters, split the way the document says', async () => {
    const { sends, values } = await sendsOf([`${orders}?state=open&state=paid&tag=1,2&page=3&debug=1`]);
    const expected = ['debug', 'filter.**', 'page', 'state', 'state[]', 'tag', 'tag[]'];
    assert.deepEqual(
      sends,
      expected.map((name) => `query.${name}`),
    );
    assert.deepEqual(values, { 'query.state[]': ['open', 'paid'], 'query.tag[]': [1, 2] });
  });

  test('includes headers and cookies, but not the ones that OpenAPI ignores', async () => {
    const headers = {
      'X-Region': 'eu',
      Authorization: 'Bearer s3cret',
      Accept: '*/*',
      Cookie: 'session=s3cret; theme=dark',
    };
    const { sends, values, file } = await sendsOf([orders, { headers }]);
    const seen = sends.filter((path) => !path.startsWith('query'));
    assert.deepEqual(seen, ['cookie.session', 'cookie.theme', 'header.x-region']);
    assert.deepEqual(values, { 'header.x-region': ['eu'] });
    assert.doesNotMatch(file, /s3cret/);
  });

  test('includes every field of a JSON body, even without a content type', async () => {
    const body = { method: 'card', items: [{ sku: 'tea' }], labels: { 'gift note': 'hi', vip: 'yes' } };
    const { sends, values, file } = await sendsOf(post(JSON.stringify(body)));
    const expected = [
      'body',
      'body.items',
      'body.items[]',
      'body.items[].sku',
      'body.labels',
      'body.labels{}',
      'body.method',
    ];
    assert.deepEqual(sends, expected);
    assert.deepEqual(values, { 'body.method': ['card'] });
    assert.doesNotMatch(file, /tea|gift|hi/);
  });

  test('includes forms, whose nested values cannot be taken apart', async () => {
    const form = new FormData();
    form.append('method', 'cash');
    form.append('customer', '{"email":"ada@example.com"}');
    const { sends, values } = await sendsOf(post(form));
    assert.deepEqual(sends, ['body', 'body.customer', 'body.customer.**', 'body.method']);
    assert.deepEqual(values, { 'body.method': ['cash'] });
    const encoded = await sendsOf(post(new URLSearchParams({ method: 'card' })));
    assert.deepEqual(encoded.sends, ['body', 'body.method']);
  });

  test('is unknown for bodies that are not data', async () => {
    assert.deepEqual((await sendsOf(post('<order/>'))).sends, ['body', 'body.**']);
    const stream = { method: 'POST', body: new Blob(['{}']).stream(), duplex: 'half' } as RequestInit;
    assert.deepEqual((await sendsOf([orders, stream])).sends, ['body', 'body.**']);
  });

  test('forgets listed values once an unlisted one is sent', async () => {
    const calls = ['card', 'barter'].map((value) => post(JSON.stringify({ method: value })));
    assert.deepEqual((await sendsOf(...calls)).values, {});
  });
});

suite('what a call leaves out', () => {
  test('is noted when another call to the operation sends it', async () => {
    const { omits } = await sendsOf([`${orders}?page=1`], [orders], [`${orders}?page=2`]);
    assert.deepEqual(omits, { 'query.page': 'call 2' });
  });

  test('is noted for each element of an array', async () => {
    const items = [{ sku: 'tea', note: 'hot' }, { sku: 'cup' }];
    assert.deepEqual((await sendsOf(post(JSON.stringify({ items })))).omits, { 'body.items[].note': 'call 1' });
  });

  test('is not noted when the object it belongs to was not sent either', async () => {
    const calls = [post(JSON.stringify({ customer: { email: 'a@b.c' } })), post(JSON.stringify({ method: 'card' }))];
    assert.deepEqual((await sendsOf(...calls)).omits, { 'body.customer': 'call 2', 'body.method': 'call 1' });
  });
});
