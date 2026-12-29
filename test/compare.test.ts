import assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import { compareSpecs } from '../src/compare.ts';
import { Spec } from '../src/spec.ts';
import type { Usage } from '../src/usage.ts';
import { documentFile, json } from './support.ts';

const text = { type: 'string' };
const number = { type: 'number' };
const object = (properties: object, required: string[] = [], more: object = {}) => ({
  type: 'object',
  properties,
  required,
  ...more,
});
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const changes = (before: object, after: object, usages: Usage[] = []): string[] =>
  compareSpecs(new Spec(documentFile(before)), new Spec(documentFile(after)), usages).map(({ side, path, detail }) =>
    [side, path, detail].filter(Boolean).join(' '),
  );

const withSchema = (schema: object, schemas: object = {}, openapi = '3.1.0') => ({
  openapi,
  paths: { '/x': { post: { requestBody: json(schema), responses: { 200: json(schema) } } } },
  components: { schemas },
});

interface Row {
  before: object;
  after: object;
  response?: string;
  request?: string;
}

const same = object({ a: text, title: number }, ['a'], { description: 'one' });
const rows: Record<string, Row> = {
  'a field removed': {
    before: object({ a: text, b: text }),
    after: object({ a: text }),
    response: 'body.b removed',
    request: 'body.b removed',
  },
  'an optional field added': { before: object({}), after: object({ b: text }), response: 'body.b added' },
  'a required field added': {
    before: object({}),
    after: object({ b: text }, ['b']),
    response: 'body.b added',
    request: 'body.b is new and required',
  },
  'a field made required': {
    before: object({ a: text }),
    after: object({ a: text }, ['a']),
    request: 'body.a is now required',
  },
  'a field made optional': {
    before: object({ a: text }, ['a']),
    after: object({ a: text }),
    response: 'body.a can now be missing',
  },
  'a required name without a schema': {
    before: object({}, ['a']),
    after: object({}),
    response: 'body.a removed',
    request: 'body.a removed',
  },
  'null allowed': { before: text, after: { type: ['string', 'null'] }, response: 'body can now be null' },
  'null forbidden': { before: { type: ['string', 'null'] }, after: text, request: 'body can no longer be null' },
  'another type': {
    before: object({ a: object({ b: text }) }),
    after: object({ a: text }),
    response: 'body.a changed type from object to string',
    request: 'body.a changed type from object to string',
  },
  'a wider type': { before: { type: 'integer' }, after: number, response: 'body changed type from integer to number' },
  'a narrower type': {
    before: number,
    after: { type: 'integer' },
    request: 'body changed type from number to integer',
  },
  'a type no longer given': { before: text, after: {}, response: 'body changed type from string to anything' },
  'a listed value added': { before: { enum: ['a'] }, after: { enum: ['a', 'b'] }, response: 'body can now be "b"' },
  'a listed value removed': {
    before: { enum: ['a', 'b'] },
    after: { enum: ['a'] },
    request: 'body no longer accepts "b"',
  },
  'a list of values introduced': {
    before: text,
    after: { type: 'string', enum: ['a'] },
    request: 'body is now limited to "a"',
  },
  'a list of values dropped': {
    before: { type: 'string', const: 'a' },
    after: text,
    response: 'body is no longer limited to "a"',
  },
  'an upper limit raised': {
    before: { ...text, maxLength: 5 },
    after: { ...text, maxLength: 9 },
    response: 'body changed maxLength from 5 to 9',
  },
  'an upper limit lowered': {
    before: { ...text, maxLength: 9 },
    after: { ...text, maxLength: 5 },
    request: 'body changed maxLength from 9 to 5',
  },
  'a lower limit introduced': {
    before: number,
    after: { ...number, minimum: 1 },
    request: 'body changed minimum from nothing to 1',
  },
  'a lower limit that says nothing': { before: { ...text, minLength: 0 }, after: text },
  'another pattern': {
    before: { ...text, pattern: 'a' },
    after: { ...text, pattern: 'b' },
    response: 'body changed pattern from "a" to "b"',
    request: 'body changed pattern from "a" to "b"',
  },
  'a format dropped': {
    before: { ...text, format: 'date' },
    after: text,
    response: 'body changed format from "date" to nothing',
  },
  'another default': {
    before: object({ a: { ...number, default: 1 } }),
    after: object({ a: { ...number, default: 2 } }),
    request: 'body.a changed default from 1 to 2',
  },
  'elements of another type': {
    before: { type: 'array', items: text },
    after: { type: 'array', items: number },
    response: 'body[] changed type from string to number',
    request: 'body[] changed type from string to number',
  },
  'map entries of a wider type': {
    before: object({}, [], { additionalProperties: { type: 'integer' } }),
    after: object({}, [], { additionalProperties: number }),
    response: 'body{} changed type from integer to number',
  },
  'map entries no longer described': {
    before: object({}, [], { additionalProperties: text }),
    after: object({}),
    response: 'body{} changed type from string to anything',
  },
  'a field that used to be a map entry': {
    before: object({}, [], { additionalProperties: text }),
    after: object({ a: number }, [], { additionalProperties: text }),
    response: 'body.a changed type from string to number',
    request: 'body.a changed type from string to number',
  },
  'unlisted fields forbidden': {
    before: object({}),
    after: object({}, [], { additionalProperties: false }),
    request: 'body{} no longer accepted',
  },
  'unlisted fields described': {
    before: object({}),
    after: object({}, [], { additionalProperties: text }),
    response: 'body{} can now be there',
    request: 'body{} changed type from anything to string',
  },
  'unlisted fields no longer forbidden': {
    before: object({}, [], { additionalProperties: false }),
    after: object({}),
    response: 'body{} can now be there',
  },
  'one branch of a oneOf': {
    before: { oneOf: [text, object({ a: text })] },
    after: { oneOf: [text, object({ a: number })] },
    response: 'body changed inside oneOf',
    request: 'body changed inside oneOf',
  },
  'a description inside a oneOf': {
    before: { oneOf: [text, same] },
    after: { oneOf: [text, { ...same, description: 'two' }] },
  },
  'a field called title inside a oneOf': {
    before: { oneOf: [text, same] },
    after: { oneOf: [text, object({ a: text }, ['a'])] },
    response: 'body changed inside oneOf',
    request: 'body changed inside oneOf',
  },
  'elements forbidden': {
    before: { type: 'array', items: text },
    after: { type: 'array', items: false },
    response: 'body[] changed type from string to nothing',
    request: 'body[] changed type from string to nothing',
  },
  'branches of an allOf that now contradict each other': {
    before: object({ a: text }),
    after: { allOf: [object({ a: text }), object({ a: number })] },
    response: 'body.a changed type from string to nothing',
    request: 'body.a changed type from string to nothing',
  },
  'a branch of an allOf that now forbids what another one lists': {
    before: { allOf: [object({ a: text }), object({ b: text })] },
    after: { allOf: [object({ a: text }), object({ b: text }, [], { additionalProperties: false })] },
    response: 'body.a forbidden by another branch of allOf',
    request: 'body.a forbidden by another branch of allOf, body{} no longer accepted',
  },
  'a branch of an allOf that describes every other field': {
    before: { allOf: [object({ a: text }), object({}, [], { additionalProperties: text })] },
    after: { allOf: [object({ a: text }), object({}, [], { additionalProperties: { ...text, maxLength: 5 } })] },
    request: 'body.a changed maxLength from nothing to 5, body{} changed maxLength from nothing to 5',
  },
  'a field below something that is not declared as an object': {
    before: { ...text, properties: { a: text } },
    after: { ...text, properties: {} },
    response: 'body.a removed',
    request: 'body.a removed',
  },
  'null allowed twice under oneOf, which forbids it': {
    before: { oneOf: [{ type: 'null' }, text] },
    after: { oneOf: [{ type: 'null' }, { type: ['string', 'null'] }] },
    response: 'body changed type from null or string to anything',
    request: 'body changed inside oneOf',
  },
  'a field that becomes read-only': {
    before: object({ a: text }),
    after: object({ a: { ...text, readOnly: true } }),
    request: 'body.a removed',
  },
};

