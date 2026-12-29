import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { suite, test } from 'node:test';
import { addToFile, type Facts, field, formatUsage, mergeUsage, readUsage, steps, type Usage } from '../src/usage.ts';
import { temporaryFile } from './support.ts';

suite('a path', () => {
  test('is split into steps, with names that need it in quotes', () => {
    const path = field(`${field(field('body', 'items'), 'unit price')}[]{}`, '*');
    assert.equal(path, 'body.items["unit price"][]{}["*"]');
    assert.deepEqual(steps(path), ['body', '.items', '.unit price', '[]', '{}', '.*']);
    assert.deepEqual(steps('body.items[].*'), ['body', '.items', '[]', '*']);
    assert.deepEqual(steps(`${field('body', 'a"].b[]')}.**`), ['body', '.a"].b[]', '**']);
  });
  test('is refused when it is not one', () => {
    for (const path of ['body.', 'body[0]', 'body.*.id', 'body..id', '["x"', 'a b'])
      assert.throws(() => steps(path), path);
  });
});

const numbers = (seed: number) => {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % below;
  };
};

function randomUsage(next: (below: number) => number): Usage {
  const test = () => `test ${next(4)}`;
  const some = (paths: string[]) => Object.fromEntries(paths.filter(() => next(2)).map((path) => [path, test()]));
  const call = (): Usage => {
    const sends: Facts = some(['query.page', 'body', 'header.x-trace']);
    if (sends.body) Object.assign(sends, some(['body.a', 'body.b']));
    if (sends['body.a']) Object.assign(sends, some(['body.a.x', 'body.a.y']));
    const values: Record<string, number[]> = sends['query.page'] && next(3) ? { 'query.page': [next(3)] } : {};
    const reads = { status: test(), ...some(['body', 'body.a', 'body.a.x', 'body.a.*', 'body.b[].c', 'body.**']) };
    return {
      consumer: 'shop',
      operations: { 'GET /x': { test: test(), sends, omits: {}, values, responses: { 200: reads } } },
    };
  };
  return Array.from({ length: 1 + next(3) }, call).reduce(mergeUsage);
}

test('merging gives the same file in any order, and changes nothing when repeated', () => {
  const next = numbers(7);
  for (let round = 0; round < 500; round++) {
    const [a, b, c] = [randomUsage(next), randomUsage(next), randomUsage(next)];
    const expected = formatUsage(mergeUsage(mergeUsage(a, b), c));
    assert.equal(formatUsage(mergeUsage(a, mergeUsage(b, c))), expected);
    assert.equal(formatUsage(mergeUsage(c, mergeUsage(b, a))), expected);
    assert.equal(formatUsage(mergeUsage(JSON.parse(JSON.stringify(mergeUsage(mergeUsage(a, b), c))), b)), expected);
  }
});

test('a file read back and written again does not change', () => {
  const next = numbers(11);
  for (let round = 0; round < 100; round++) {
    const file = temporaryFile('usage.json');
    const usage = randomUsage(next);
    addToFile(file, usage);
    assert.equal(formatUsage(readUsage(file)), readFileSync(file, 'utf8'));
    addToFile(file, usage);
    assert.equal(readFileSync(file, 'utf8'), formatUsage(usage));
  }
});

test('processes that write at the same time do not lose what the others saw', async () => {
  const file = temporaryFile('usage.json');
  const script = `
    const { addToFile } = await import(${JSON.stringify(new URL('../src/usage.ts', import.meta.url).href)});
    const [worker] = process.argv.slice(1);
    for (let i = 0; i < 25; i++) {
      const reads = { ['body.f' + worker + '_' + i]: 'test' };
      const operation = { test: 'test', sends: {}, omits: {}, values: {}, responses: { 200: reads } };
      addToFile(${JSON.stringify(file)}, { consumer: 'shop', operations: { 'GET /x': operation } });
    }`;
  const workers = Array.from({ length: 8 }, (_, worker) =>
    spawn(process.execPath, ['--input-type=module', '-e', script, `${worker}`], { stdio: 'inherit' }),
  );
  const codes = await Promise.all(workers.map(async (worker) => (await once(worker, 'exit'))[0]));
  assert.deepEqual(new Set(codes), new Set([0]));
  assert.equal(Object.keys(readUsage(file).operations['GET /x']?.responses[200] ?? {}).length, 8 * 25);
  assert.ok(!existsSync(`${file}.lock`));
});

suite('a usage file is refused', () => {
  const refusal = (content: unknown) => {
    const file = temporaryFile('usage.json');
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return () => readUsage(file);
  };
  const operation = (calls: unknown) => ({ format: 1, consumer: 'shop', operations: { 'GET /x': calls } });
  const problems: [string, unknown, RegExp][] = [
    ['when it is not JSON', '{', /Cannot read .*usage\.json/],
    ['when it is in another format', { format: 2 }, /not a usage file in format 1/],
    ['when it has no consumer', { format: 1, operations: {} }, /needs "consumer"/],
    ['when an operation is incomplete', operation({ test: 'a' }), /GET \/x needs "test" and "responses"/],
    [
      'when a path is malformed',
      operation({ test: 'a', sends: { 'body..x': 'a' }, responses: {} }),
      /"body\.\.x" is not a path/,
    ],
    [
      'when a test is not text',
      operation({ test: 'a', responses: { 200: { body: 1 } } }),
      /response 200, "body" has an unexp/,
    ],
    [
      'when values are not a list',
      operation({ test: 'a', values: { body: 1 }, responses: {} }),
      /"values", "body" has an unexp/,
    ],
  ];
  for (const [name, content, message] of problems) test(name, () => assert.throws(refusal(content), message));

  test('when it belongs to another consumer', () => {
    const file = temporaryFile('usage.json');
    addToFile(file, { consumer: 'shop', operations: {} });
    assert.throws(() => addToFile(file, { consumer: 'courier', operations: {} }), /belongs to shop/);
    assert.ok(!existsSync(`${file}.lock`));
  });
});
