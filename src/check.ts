import { type Change, compareSpecs, covers, isSame } from './compare.ts';
import { operationKey, type Spec, sameValue } from './spec.ts';
import { callsTo, type Facts, parentOf, steps, type Usage, UsageError } from './usage.ts';

export interface Hit {
  consumer: string;
  how: string;
  test: string;
}

export interface Finding extends Change {
  hits: Hit[];
  isPublic: boolean;
}

export interface Report {
  breaking: Finding[];
  additions: Finding[];
  notes: string[];
}

export function check(before: Spec, after: Spec, usages: Usage[], publicPaths: string[]): Report {
  for (const { consumer, operations } of usages) {
    if (Object.keys(operations).some((name) => before.operations.has(operationKey(name)))) continue;
    // otherwise the wrong document would look like a change without impact
    throw new UsageError(
      `nothing that ${consumer} calls is in ${before.file}: is that the document it was recorded with, and does the ` +
        'path start in the same place?',
    );
  }
  const isPublic = publicPaths.map(globPattern);
  const findings = compareSpecs(before, after, usages).map((change) => ({
    ...change,
    hits: usages.flatMap((usage) => hitOn(change, usage) ?? []),
    isPublic: isPublic.some((pattern) => pattern.test(change.operation.path)),
  }));
  return {
    breaking: findings.filter(({ kind }) => kind !== 'added'),
    additions: findings.filter(({ kind, hits }) => kind === 'added' && hits.length),
    notes: [...unknownCalls(before, usages), ...notCompared(before, after)],
  };
}

export const isFailure = ({ breaking }: Report): boolean =>
  breaking.some(({ hits, isPublic }) => hits.length || isPublic);

function hitOn({ operation, side, path, kind, values }: Change, usage: Usage): Hit | undefined {
  const calls = callsTo(operationKey(operation.name), usage);
  if (!calls) return undefined;
  const hit = (how: string, test: string): Hit => ({ consumer: usage.consumer, how, test });

  if (side !== 'request' && path === '' && kind === 'added') return hit('calls it', calls.test);
  if (side !== 'request') {
    const seen = Object.entries(calls.responses).filter(([status]) => covers(operation, side, status));
    const tests = seen.map(([, reads]) => (path === '' ? (reads.status ?? calls.test) : findUse(reads, path)));
    const test = tests.find((found) => found !== undefined);
    return test === undefined ? undefined : hit(path === '' ? 'gets it' : 'reads it', test);
  }
  if (path === '' || path.startsWith('path.')) return hit('calls it', calls.test);
  if (kind === 'required' || kind === 'default') {
    const owner = parentOf(path);
    const isTop = owner === path || /^(query|header|cookie)$/.test(owner);
    const chance = isTop ? calls.test : findUse(calls.sends, owner);
    const leftOut = calls.omits[path];
    if (chance === undefined || (path in calls.sends && leftOut === undefined)) return undefined;
    return hit('leaves it out', leftOut ?? chance);
  }
  const test = findUse(calls.sends, path);
  const sent = calls.values[path];
  const isSpared = values && sent && !sent.some((value) => values.some((gone) => sameValue(value, gone, true)));
  return test === undefined || isSpared ? undefined : hit('sends it', test);
}

const findUse = (facts: Facts, changed: string): string | undefined =>
  Object.entries(facts).find(([path]) => touches(steps(path), steps(changed)))?.[1];

/** A wildcard covers everything below it. */
function touches(used: string[], changed: string[]): boolean {
  for (const [index, step] of changed.entries()) {
    const own = used[index];
    if (own === '**') return true;
    if (own === '*') return index === changed.length - 1;
    const isSameStep = own === step || (own === '{}' && step.startsWith('.'));
    if (!isSameStep) return false;
  }
  return true;
}

const unknownCalls = (before: Spec, usages: Usage[]): string[] =>
  usages.flatMap(({ consumer, operations }) =>
    Object.keys(operations)
      .filter((name) => !before.operations.has(operationKey(name)))
      .map((name) => `${consumer} calls ${name}, which ${before.file} does not describe`),
  );

function notCompared(before: Spec, after: Spec): string[] {
  const notes = isSame(before.webhooks, after.webhooks, [before, after]) ? [] : ['webhooks changed'];
  for (const [key, { name, callbacks }] of before.operations) {
    const now = after.operations.get(key);
    if (now && !isSame(callbacks, now.callbacks, [before, after])) notes.push(`the callbacks of ${name} changed`);
  }
  return notes.map((note) => `${note}: what an API calls is not compared`);
}

const globPattern = (glob: string): RegExp => {
  const parts = glob.split(/(\*\*?)/).map((part) => {
    if (part.startsWith('*')) return part === '**' ? '.*' : '[^/]*';
    return part.replace(/[.+?^$(){}|[\]\\]/g, '\\$&');
  });
  return new RegExp(`^${parts.join('')}$`);
};