suite('one change to a schema', () => {
  for (const [name, { before, after, response, request }] of Object.entries(rows)) {
    test(name, () => {
      const lines = (side: string, all = '') =>
        all
          .split(/, (?=body)/)
          .filter(Boolean)
          .map((line) => `${side} ${line}`);
      const expected = [...lines('request', request), ...lines('200', response)];
      assert.deepEqual(changes(withSchema(before), withSchema(after)), expected);
    });
  }
});

suite('nothing changed', () => {
  const person = object({ name: text }, ['name']);
  const pairs: Record<string, [object, object]> = {
    'when only the text around it did': [withSchema(same), withSchema({ ...same, description: 'two', example: 1 })],
    'when a schema moved to components': [
      withSchema(object({ p: person })),
      withSchema(object({ p: ref('Person') }), { Person: person }),
    ],
    'when it moved inside a oneOf': [
      withSchema({ oneOf: [text, person] }),
      withSchema({ oneOf: [text, ref('Person')] }, { Person: person }),
    ],
    'when allOf was written out': [
      withSchema({ allOf: [ref('Person'), object({ age: number })] }, { Person: person }),
      withSchema(object({ name: text, age: number }, ['name'])),
    ],
    'when the document moved from 3.0 to 3.1': [
      withSchema(object({ a: { ...number, nullable: true, minimum: 0, exclusiveMinimum: true } }), {}, '3.0.3'),
      withSchema(object({ a: { type: ['number', 'null'], exclusiveMinimum: 0 } })),
    ],
  };
  for (const [name, [before, after]] of Object.entries(pairs)) {
    test(name, () => assert.deepEqual(changes(before, after), []));
  }
});

