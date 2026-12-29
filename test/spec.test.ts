import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { suite, test } from 'node:test';
import type { Schema } from '../src/schema.ts';
import { Spec } from '../src/spec.ts';
import { documentFile, json, temporaryFile } from './support.ts';

const text = { type: 'string' };

function bodyOf(schema: object, { version = '3.1.0', components = {}, side = 'response' } = {}): Schema {
  const operation = { requestBody: json(schema), responses: { 200: json(schema) } };
  const document = { openapi: version, paths: { '/x': { post: operation } }, components: { schemas: components } };
  const [read] = new Spec(documentFile(document)).operations.values();
  const message = side === 'request' ? read?.request : read?.responses.get('200');
  return message?.properties.get('body')?.media?.get('application/json') as Schema;
}

const summary = (schema: Schema | undefined) => ({
  types: [...(schema?.types ?? [])].sort().join(' '),
  fields: [...(schema?.properties.keys() ?? [])]
    .map((name) => (schema?.required.has(name) ? name : `${name}?`))
    .join(' '),
});

suite('a schema', () => {
  const base = { type: 'object', properties: { id: text }, required: ['id'] };
  const withSibling = { $ref: '#/components/schemas/Base', properties: { note: text }, required: ['note'] };

  test('applies keywords next to a $ref in 3.1 and ignores them in 3.0', () => {
    const components = { Base: base };
    assert.equal(summary(bodyOf(withSibling, { components })).fields, 'note id');
    assert.equal(summary(bodyOf(withSibling, { components, version: '3.0.3' })).fields, 'id');
  });

  test('is the sum of its allOf branches', () => {
    const branches = [
      { $ref: '#/components/schemas/Base' },
      { properties: { price: { type: 'number', minimum: 0, maxLength: 9 } }, required: ['price'] },
      { properties: { price: { type: 'integer', minimum: 5, maxLength: 7 }, state: { enum: ['a', 'b'] } } },
      { properties: { state: { enum: ['b', 'c'] } } },
    ];
    const schema = bodyOf({ allOf: branches }, { components: { Base: base } });
    assert.equal(summary(schema).fields, 'id price state?');
    const price = schema.properties.get('price');
    assert.deepEqual([...(price?.types ?? [])], ['integer']);
    assert.deepEqual(Object.fromEntries(price?.limits ?? []), { minimum: [0, 5], maxLength: [7, 9] });
    assert.deepEqual(schema.properties.get('state')?.values, ['b']);
  });

  test('can be made nullable in every way that is in use', () => {
    const components = { Base: base };
    const ref = { $ref: '#/components/schemas/Base' };
    const spellings: [object, string][] = [
      [{ type: ['object', 'null'] }, '3.1.0'],
      [{ anyOf: [ref, { type: 'null' }] }, '3.1.0'],
      [{ oneOf: [{ type: 'null' }, ref] }, '3.1.0'],
      [{ type: 'object', nullable: true }, '3.0.3'],
      [{ allOf: [ref], nullable: true }, '3.0.3'],
    ];
    for (const [schema, version] of spellings) {
      const read = bodyOf(schema, { components, version });
      assert.equal(summary(read).types, 'null object', JSON.stringify(schema));
      assert.equal(read.blocks.size, 0);
    }
    assert.equal(summary(bodyOf({ enum: ['a', null] })).types, 'null string');
  });

  test('is only nullable if no branch of an allOf forbids it', () => {
    const orNull = { anyOf: [{ type: 'integer' }, { type: 'null' }] };
    assert.equal(summary(bodyOf({ allOf: [orNull, { type: 'number' }] })).types, 'integer');
    assert.equal(summary(bodyOf({ allOf: [orNull, { type: ['number', 'null'] }] })).types, 'integer null');
    assert.equal(summary(bodyOf({ allOf: [orNull, { minimum: 1 }] })).types, 'integer null');
  });

  test('may contain itself', () => {
    const Category = {
      type: 'object',
      properties: { name: text, children: { type: 'array', items: { $ref: '#/components/schemas/Category' } } },
    };
    const root = bodyOf({ $ref: '#/components/schemas/Category' }, { components: { Category } });
    const child = root.properties.get('children')?.items;
    assert.equal(child, root);
  });

  test('may contain itself through two allOf branches, without growing at every level', () => {
    const list = { type: 'array', items: { $ref: '#/components/schemas/Node' } };
    const part = (name: string) => ({ properties: { [name]: text, children: list } });
    const Node = { allOf: [part('a'), part('b')] };
    let schema: Schema | undefined = bodyOf({ $ref: '#/components/schemas/Node' }, { components: { Node } });
    const seen = new Set<string>();
    for (let depth = 0; depth < 5; depth++) {
      seen.add((schema as Schema).id);
      schema = schema?.properties.get('children')?.items;
    }
    assert.equal(seen.size, 1);
  });

  test('has no read-only fields in a request and no write-only ones in a response', () => {
    const components = { Id: { type: 'string', readOnly: true } };
    const properties = {
      id: { $ref: '#/components/schemas/Id' },
      name: text,
      password: { type: 'string', writeOnly: true },
    };
    const schema = { type: 'object', properties, required: ['id', 'name', 'password'] };
    assert.equal(summary(bodyOf(schema, { components, side: 'request' })).fields, 'name password');
    assert.equal(summary(bodyOf(schema, { components })).fields, 'id name');
  });

  test('reads both spellings of an exclusive minimum', () => {
    const old = bodyOf({ type: 'number', minimum: 3, exclusiveMinimum: true }, { version: '3.0.3' });
    assert.deepEqual(old.limits, bodyOf({ type: 'number', exclusiveMinimum: 3 }).limits);
  });
});

