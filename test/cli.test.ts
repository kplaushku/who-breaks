import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { suite, test } from 'node:test';
import type { Usage } from '../src/usage.ts';
import { formatUsage } from '../src/usage.ts';
import { documentFile, json, temporaryFile } from './support.ts';

const run = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [`${import.meta.dirname}/../src/cli.ts`, ...args], {
    encoding: 'utf8',
  });
  return { status, stdout, stderr };
};

const order = (properties: object) => ({
  openapi: '3.1.0',
  paths: { '/orders/{id}': { get: { responses: { 200: json({ type: 'object', properties }) } } } },
});
const before = documentFile(order({ total: { type: 'number' }, note: { type: 'string' }, state: { enum: ['open'] } }));
const after = documentFile(
  order({ total: { type: 'string' }, state: { enum: ['open', '`a|b` <b>'] }, gift: { type: 'boolean' } }),
);

const usageFile = (consumer: string, reads: Record<string, string>): string => {
  const calls = { test: 'a test', sends: {}, omits: {}, values: {}, responses: { 200: reads } };
  const usage: Usage = { consumer, operations: { 'GET /orders/{id}': calls } };
  const file = temporaryFile('usage.json');
  writeFileSync(file, formatUsage(usage));
  return file;
};
const shop = usageFile('shop', { 'body.total': 'order page > total' });
const shopToo = usageFile('shop', { 'body.state': '@smoke | state' });
const report = usageFile('report', { 'body.*': 'exports all' });

const check = (...args: string[]) => run('check', '--old', before, '--new', after, ...args);

test('lists who notices each change, and what nobody known notices', () => {
  const { status, stdout, stderr } = check('--usage', shop);
  assert.equal(stderr, '');
  assert.equal(status, 1);
  assert.equal(
    stdout,
    `3 breaking changes: 1 noticed by shop

Noticed
  GET /orders/{id}, response 200
    body.total changed type from number to string
      shop reads it in "order page > total"

Not noticed by any known consumer
  GET /orders/{id}, response 200
    body.note removed
    body.state can now be "\`a|b\` <b>"
`,
  );
});

test('puts the files of one consumer together', () => {
  const { stdout } = check('--usage', shop, '--usage', shopToo, '--usage', report, '--format', 'json');
  const { breaking, additions } = JSON.parse(stdout);
  const consumers = (findings: { path: string; consumers: { consumer: string }[] }[]) =>
    findings.map(({ path, consumers }) => [path, ...consumers.map(({ consumer }) => consumer)].join(' '));
  assert.deepEqual(consumers(breaking), ['body.total report shop', 'body.note report', 'body.state report shop']);
  assert.deepEqual(consumers(additions), ['body.gift report']);
});

test('writes Markdown in which names cannot mention people or add markup', () => {
  const { stdout } = check('--usage', shopToo, '--format', 'markdown');
  const row = `| \`GET /orders/{id}, response 200\` | \`body.state can now be "'a\\|b' <b>"\` | \`shop\` reads it in \`@smoke \\| state\` |`;
  assert.ok(stdout.split('\n').includes(row), stdout);
  assert.match(stdout, /^### 3 breaking changes: 1 noticed by `shop`$/m);
  assert.match(stdout, /<summary>2 breaking changes that no known consumer notices<\/summary>/);
});

suite('the exit code', () => {
  test('is 0 when no known consumer is hit', () => {
    const other = usageFile('courier', { status: 'a test' });
    const { status, stdout } = check('--usage', other);
    assert.equal(status, 0);
    assert.match(stdout, /^3 breaking changes: none noticed by a known consumer$/m);
    assert.equal(run('check', '--old', before, '--new', before, '--usage', shop).stdout, 'No breaking changes\n');
  });
  test('is 1 when the operation is public', () => {
    const { status, stdout } = check('--usage', usageFile('courier', { status: 'a' }), '--public', '/orders/**');
    assert.equal(status, 1);
    assert.match(stdout, /public: whoever calls it is not known/);
  });
  const mistakes: [string, string[], RegExp][] = [
    ['an unknown command', ['diff'], /the only command is "check"/],
    ['a missing option', ['check', '--old', before], /needs --old, --new and --usage/],
    ['an unknown option', ['check', '--olds', before], /Unknown option '--olds'/],
    [
      'an unknown format',
      ['check', '--old', before, '--new', after, '--usage', shop, '--format', 'xml'],
      /--format is one of text, markdown, json/,
    ],
    [
      'a pattern that matches no usage file',
      ['check', '--old', before, '--new', after, '--usage', 'nowhere/*.json'],
      /no usage file matches nowhere/,
    ],
    [
      'a missing document',
      ['check', '--old', 'gone.yaml', '--new', after, '--usage', shop],
      /Cannot read .*gone\.yaml/,
    ],
  ];
  for (const [name, args, message] of mistakes) {
    test(`is 2 for ${name}`, () => {
      const { status, stdout, stderr } = run(...args);
      assert.deepEqual([status, stdout], [2, '']);
      assert.match(stderr, message);
      assert.equal(stderr.trim().split('\n').length, 1, stderr);
    });
  }
});

test('exits with 2, not 1, when something unexpected goes wrong', () => {
  const malformed = documentFile({ openapi: '3.1.0', paths: { '/x': { get: { parameters: [{ in: 'header' }] } } } });
  const { status, stderr } = run('check', '--old', malformed, '--new', after, '--usage', shop);
  assert.equal(status, 2);
  assert.match(stderr, /^who-breaks could not finish\. If both documents are valid OpenAPI, this is a bug: TypeError/);
});

test('prints help and version', () => {
  assert.match(run('--help').stdout, /who-breaks check --old <file>/);
  assert.match(run('--version').stdout, /^\d+\.\d+\.\d+\n$/);
});
