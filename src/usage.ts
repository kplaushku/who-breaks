import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Json } from './schema.ts';
import { operationKey } from './spec.ts';

/** Path to the name of a test that saw it. */
export type Facts = Record<string, string>;

export interface OperationUsage {
  test: string;
  /** Inputs sent. */
  sends: Facts;
  /** Inputs that some calls leave out. */
  omits: Facts;
  /** Enum values sent. */
  values: Record<string, Json[]>;
  /** Paths read, by status. */
  responses: Record<string, Facts>;
}

export interface Usage {
  consumer: string;
  operations: Record<string, OperationUsage>;
}

export class UsageError extends Error {}

const FORMAT = 1;

// body.items[].price, body.rates{}, body.customer.*, body.**
const STEP = /\[\]|\{\}|\["(?:[^"\\]|\\.)*"\]|\.\*\*?$|\.?[\w$-]+/y;

export const field = (path: string, name: string): string =>
  /^[\w$-]+$/.test(name) ? `${path}.${name}` : `${path}[${JSON.stringify(name)}]`;

export const steps = (path: string): string[] => {
  const found: string[] = [];
  STEP.lastIndex = 0;
  while (STEP.lastIndex < path.length) {
    const [step] = STEP.exec(path) ?? [];
    if (step === undefined) throw new UsageError(`"${path}" is not a path such as body.items[].price`);
    if (step.startsWith('["')) found.push(`.${JSON.parse(step.slice(1, -1))}`);
    else found.push(step.startsWith('.*') ? step.slice(1) : step);
  }
  return found;
};

export const parentOf = (path: string): string => path.replace(/(\.[\w$*-]+|\[\]|\{\}|\["(?:[^"\\]|\\.)*"\])$/, '');

const ancestorsOf = (path: string): string[] => {
  const parent = parentOf(path);
  return parent === path ? [] : [parent, ...ancestorsOf(parent)];
};

const first = (a: string | undefined, b: string): string => (a === undefined || b < a ? b : a);

export const union = (a: Facts, b: Facts): Facts => {
  const all = { ...a };
  for (const [path, test] of Object.entries(b)) all[path] = first(all[path], test);
  return all;
};

/** Order-independent and idempotent, so test processes can share a file. */
export function mergeCalls(a: OperationUsage, b: OperationUsage): OperationUsage {
  const sends = union(a.sends, b.sends);
  const omits = union(a.omits, b.omits);
  const values: Record<string, Json[]> = {};
  const responses = { ...a.responses };
  for (const [status, reads] of Object.entries(b.responses)) responses[status] = union(responses[status] ?? {}, reads);
  for (const path of Object.keys(sends)) {
    const lists = [a, b].filter((side) => path in side.sends).map((side) => side.values[path]);
    if (lists.every((list) => list !== undefined)) values[path] = distinct(lists.flat());
    const [other] = [a, b].filter((side) => !(path in side.sends));
    const owner = parentOf(path);
    const test = owner in sends && owner !== path ? other?.sends[owner] : other?.test;
    if (test !== undefined && !/(\[\]|\{\}|\*)$/.test(path)) omits[path] = first(omits[path], test);
  }
  return { test: first(a.test, b.test), sends, omits, values, responses };
}

const distinct = (values: Json[]): Json[] =>
  [...new Set(values.map((value) => JSON.stringify(value)))].sort().map((text) => JSON.parse(text));

export function mergeUsage(a: Usage, b: Usage): Usage {
  const operations = { ...a.operations };
  for (const [name, calls] of Object.entries(b.operations)) {
    const known = operations[name];
    operations[name] = known ? mergeCalls(known, calls) : calls;
  }
  return { consumer: a.consumer, operations };
}

export const callsTo = (key: string, { operations }: Usage): OperationUsage | undefined => {
  const calls = Object.entries(operations).filter(([name]) => operationKey(name) === key);
  return calls.length ? calls.map(([, call]) => call).reduce(mergeCalls) : undefined;
};

const withoutImplied = (reads: Facts): Facts => {
  const inner = new Set(Object.keys(reads).flatMap(ancestorsOf));
  const isImplied = (path: string): boolean => {
    if (inner.has(path) || (!path.endsWith('*') && `${parentOf(path)}.*` in reads)) return true;
    return ancestorsOf(path).some((ancestor) => `${ancestor}.**` in reads && `${ancestor}.**` !== path);
  };
  return Object.fromEntries(Object.entries(reads).filter(([path]) => !isImplied(path)));
};

const sorted = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)));