suite('a change to an operation', () => {
  const ok = { responses: { 200: json({}) } };
  const api = (get: object, more: object = {}) => ({
    openapi: '3.1.0',
    paths: { '/x/{id}': { get: { ...ok, ...get } } },
    ...more,
  });
  const parameter = (name: string, schema: object, more: object = {}) => ({ in: 'query', name, schema, ...more });

  test('removed, or moved to another method', () => {
    const after = { openapi: '3.1.0', paths: { '/x/{id}': { put: ok }, '/y': { get: ok } } };
    assert.deepEqual(changes(api({}), after), ['request operation removed']);
  });

  test('path parameters are matched by position and reported by their old name', () => {
    const at = (name: string, schema: object) => ({
      openapi: '3.1.0',
      paths: { [`/x/{${name}}`]: { parameters: [{ in: 'path', name, required: true, schema }], get: ok } },
    });
    assert.deepEqual(changes(at('id', text), at('orderId', text)), []);
    assert.deepEqual(changes(at('id', text), at('orderId', { type: 'integer' })), [
      'request path.id changed type from string to integer',
    ]);
    assert.deepEqual(changes(api({}), at('id', {})), []);
  });

  test('query parameters', () => {
    const before = api({
      parameters: [parameter('page', { type: 'integer', default: 1 }), parameter('sort', { enum: ['asc', 'desc'] })],
    });
    const after = api({
      parameters: [
        parameter('page', { type: 'string', default: 0 }),
        parameter('sort', { enum: ['asc'] }),
        parameter('shop', text, { required: true }),
      ],
    });
    assert.deepEqual(changes(before, after), [
      'request query.page changed default from 1 to 0',
      'request query.sort no longer accepts "desc"',
      'request query.shop is new and required',
    ]);
  });

  test('how an array is written in the query', () => {
    const list = { type: 'array', items: text };
    const before = api({ parameters: [parameter('tag', list)] });
    const after = api({ parameters: [parameter('tag', list, { explode: false })] });
    assert.deepEqual(changes(before, after), ['request query.tag changed style from "form, exploded" to "form"']);
  });

  test('statuses, looked up as the document means them', () => {
    const responses = (entries: object) => api({ responses: entries });
    const problem = (schema: object) => json(object({ detail: schema }));
    assert.deepEqual(changes(responses({ 200: {}, 404: {} }), responses({ 200: {} })), ['404 response removed']);
    assert.deepEqual(changes(responses({ 200: {}, 404: {} }), responses({ 200: {}, '4XX': {} })), []);
    assert.deepEqual(
      changes(responses({ default: problem(text) }), responses({ 404: problem(number), default: problem(text) })),
      ['404 body.detail changed type from string to number'],
    );
    assert.deepEqual(changes(responses({ 200: {} }), responses({ 200: {}, 429: {} })), []);
  });

  test('response headers', () => {
    const header = (headers: object) => api({ responses: { 200: json({}, { headers }) } });
    const before = header({ 'X-Total': { schema: { type: 'integer' }, required: true }, Link: { schema: text } });
    const after = header({ 'x-total': { schema: text, required: true } });
    assert.deepEqual(changes(before, after), [
      '200 header.x-total changed type from integer to string',
      '200 header.link removed',
    ]);
  });

  test('media types', () => {
    const typed = (type: string) =>
      api({ requestBody: { content: { [type]: {} } }, responses: { 200: { content: { [type]: {} } } } });
    assert.deepEqual(changes(typed('application/json'), typed('application/xml')), [
      'request body no longer accepted as application/json',
      '200 body no longer sent as application/json',
    ]);
    assert.deepEqual(changes(typed('*/*'), typed('application/json; charset=utf-8')), []);
    assert.equal(changes(typed('application/json'), typed('application/json; charset=utf-16')).length, 2);
  });

  test('a body that appears or disappears', () => {
    const before = api({ responses: { 200: json(object({ a: text })) } });
    const after = api({ requestBody: json(object({ a: text }), { required: true }), responses: { 200: {} } });
    assert.deepEqual(changes(before, after), ['request body is new and required', '200 body removed']);
    assert.deepEqual(changes(api({}), api({ requestBody: { required: true } })), ['request body is new and required']);
  });

  test('credentials', () => {
    const securitySchemes = {
      token: { type: 'http', scheme: 'bearer' },
      jwt: { type: 'http', scheme: 'Bearer', bearerFormat: 'JWT' },
      key: { type: 'apiKey', in: 'header', name: 'X-Key' },
    };
    const secured = (...security: object[]) => api({ security }, { components: { securitySchemes } });
    const other = ['request needs other credentials'];
    assert.deepEqual(changes(api({}), secured({ token: [] })), other);
    assert.deepEqual(changes(secured({ token: [] }), secured({ key: [] })), other);
    assert.deepEqual(changes(secured({ token: ['read'] }), secured({ token: ['read', 'write'] })), other);
    assert.deepEqual(changes(secured({ token: [] }), secured({ token: [], key: [] })), other);
    assert.deepEqual(changes(secured({ token: [] }), secured({ jwt: [] }, { key: [] })), []);
    assert.deepEqual(changes(secured({ token: ['read', 'write'] }), secured({ token: ['read'] })), []);
    assert.deepEqual(changes(secured({ token: [] }), api({})), []);
  });
});

