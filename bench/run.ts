/** Usage: npm run bench -- [--count 100] [--seed 1] [--list] [--oasdiff] */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import { check, type Report } from '../src/check.ts';
import { recordUsage } from '../src/index.ts';
import { Spec } from '../src/spec.ts';
import { readUsage } from '../src/usage.ts';
import * as finance from './consumers/finance.ts';
import * as storefront from './consumers/storefront.ts';
import * as warehouse from './consumers/warehouse.ts';
import { mutationsOf, shuffled } from './mutate.ts';
import { reportedByOasdiff } from './oasdiff.ts';
import { type Any, startServer } from './server.ts';

const { values } = parseArgs({
  options: {
    count: { type: 'string' },
    seed: { type: 'string', default: '1' },
    list: { type: 'boolean' },
    oasdiff: { type: 'boolean' },
  },
});

const API = join(import.meta.dirname, 'api.yaml');
const CONSUMERS = { finance, storefront, warehouse };
const NAMES = Object.keys(CONSUMERS) as (keyof typeof CONSUMERS)[];

const started = performance.now();
const folder = mkdtempSync(join(tmpdir(), 'who-breaks-bench-'));
const server = await startServer();
const toServer: typeof fetch = (input, init) =>
  fetch(String(input).replace('https://api.tea.example/v1', server.url), init);

async function run(consumer: keyof typeof CONSUMERS, fetchFor = (_test: string) => toServer): Promise<string> {
  const results: unknown[] = [];
  for (const [test, use] of Object.entries(CONSUMERS[consumer].scenarios)) {
    results.push([test, await use(fetchFor(test)).catch((error: Error) => `${error.name}: ${error.message}`)]);
  }
  server.check();
  return JSON.stringify(results);
}

const plain = (document: Any): Any =>
  JSON.parse(JSON.stringify(document, (key, value) => (key === 'x-mock' ? undefined : value)));

const api = parse(readFileSync(API, 'utf8'));
server.serve(api);
const normal = Object.fromEntries(await Promise.all(NAMES.map(async (name) => [name, await run(name)])));
for (const consumer of NAMES) {
  const out = join(folder, `${consumer}.json`);
  const recorded = await run(consumer, (name) => recordUsage(toServer, { consumer, spec: API, out, test: () => name }));
  if (recorded !== normal[consumer]) throw new Error(`${consumer} behaves differently while it is recorded`);
}
const usages = NAMES.map((name) => readUsage(join(folder, `${name}.json`)));
const before = new Spec(API);

interface Outcome {
  title: string;
  document: Any;
  report: Report;
  broken: string[];
  named: string[];
}

const possible = mutationsOf(api);
const outcomes: Outcome[] = [];
const chosen = shuffled(possible, Number(values.seed)).slice(0, Number(values.count ?? possible.length));
for (const { title, document } of chosen) {
  const file = join(folder, 'changed.json');
  writeFileSync(file, JSON.stringify(plain(document)));
  const report = check(before, new Spec(file), usages, []);
  const hits = [...report.breaking, ...report.additions].flatMap((finding) => finding.hits);
  const named = NAMES.filter((name) => hits.some(({ consumer }) => consumer === name));
  server.serve(document);
  const broken: string[] = [];
  for (const name of NAMES) if ((await run(name)) !== normal[name]) broken.push(name);
  outcomes.push({ title, document, report, broken, named });
}
server.close();
rmSync(folder, { recursive: true });

const isBreaking = ({ report }: Outcome) => report.breaking.length > 0;
const isNoticed = ({ broken }: Outcome) => broken.length > 0;
const isStopped = ({ report }: Outcome) => report.breaking.some(({ hits }) => hits.length);
const count = (...tests: ((outcome: Outcome) => boolean)[]) =>
  outcomes.filter((one) => tests.every((test) => test(one))).length;
const share = (part: number, whole: number) => `${part} (${((100 * part) / whole).toFixed(0)}%)`;
const not = (test: (outcome: Outcome) => boolean) => (outcome: Outcome) => !test(outcome);

if (values.list) {
  for (const { title, broken, named } of outcomes)
    console.log([broken.join() || '-', named.join() || '-', title].join('\t'));
}

const pairs = outcomes.flatMap(({ broken, named }) =>
  NAMES.map((name) => [named.includes(name), broken.includes(name)]),
);
const cell = (isNamed: boolean, isBroken: boolean) =>
  String(pairs.filter(([named, broken]) => named === isNamed && broken === isBroken).length).padStart(13);
console.log(`
${outcomes.length} of ${possible.length} possible changes to an API with ${before.operations.size} operations, each with ${NAMES.length} consumers

                                     behaves      behaves
                                 differently     the same
who-breaks names the consumer  ${cell(true, true)}${cell(true, false)}
who-breaks does not            ${cell(false, true)}${cell(false, false)}

A diff that does not know the consumers calls ${count(isBreaking)} changes breaking.
  After ${share(count(isBreaking, not(isNoticed)), count(isBreaking))} of them no consumer behaves differently.
  who-breaks lets ${share(count(isBreaking, not(isStopped)), count(isBreaking))} of them pass.
It lets ${count(not(isBreaking))} changes pass.
  After ${count(not(isBreaking), isNoticed)} of them a consumer behaves differently.`);

if (values.oasdiff) {
  const documents = outcomes.map(({ document }) => plain(document));
  const answers = reportedByOasdiff(plain(api), documents);
  const reported = new Set(outcomes.filter((_, index) => answers[index]));
  const isReported = (outcome: Outcome) => reported.has(outcome);
  console.log(`
oasdiff breaking reports ${count(isReported)} changes.
  After ${share(count(isReported, not(isNoticed)), count(isReported))} of them no consumer behaves differently.
It does not report ${count(not(isReported))} changes.
  After ${count(not(isReported), isNoticed)} of them a consumer behaves differently.`);
}
console.log(`\n${((performance.now() - started) / 1000).toFixed(0)} s`);

const missed = outcomes.filter(({ broken, named }) => broken.some((name) => !named.includes(name)));
for (const { title, broken, named } of missed) console.log(`MISSED: ${title} (breaks ${broken}, named ${named})`);
if (missed.length) process.exitCode = 1;
