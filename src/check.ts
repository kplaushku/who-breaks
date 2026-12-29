import { type Change, compareSpecs, covers } from './compare.ts';
import { sameness } from './same.ts';
import { sameValue } from './schema.ts';
import { operationKey, type Spec } from './spec.ts';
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
  const notes = notCompared(before, after);
  for (const { consumer, operations } of usages) {
    const unknown = Object.keys(operations).filter((name) => !before.operations.has(operationKey(name)));
    if (unknown.length === Object.keys(operations).length) {
      // otherwise the wrong document would look like a change without impact
      throw new UsageError(
        `nothing that ${consumer} calls is in ${before.file}: is that the document it was recorded with, and does the ` +
          'path start in the same place?',
      );
    }
    notes.push(...unknown.map((name) => `${consumer} calls ${name}, which ${before.file} does not describe`));
  }
  const patterns = publicPaths.map(globPattern);
  const findings = compareSpecs(before, after, usages).map((change) => ({
    ...change,
    hits: usages.flatMap((usage) => hitOn(change, usage) ?? []),
    isPublic: patterns.some((pattern) => pattern.test(change.operation.path)),
  }));
  const breaking = findings.filter(({ kind }) => kind !== 'added');
  return { breaking, additions: findings.filter(({ kind, hits }) => kind === 'added' && hits.length), notes };
}

export const isFailure = ({ breaking }: Report): boolean =>
  breaking.some(({ hits, isPublic }) => hits.length || isPublic);

function hitOn({ operation, side, path, kind, values }: Change, usage: Usage): Hit | undefined {
  const calls = callsTo(operationKey(operation.name), usage);
  if (!calls) return undefined;
  const hit = (how: string, test: string | undefined) =>
    test === undefined ? undefined : { consumer: usage.consumer, how, test };

  if (side !== 'request') {
    if (path === '' && kind === 'added') return hit('calls it', calls.test);
    const seen = Object.entries(calls.responses).filter(([status]) => covers(operation, side, status));
    if (path === '') return seen[0] && hit('gets it', seen[0][1].status ?? calls.test);
    return hit(
      'reads it',
      seen.map(([, reads]) => findUse(reads, path)).find((test) => test !== undefined),
    );
  }
  if (path === '' || path.startsWith('path.')) return hit('calls it', calls.test);
  if (kind === 'required' || kind === 'default') {
    const owner = parentOf(path);
    const isTop = owner === path || /^(query|header|cookie)$/.test(owner);
    const chance = isTop ? calls.test : findUse(calls.sends, owner);
    const leftOut = calls.omits[path];
    const isAlwaysSent = path in calls.sends && leftOut === undefined;
    return chance === undefined || isAlwaysSent ? undefined : hit('leaves it out', leftOut ?? chance);
  }
  const sent = calls.values[path];
  const isSpared = values && sent && !sent.some((value) => values.some((gone) => sameValue(value, gone, true)));
  return isSpared ? undefined : hit('sends it', findUse(calls.sends, path));
}

const findUse = (facts: Facts, changed: string): string | undefined =>
  Object.entries(facts).find(([path]) => touches(steps(path), steps(changed)))?.[1];

/** A wildcard covers everything below it. */
function touches(used: string[], changed: string[]): boolean {
  for (const [index, step] of changed.entries()) {
    const own = used[index];
    if (own === '**') return true;
    if (own === '*') return index === changed.length - 1;
    if (own !== step && !(own === '{}' && step.startsWith('.'))) return false;
  }
  return true;
}

function notCompared(before: Spec, after: Spec): string[] {
  const isSame = sameness(before, after);
  const notes = isSame(before.webhooks, after.webhooks) ? [] : ['webhooks changed'];
  for (const [key, { name, callbacks }] of before.operations) {
    const now = after.operations.get(key);
    if (now && !isSame(callbacks, now.callbacks)) notes.push(`the callbacks of ${name} changed`);
  }
  return notes.map((note) => `${note}, and are not compared`);
}

const globPattern = (glob: string): RegExp => {
  const quoted = glob.replace(/[.+?^$(){}|[\]\\]/g, '\\$&');
  return new RegExp(`^${quoted.replace(/\*\*?/g, (stars) => (stars === '*' ? '[^/]*' : '.*'))}$`);
};