suite('a schema used in several places', () => {
  const reading = (...paths: string[]): Usage => {
    const reads = Object.fromEntries(paths.map((path) => [path, 'a test']));
    return {
      consumer: 'shop',
      operations: { 'POST /x': { test: 'a test', sends: {}, omits: {}, values: {}, responses: { 200: reads } } },
    };
  };
  const only200 = (all: string[]) => all.filter((change) => change.startsWith('200 ')).map((change) => change.slice(4));

  const Category = (name: object) => ({
    Category: object({ children: { type: 'array', items: ref('Category') }, ...name }),
  });
  const tree = (name: object) => withSchema(ref('Category'), Category(name));

  test('is followed inside itself as far as consumers go', () => {
    const [before, after] = [tree({ name: text }), tree({})];
    assert.deepEqual(only200(changes(before, after)), ['body.name removed']);
    const deep = 'body.children[].children[].name';
    assert.deepEqual(only200(changes(before, after, [reading(deep)])), [
      `${deep} removed`,
      'body.children[].name removed',
      'body.name removed',
    ]);
  });

  test('is listed in each place that a consumer uses, by name or by reading everything', () => {
    const people = (Person: object) =>
      withSchema(object({ buyer: ref('Person'), payer: ref('Person'), carrier: ref('Person') }), { Person });
    const [before, after] = [people(object({ name: text, phone: text })), people(object({ name: text }))];
    assert.deepEqual(only200(changes(before, after)), ['body.buyer.phone removed']);
    for (const path of ['body.carrier.phone', 'body.carrier.*', 'body.carrier.**']) {
      assert.deepEqual(
        only200(changes(before, after, [reading(path)])),
        ['body.buyer.phone removed', 'body.carrier.phone removed'],
        path,
      );
    }
  });

  test('is listed below a place where everything is read, also when it was seen elsewhere before', () => {
    const people = (Address: object) => {
      const Person = object({ address: ref('Address') });
      return withSchema(object({ buyer: ref('Person'), carrier: ref('Person') }), { Person, Address });
    };
    const [before, after] = [people(object({ city: text })), people(object({}))];
    assert.deepEqual(only200(changes(before, after, [reading('body.carrier.**')])), [
      'body.buyer.address.city removed',
      'body.carrier.address.city removed',
    ]);
  });

  test('is compared once in each direction, and does not hang, when two schemas contain each other', () => {
    const pair = (extra: object) => ({
      A: object({ b: ref('B') }),
      B: object({ a: ref('A'), other: ref('B'), ...extra }),
    });
    assert.deepEqual(only200(changes(withSchema(ref('A'), pair({ n: text })), withSchema(ref('A'), pair({})))), [
      'body.b.n removed',
    ]);
  });

  test('and that a consumer reads outside the document, once the document mentions it', () => {
    const found = changes(withSchema(object({})), withSchema(object({}, [], { additionalProperties: false })), [
      reading('body.gift'),
    ]);
    assert.deepEqual(only200(found), []);
    assert.deepEqual(
      only200(changes(withSchema(object({})), withSchema(object({ gift: text })), [reading('body.gift')])),
      ['body.gift added'],
    );
  });
});

