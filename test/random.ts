import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import { check, type Report } from '../src/check.ts';
import { recordUsage } from '../src/index.ts';
import { Spec } from '../src/spec.ts';
import { readUsage } from '../src/usage.ts';
import { documentFile, json, temporaryFile } from './support.ts';

// biome-ignore lint/suspicious/noExplicitAny: random schemas and random data
type Any = any;

export class Random {
  #state: number;
  constructor(seed: number) {
    this.#state = seed;
  }
  below(limit: number): number {
    this.#state = (this.#state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(this.#state ^ (this.#state >>> 15), 1 | this.#state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
  }
  chance(percent: number): boolean {
    return this.below(100) < percent;
  }
  pick<T>(items: readonly T[]): T {
    return items[this.below(items.length)] as T;
  }
  some<T>(items: readonly T[], percent: number): T[] {
    return items.filter(() => this.chance(percent));
  }
}

const NAMES = ['a', 'b', 'c', 'title', 'length', 'constructor', 'then', 'x.y', '0', '*'];
const NEW_NAMES = NAMES.filter((name) => name !== 'constructor' && name !== 'then');
const WORDS = ['red', 'green', 'blue', 'grey'];
const COMPONENTS = ['One', 'Two'];

function randomSchema(random: Random, depth: number): Any {
  if (random.chance(10)) return { $ref: `#/components/schemas/${random.pick(COMPONENTS)}` };
  const kinds = [
    'string',
    'word',
    'integer',
    'number',
    'boolean',
    ...(depth > 0 ? ['object', 'object', 'object', 'array', 'array', 'allOf', 'oneOf', 'map'] : []),
  ];
  const schema = schemaOf(random, random.pick(kinds), depth);
  if (schema.type && random.chance(15)) schema.type = [schema.type, 'null'];
  if (random.chance(5)) return { anyOf: [schema, { type: 'null' }] };
  return schema;
}

function schemaOf(random: Random, kind: string, depth: number): Any {
  const fields = () => {
    const names = random.some(NAMES, 30);
    const properties = Object.fromEntries(names.map((name) => [name, randomSchema(random, depth - 1)]));
    return {
      type: 'object',
      properties,
      required: random.some(names, 60),
      ...(random.chance(10) && { additionalProperties: false }),
    };
  };
  switch (kind) {
    case 'word':
      return { enum: random.some(WORDS, 60).concat('black') };
    case 'string':
      return { type: 'string', ...(random.chance(30) && { maxLength: 3 + random.below(4) }) };
    case 'integer':
    case 'number':
      return {
        type: kind,
        ...(random.chance(30) && { minimum: random.below(3) }),
        ...(random.chance(20) && { exclusiveMaximum: 50 + random.below(9) }),
      };
    case 'boolean':
      return { type: 'boolean' };
    case 'array':
      return {
        type: 'array',
        items: randomSchema(random, depth - 1),
        ...(random.chance(20) && { maxItems: 2 + random.below(3) }),
      };
    case 'map':
      return { type: 'object', additionalProperties: randomSchema(random, depth - 1) };
    case 'allOf': {
      const parts = [fields(), fields()];
      for (const part of parts) delete part.additionalProperties;
      return { allOf: random.chance(30) ? [...parts, { $ref: '#/components/schemas/One' }] : parts };
    }
    case 'oneOf':
      return {
        oneOf: [
          { type: 'string', maxLength: 3 },
          { type: 'object', properties: { kind: { const: 'k' }, a: randomSchema(random, 0) }, required: ['kind'] },
        ],
      };
    default:
      return fields();
  }
}

function placesIn(holder: Any, key: string | number, found: [Any, string | number][] = []): [Any, string | number][] {
  const schema = holder[key];
  if (typeof schema !== 'object') return found;
  found.push([holder, key]);
  for (const name of Object.keys(schema.properties ?? {})) placesIn(schema.properties, name, found);
  for (const list of [schema.allOf, schema.oneOf, schema.anyOf])
    for (const index of (list ?? []).keys()) placesIn(list, index, found);
  if (schema.items) placesIn(schema, 'items', found);
  if (typeof schema.additionalProperties === 'object') placesIn(schema, 'additionalProperties', found);
  return found;
}