test('follows a $ref into other files, from where each one is written', () => {
  const folder = temporaryFile('spec');
  mkdirSync(join(folder, 'schemas'), { recursive: true });
  const main = `
openapi: 3.1.0
paths:
  /orders:
    $ref: paths.yaml#/~1orders%7Bx%7D
`;
  const paths = `
/orders{x}:
  get:
    responses:
      200: { content: { application/json: { schema: { $ref: 'schemas/order.yaml' } } } }
`;
  writeFileSync(join(folder, 'main.yaml'), main);
  writeFileSync(join(folder, 'paths.yaml'), paths);
  writeFileSync(
    join(folder, 'schemas/order.yaml'),
    'type: object\nproperties: { customer: { $ref: "person.yaml#/Person" } }',
  );
  writeFileSync(
    join(folder, 'schemas/person.yaml'),
    'Person: { type: object, properties: { name: { type: string } } }',
  );
  const operation = new Spec(join(folder, 'main.yaml')).operations.get('GET /orders');
  const order = operation?.responses.get('200')?.properties.get('body')?.media?.get('application/json');
  assert.deepEqual([...(order?.properties.get('customer')?.properties.keys() ?? [])], ['name']);
});

suite('a document is refused', () => {
  const refused = (document: object, message: RegExp) => {
    assert.throws(() => {
      const spec = new Spec(documentFile(document));
      for (const { responses } of spec.operations.values()) responses.get('200')?.properties.get('body')?.media;
    }, message);
  };
  const withSchema = (schema: object, more = {}) => ({
    ...{ openapi: '3.1.0', paths: { '/x': { get: { responses: { 200: json(schema) } } } } },
    ...more,
  });
  test('when it is not OpenAPI 3.0 or 3.1', () => {
    refused({ swagger: '2.0' }, /only OpenAPI 3\.0 and 3\.1 .* says Swagger 2\.0/);
    refused({ openapi: '3.2.0' }, /says 3\.2\.0/);
    refused({ info: {} }, /says no version/);
  });
  test('when it describes no operations', () => refused({ openapi: '3.1.0', paths: {} }, /describes no operations/));
  test('when a $ref leads nowhere, to the network or in circles', () => {
    refused(withSchema({ $ref: '#/components/schemas/Gone' }), /Gone points to nothing/);
    refused(withSchema({ $ref: 'https://example.com/a.yaml' }), /only files on this disk/);
    refused(withSchema({ $ref: '#name' }), /anchors are not supported/);
    const components = { schemas: { A: { $ref: '#/components/schemas/B' }, B: { $ref: '#/components/schemas/A' } } };
    refused(
      withSchema({ $ref: '#/components/schemas/A' }, { openapi: '3.0.0', components }),
      /only leads back to itself/,
    );
  });
  test('when it uses keywords that depend on the caller', () => {
    refused(withSchema({ $dynamicRef: '#node' }), /\$dynamicRef is not supported/);
  });
  test('when it is not YAML', () => {
    const file = temporaryFile('broken.yaml');
    writeFileSync(file, 'openapi: "3.1.0\npaths');
    assert.throws(() => new Spec(file), /Cannot read .*broken\.yaml/);
  });
});