suite('blocks that lead to one another', () => {
  const either = (name: string) => ({ oneOf: [text, ref(name)] });

  test('are all changed if one of them is, and no others', () => {
    const linked = (more: object) => ({
      A: object({ b: either('B') }),
      B: object({ a: either('A'), ...more }),
      C: object({ c: either('C') }),
    });
    const root = object({ first: either('A'), second: either('B'), third: either('C') });
    const found = changes(withSchema(root, linked({ n: text })), withSchema(root, linked({ n: number })));
    const expected = ['body.first changed inside oneOf', 'body.second changed inside oneOf'];
    assert.deepEqual(found, [
      ...expected.map((change) => `request ${change}`),
      ...expected.map((change) => `200 ${change}`),
    ]);
  });

  test('are compared in seconds when there are thousands', { timeout: 30_000 }, () => {
    const names = Array.from({ length: 1000 }, (_, index) => `S${index}`);
    const links = (index: number) =>
      Array.from({ length: 10 }, (_, i) => [`f${i}`, either(`S${(index * 7 + i * 131 + 1) % 1000}`)]);
    const schemas = Object.fromEntries(names.map((name, index) => [name, object(Object.fromEntries(links(index)))]));
    const root = object(Object.fromEntries(names.map((name) => [name, ref(name)])));
    assert.deepEqual(changes(withSchema(root, schemas), withSchema(root, schemas)), []);
  });
});

test('a discriminator without oneOf also covers the schemas that extend it', () => {
  const pets = (cat: object) => {
    const Pet = object({ kind: text }, ['kind'], { discriminator: { propertyName: 'kind' } });
    return withSchema(ref('Pet'), { Pet, Cat: { allOf: [ref('Pet'), object(cat)] } });
  };
  assert.deepEqual(changes(pets({ claws: number }), pets({})), [
    'request body changed inside discriminator',
    '200 body changed inside discriminator',
  ]);
  assert.deepEqual(changes(pets({ claws: number }), pets({ claws: number })), []);
});