function change(random: Random, schemas: Any): void {
  const places = Object.keys(schemas).flatMap((name) => placesIn(schemas, name));
  const [holder, key] = random.pick(places);
  const schema = holder[key];
  const edits: (() => void)[] = [() => Object.assign(holder, { [key]: randomSchema(random, 1) })];
  const { properties, required } = schema;
  if (properties) {
    const known = Object.keys(properties);
    const name = random.pick(NEW_NAMES);
    edits.push(() => Object.assign(properties, { [name]: randomSchema(random, 1) }));
    edits.push(() =>
      Object.assign(schema, { additionalProperties: random.pick([undefined, false, { type: 'integer' }, true]) }),
    );
    if (known.length) {
      const gone = random.pick(known);
      const drop = () => Object.assign(schema, { required: required.filter((other: string) => other !== gone) });
      edits.push(drop, () => drop() && delete properties[gone]);
      edits.push(() => required.push(...known.filter((other) => !required.includes(other)).slice(0, 1)));
    }
  }
  if (schema.enum)
    edits.push(
      () => schema.enum.push(random.pick(['pink', 'gold'])),
      () => schema.enum.length > 1 && schema.enum.pop(),
    );
  if (typeof schema.type === 'string' && schema.type !== 'null') {
    edits.push(() => Object.assign(schema, { type: [schema.type, 'null'] }));
  }
  if (Array.isArray(schema.type)) edits.push(() => Object.assign(schema, { type: schema.type[0] }));
  if (schema.type === 'integer') edits.push(() => Object.assign(schema, { type: 'number' }));
  if (schema.type === 'number') edits.push(() => Object.assign(schema, { type: 'integer' }));
  for (const [limit, step] of [
    ['maxLength', 1],
    ['minimum', 1],
    ['maxItems', 1],
    ['exclusiveMaximum', 5],
  ] as const) {
    if (schema[limit] === undefined) continue;
    edits.push(
      () => Object.assign(schema, { [limit]: schema[limit] + random.pick([-step, step]) }),
      () => delete schema[limit],
    );
  }
  random.pick(edits)();
}

class Endless extends Error {}

function sample(random: Random, schema: Any, schemas: Any, depth = 4): Any {
  if (depth < -5) throw new Endless();
  if (schema === true || schema === undefined) return 'any';
  if (schema.$ref) return sample(random, schemas[schema.$ref.split('/').at(-1)], schemas, depth - 0.1);
  if (schema.allOf) return Object.assign({}, ...schema.allOf.map((part: Any) => sample(random, part, schemas, depth)));
  if (schema.oneOf) return sample(random, random.pick(schema.oneOf), schemas, depth);
  if (schema.anyOf) return sample(random, random.pick(schema.anyOf), schemas, depth);
  if (schema.const) return schema.const;
  if (schema.enum) return random.pick(schema.enum);
  const type = random.pick([schema.type].flat());
  if (type === 'null') return null;
  if (type === 'string') return 'x'.repeat(random.below((schema.maxLength ?? 6) + 1));
  if (type === 'boolean') return random.chance(50);
  if (type === 'integer') return (schema.minimum ?? 0) + random.below(40);
  if (type === 'number') return (schema.minimum ?? 0) + random.below(40) + random.pick([0, 0.5]);
  if (type === 'array') {
    const length = depth > 0 ? random.below((schema.maxItems ?? 3) + 1) : 0;
    return Array.from({ length }, () => sample(random, schema.items, schemas, depth - 1));
  }
  const { properties = {}, required = [], additionalProperties } = schema;
  const names = Object.keys(properties).filter((name) => required.includes(name) || (depth > 0 && random.chance(70)));
  const extra =
    typeof additionalProperties === 'object'
      ? random.some(['k1', 'k2', 'a'], 60).filter((name) => !(name in properties))
      : [];
  return Object.fromEntries([
    ...names.map((name) => [name, sample(random, properties[name], schemas, depth - 1)]),
    ...extra.map((name) => [name, sample(random, additionalProperties, schemas, depth - 1)]),
  ]);
}

function close(schema: Any, isBranch = false): Any {
  if (typeof schema !== 'object') return schema;
  const closed = { ...schema };
  if (schema.properties)
    closed.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, inner]) => [name, close(inner)]),
    );
  for (const keyword of ['items', 'additionalProperties'])
    if (schema[keyword]) closed[keyword] = close(schema[keyword]);
  for (const keyword of ['allOf', 'oneOf', 'anyOf'])
    if (schema[keyword]) closed[keyword] = schema[keyword].map((branch: Any) => close(branch, true));
  return isBranch ? closed : { ...closed, unevaluatedProperties: false };
}