export function formatUsage({ consumer, operations }: Usage): string {
  const plain = Object.entries(operations).map(([name, { test, responses, ...facts }]) => {
    const filled = Object.entries(facts).filter(([, found]) => Object.keys(found).length);
    const inputs = filled.map(([kind, found]) => [kind, sorted<unknown>(found)]);
    const statuses = Object.entries(responses).map(([status, reads]) => [status, sorted(withoutImplied(reads))]);
    return [name, { test, ...Object.fromEntries(inputs), responses: Object.fromEntries(statuses) }];
  });
  return `${JSON.stringify({ format: FORMAT, consumer, operations: sorted(Object.fromEntries(plain)) }, null, 2)}\n`;
}

const isText = (value: unknown): boolean => typeof value === 'string';
const isRecord = (value: unknown): boolean => typeof value === 'object' && value !== null && !Array.isArray(value);

export function readUsage(file: string): Usage {
  const refuse = (problem: string): never => {
    throw new UsageError(`${file}: ${problem}`);
  };
  // biome-ignore lint/suspicious/noExplicitAny: checked below
  let found: any;
  try {
    found = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UsageError(`Cannot read ${file}: ${(error as Error).message}`);
  }
  if (found?.format !== FORMAT) refuse(`not a usage file in format ${FORMAT}; record it again with this version`);
  if (!isText(found.consumer) || !isRecord(found.operations)) refuse('needs "consumer" and "operations"');
  // biome-ignore lint/suspicious/noExplicitAny: see above
  const paths = (value: any, where: string, isValid = isText) => {
    if (!isRecord(value)) refuse(`${where} should be an object`);
    for (const [path, entry] of Object.entries(value)) {
      if (!isValid(entry)) refuse(`${where}, "${path}" has an unexpected value`);
      steps(path);
    }
    return value;
  };
  for (const [name, calls] of Object.entries<OperationUsage>(found.operations)) {
    if (!isText(calls?.test) || !isRecord(calls.responses)) refuse(`${name} needs "test" and "responses"`);
    calls.sends = paths(calls.sends ?? {}, `${name}, "sends"`);
    calls.omits = paths(calls.omits ?? {}, `${name}, "omits"`);
    calls.values = paths(calls.values ?? {}, `${name}, "values"`, Array.isArray);
    for (const [status, reads] of Object.entries(calls.responses)) paths(reads, `${name}, response ${status}`);
  }
  return { consumer: found.consumer, operations: found.operations };
}

/** Merges into the file under a lock, test runners use several processes. */
export function addToFile(file: string, usage: Usage): void {
  mkdirSync(dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  takeLock(lock);
  try {
    const known = existsSync(file) ? readUsage(file) : usage;
    if (known.consumer !== usage.consumer) {
      throw new UsageError(`${file} belongs to ${known.consumer}: give ${usage.consumer} a file of its own`);
    }
    const text = formatUsage(mergeUsage(known, usage));
    if (existsSync(file) && readFileSync(file, 'utf8') === text) return;
    writeFileSync(`${file}.new`, text);
    renameSync(`${file}.new`, file);
  } finally {
    rmdirSync(lock);
  }
}

function takeLock(lock: string): void {
  // no clock, tests often mock it
  for (let attempt = 0; attempt < 2000; attempt++) {
    try {
      mkdirSync(lock);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  throw new UsageError(`${lock} has been there for 10 seconds: delete it if no other test is running`);
}
