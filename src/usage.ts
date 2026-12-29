import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { type Json, operationKey } from './spec.ts';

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

const union = (a: Facts, b: Facts): Facts => {
  const all = { ...a };
  for (const [path, test] of Object.entries(b)) all[path] = first(all[path], test);
  return all;
};

/** Order-independent and idempotent, so test processes can share a file. */
export function mergeCalls(a: OperationUsage, b: OperationUsage): OperationUsage {
  const merged: OperationUsage = {
    test: first(a.test, b.test),
    sends: union(a.sends, b.sends),
    omits: union(a.omits, b.omits),
    values: {},
    responses: { ...a.responses },
  };
  for (const [status, reads] of Object.entries(b.responses)) {
    merged.responses[status] = union(merged.responses[status] ?? {}, reads);
  }
  for (const path of Object.keys(merged.sends)) {
    const senders = [a, b].filter((side) => path in side.sends);
    const values = senders.map((side) => side.values[path]);
    if (values.every((list) => list !== undefined)) merged.values[path] = distinct(values.flat());
    const [other] = [a, b].filter((side) => !(path in side.sends));
    const owner = parentOf(path);
    const test = owner in merged.sends && owner !== path ? other?.sends[owner] : other?.test;
    if (test !== undefined && !/(\[\]|\{\}|\*)$/.test(path)) merged.omits[path] = first(merged.omits[path], test);
  }
  return merged;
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
    if (inner.has(path)) return true;
    if (!path.endsWith('*') && `${parentOf(path)}.*` in reads) return true;
    return ancestorsOf(path).some((ancestor) => `${ancestor}.**` in reads && `${ancestor}.**` !== path);
  };
  return Object.fromEntries(Object.entries(reads).filter(([path]) => !isImplied(path)));
};

const sorted = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)));

export function formatUsage({ consumer, operations }: Usage): string {
  const entries = Object.entries(operations).map(([name, { test, sends, omits, values, responses }]) => {
    const statuses = Object.entries(responses).map(([status, reads]) => [status, sorted(withoutImplied(reads))]);
    const parts = { sends: sorted(sends), omits: sorted(omits), values: sorted(values) };
    const filled = Object.entries(parts).filter(([, facts]) => Object.keys(facts).length);
    return [name, { test, ...Object.fromEntries(filled), responses: Object.fromEntries(statuses) }];
  });
  return `${JSON.stringify({ format: FORMAT, consumer, operations: sorted(Object.fromEntries(entries)) }, null, 2)}\n`;
}

export function readUsage(file: string): Usage {
  const check = (condition: unknown, problem: string): void => {
    if (!condition) throw new UsageError(`${file}: ${problem}`);
  };
  const isRecord = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value);
  const checkPaths = (value: unknown, where: string, isValid: (entry: unknown) => boolean): void => {
    check(isRecord(value), `${where} should be an object`);
    for (const [path, entry] of Object.entries(value as object)) {
      check(isValid(entry), `${where}, "${path}" has an unexpected value`);
      steps(path);
    }
  };
  const isText = (value: unknown) => typeof value === 'string';

  let usage: Usage & { format: unknown };
  try {
    usage = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UsageError(`Cannot read ${file}: ${(error as Error).message}`);
  }
  check(usage?.format === FORMAT, `not a usage file in format ${FORMAT}; record it again with this version`);
  check(isText(usage.consumer) && isRecord(usage.operations), 'needs "consumer" and "operations"');
  const operations = Object.entries(usage.operations).map(([name, calls]): [string, OperationUsage] => {
    check(isRecord(calls) && isText(calls.test) && isRecord(calls.responses), `${name} needs "test" and "responses"`);
    const { test, sends = {}, omits = {}, values = {}, responses } = calls;
    checkPaths(sends, `${name}, "sends"`, isText);
    checkPaths(omits, `${name}, "omits"`, isText);
    checkPaths(values, `${name}, "values"`, Array.isArray);
    for (const [status, reads] of Object.entries(responses)) checkPaths(reads, `${name}, response ${status}`, isText);
    return [name, { test, sends, omits, values, responses }];
  });
  return { consumer: usage.consumer, operations: Object.fromEntries(operations) };
}

/** Merges into the file under a lock, test runners use several processes. */
export function addToFile(file: string, usage: Usage): void {
  mkdirSync(dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  takeLock(lock);
  try {
    const before = readIfPresent(file);
    const known = before === undefined ? undefined : readUsage(file);
    if (known && known.consumer !== usage.consumer) {
      throw new UsageError(`${file} belongs to ${known.consumer}: give ${usage.consumer} a file of its own`);
    }
    const after = formatUsage(known ? mergeUsage(known, usage) : usage);
    if (after === before) return;
    writeFileSync(`${file}.new`, after);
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

const readIfPresent = (file: string): string | undefined => {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
};