function validator(schemas: Any): ValidateFunction {
  const ajv = new Ajv2020({ strict: false, logger: false, allErrors: true });
  const components = Object.fromEntries(COMPONENTS.map((name) => [name, close(schemas[name], true)]));
  return ajv.compile({ ...close(schemas.Body), components: { schemas: components } });
}

interface Nudge {
  at: string;
  isAboutFields: boolean;
}

function nudge(random: Random, value: Any, schemas: Any): { answer: Any; edit: Nudge } {
  const copy = { root: structuredClone(value) };
  const spots: { holder: Any; key: string | number; at: string }[] = [];
  const visit = (holder: Any, key: string | number, at: string): void => {
    spots.push({ holder, key, at });
    const inner = holder[key];
    if (typeof inner !== 'object' || inner === null) return;
    for (const name of Object.keys(inner))
      visit(inner, name, `${at}/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`);
  };
  visit(copy, 'root', '');
  const { holder, key, at } = random.pick(spots);
  const old = holder[key];
  const put = (fresh: Any) => (): Nudge => {
    holder[key] = fresh;
    return { at, isAboutFields: false };
  };
  const fresh = () => {
    const [from, name] = random.pick(Object.keys(schemas).flatMap((component) => placesIn(schemas, component)));
    return sample(random, from[name], schemas, 2);
  };
  const edits: (() => Nudge)[] = [put(null), put(fresh()), put(random.pick(['pink', 'gold', 'black', 'red', '']))];
  if (typeof old === 'number') edits.push(put(old + random.pick([0.5, -40, 40, 5])));
  if (typeof old === 'string') edits.push(put(`${old}xxxxxxx`.slice(0, 3 + random.below(8))));
  if (Array.isArray(old)) edits.push(put([...old, ...old, ...old].slice(0, 1 + random.below(6))));
  if (isRecord(old)) {
    const add = (): Nudge => {
      old[random.pick([...NEW_NAMES, 'k9'])] = fresh();
      return { at, isAboutFields: true };
    };
    edits.push(add, add);
  }
  if (key !== 'root' && isRecord(holder)) {
    const remove = (): Nudge => {
      delete holder[key];
      return { at: at.slice(0, at.lastIndexOf('/')), isAboutFields: true };
    };
    edits.push(remove, remove);
  }
  const edit = random.pick(edits)();
  return { answer: copy.root, edit };
}

const isWrongFor = ({ at, isAboutFields }: Nudge, value: Any, isAllowed: ValidateFunction): boolean =>
  !isAllowed(value) &&
  (isAllowed.errors ?? []).every(({ instancePath, keyword }) => {
    const isHere = at === instancePath || at.startsWith(`${instancePath}/`);
    const isField = /^(required|unevaluatedProperties|additionalProperties)$/.test(keyword);
    return isHere && (isField === isAboutFields || /^(oneOf|anyOf)$/.test(keyword));
  });

function withoutUndocumented(value: Any, isAllowed: ValidateFunction): Any {
  const copy = { root: structuredClone(value) };
  for (let round = 0; round < 50 && !isAllowed(copy.root); round++) {
    const errors = isAllowed.errors ?? [];
    const [problem] = errors;
    const isUndocumented = errors.every(({ keyword }) => /^(unevaluated|additional)Properties$/.test(keyword));
    if (!problem || !isUndocumented) return undefined;
    const at = problem.instancePath
      .split('/')
      .slice(1)
      .map((step) => step.replaceAll('~1', '/').replaceAll('~0', '~'));
    delete at.reduce((node, step) => node[step], copy.root)[
      problem.params.unevaluatedProperty ?? problem.params.additionalProperty
    ];
  }
  return isAllowed(copy.root) ? copy.root : undefined;
}

interface Consumer {
  source: string;
  run: (value: Any) => Any;
}

const isRecord = (value: Any): boolean => typeof value === 'object' && value !== null && !Array.isArray(value);

function randomConsumer(random: Random, depth: number): Consumer {
  const name = random.pick(NAMES);
  const next = depth > 0 ? randomConsumer(random, depth - 1) : { source: 'it', run: (value: Any) => value };
  const other = depth > 0 ? randomConsumer(random, depth - 1) : next;
  const get = `[${JSON.stringify(name)}]`;
  const consumers: Consumer[] = [
    { source: `(it?.${get} -> ${next.source})`, run: (it) => next.run(it?.[name]) },
    { source: `(it?.${get} -> ${next.source})`, run: (it) => next.run(it?.[name]) },
    { source: `(it?.${get} -> ${next.source})`, run: (it) => next.run(it?.[name]) },
    { source: `(it${get} -> ${next.source})`, run: (it) => next.run(it[name]) },
    { source: `(each -> ${next.source})`, run: (it) => (Array.isArray(it) ? it.map(next.run) : next.run(it)) },
    { source: `(each -> ${next.source})`, run: (it) => (Array.isArray(it) ? it.map(next.run) : next.run(it)) },
    { source: `(first -> ${next.source})`, run: (it) => (Array.isArray(it) ? next.run(it[0]) : 'none') },
    { source: `[${next.source}, ${other.source}]`, run: (it) => [next.run(it), other.run(it)] },
    {
      source: `(it?.${get} ? ${next.source} : ${other.source})`,
      run: (it) => (it?.[name] ? next.run(it) : other.run(it)),
    },
    { source: `(${get} in it)`, run: (it) => isRecord(it) && name in it },
    { source: `hasOwn(it, ${get})`, run: (it) => isRecord(it) && Object.hasOwn(it, name) },
    { source: 'typeof it', run: (it) => [typeof it, Array.isArray(it), it === null] },
    { source: 'it ? 1 : 0', run: (it) => (it ? 1 : 0) },
    { source: "it === 'black'", run: (it) => it === 'black' },
    { source: 'it.length', run: (it) => (Array.isArray(it) ? it.length : -1) },
    { source: 'keys(it)', run: (it) => (isRecord(it) ? Object.keys(it).sort() : -1) },
    { source: 'keys(it).length', run: (it) => (isRecord(it) ? Object.keys(it).length : -1) },
    {
      source: `(entries -> ${next.source})`,
      run: (it) => (isRecord(it) ? Object.entries(it).map(([key, value]) => [key, next.run(value)]) : -1),
    },
    { source: `({ ...it } -> ${next.source})`, run: (it) => next.run(isRecord(it) ? { ...it } : it) },
    {
      source: `({ ${get}: _, ...rest } -> ${next.source})`,
      run: (it) => {
        if (!isRecord(it)) return -1;
        const { [name]: _, ...rest } = it;
        return next.run(rest);
      },
    },
    {
      source: `for (key in it) ${next.source}`,
      run: (it) => {
        const seen: Any[] = [];
        if (isRecord(it)) for (const key in it) seen.push(key, next.run(it[key]));
        return seen;
      },
    },
    { source: 'JSON.stringify(it)', run: (it) => JSON.stringify(it) },
    { source: `(structuredClone(it) -> ${next.source})`, run: (it) => next.run(structuredClone({ it }).it) },
    { source: `(Object.freeze(it) -> ${next.source})`, run: (it) => next.run(Object.freeze(it)) },
    {
      source: `sum of ${get}`,
      run: (it) => (Array.isArray(it) ? it.reduce((sum, one) => sum + (Number(one?.[name]) || 0), 0) : -1),
    },
    {
      source: `filter by ${get}`,
      run: (it) => (Array.isArray(it) ? it.filter((one) => one?.[name] === 'black').length : -1),
    },
    {
      source: `sort by ${get}`,
      run: (it) => (Array.isArray(it) ? it.toSorted((a, b) => String(a?.[name]).localeCompare(String(b?.[name]))) : -1),
    },
    { source: `(it?.${get} ?? 'none')`, run: (it) => it?.[name] ?? 'none' },
    { source: 'String(it)', run: (it) => (typeof it === 'object' ? -1 : `${it}`) },
  ];
  return random.pick(consumers);
}

function observe({ run }: Consumer, value: Any): string {
  try {
    return JSON.stringify(run(value), (_, inner) => (inner === undefined ? '(undefined)' : inner)) ?? '(undefined)';
  } catch {
    return '(threw)';
  }
}

export interface Case {
  kind: 'response' | 'request';
  isHit: boolean;
  isPredicted: boolean;
  describe: () => string;
}

export async function randomCases(seed: number): Promise<Case[]> {
  try {
    return await tryCases(new Random(seed), seed);
  } catch (error) {
    if (error instanceof Endless || error instanceof RangeError) return [];
    throw error;
  }
}

async function tryCases(random: Random, seed: number): Promise<Case[]> {
  const before: Any = {
    Body: randomSchema(random, 3),
    One: schemaOf(random, 'object', 1),
    Two: randomSchema(random, 2),
  };
  if (before.Two.$ref) before.Two = { type: 'string' };
  const after = structuredClone(before);
  for (let changes = random.pick([1, 1, 1, 2]); changes > 0; changes--) change(random, after);
  if ([after.One, after.Two].some((schema) => schema.$ref)) return [];

  const [wasAllowed, isAllowed] = [validator(before), validator(after)];
  const [old, now] = [before, after].map(({ Body, One, Two }) =>
    documentFile({
      openapi: '3.1.0',
      paths: {
        '/things': {
          get: { responses: { 200: json(Body) } },
          post: { requestBody: json(Body, { required: true }), responses: { 200: {} } },
        },
      },
      components: { schemas: { One, Two } },
    }),
  ) as [string, string];
  const [oldSpec, newSpec] = [new Spec(old), new Spec(now)];

  const cases: Case[] = [];
  for (let round = 0; round < 6; round++) {
    const value = sample(random, before.Body, before);
    if (!wasAllowed(value)) continue;
    const found = random.chance(30) ? await request(value) : await response(value);
    if (found) cases.push(found);
  }
  return cases;

  async function response(value: Any): Promise<Case | undefined> {
    const answer = newAnswer(value);
    if (answer === undefined) return undefined;
    let consumer = randomConsumer(random, 4);
    const notices = () => observe(consumer, structuredClone(value)) !== observe(consumer, structuredClone(answer));
    for (let attempt = 0; attempt < 30 && !notices(); attempt++) consumer = randomConsumer(random, 4);
    const [expected, actual] = [value, answer].map((given) => observe(consumer, structuredClone(given)));
    const report = await predict(value, async (fetch) => {
      const recorded = observe(consumer, await (await fetch('http://x/things')).json());
      if (recorded !== expected) throw new Error(`recording changed ${expected} to ${recorded} (seed ${seed})`);
    });
    return {
      kind: 'response',
      isHit: actual !== expected,
      isPredicted: [...report.breaking, ...report.additions].some(({ hits }) => hits.length),
      describe: () => show({ consumer: consumer.source, value, answer, expected, actual, report }),
    };
  }

  function newAnswer(value: Any): Any {
    const kept = withoutUndocumented(value, isAllowed);
    if (kept === undefined || JSON.stringify(kept) !== JSON.stringify(value)) return kept;
    for (let attempt = 0; attempt < 60; attempt++) {
      const { answer, edit } = nudge(random, value, after);
      if (isAllowed(answer) && isWrongFor(edit, answer, wasAllowed)) return answer;
    }
    return undefined;
  }

  async function request(value: Any): Promise<Case> {
    const more = sample(random, before.Body, before);
    const sent = [value, ...(wasAllowed(more) ? [more] : [])];
    const report = await predict(value, async (fetch) => {
      for (const body of sent) await fetch('http://x/things', { method: 'POST', body: JSON.stringify(body) });
    });
    return {
      kind: 'request',
      isHit: sent.some((body) => !isAllowed(body)),
      isPredicted: report.breaking.some(({ hits }) => hits.length),
      describe: () => show({ sent, refused: sent.filter((body) => !isAllowed(body)), report }),
    };
  }

  async function predict(value: Any, use: (fetch: typeof globalThis.fetch) => Promise<unknown>): Promise<Report> {
    const out = temporaryFile('usage.json');
    await use(
      recordUsage(async () => Response.json(value), { consumer: 'random', spec: old, out, test: () => 'random' }),
    );
    return check(oldSpec, newSpec, [readUsage(out)], []);
  }

  function show({ report, ...details }: { report: Report; [detail: string]: unknown }): string {
    const found = [...report.breaking, ...report.additions].map(
      ({ side, path, detail, hits }) => `${side} ${path} ${detail} (${hits.length ? 'hit' : 'nobody'})`,
    );
    return [
      `seed ${seed}`,
      ...Object.entries({ before, after, ...details, found }).map(
        ([name, detail]) => `${name}: ${JSON.stringify(detail)}`,
      ),
    ].join('\n');
  }
}
