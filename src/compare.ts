import {
  isWithin,
  type Json,
  mediaFor,
  type Operation,
  responseKey,
  type Schema,
  type Spec,
  sameValue,
} from './spec.ts';
import { callsTo, field, steps, type Usage } from './usage.ts';

export type Kind =
  | 'removed'
  | 'added'
  | 'required'
  | 'optional'
  | 'nullable'
  | 'type'
  | 'values'
  | 'limit'
  | 'default'
  | 'media type'
  | 'credentials'
  | 'block';

interface Gap {
  path: string;
  kind: Kind;
  detail: string;
  values?: Json[] | undefined;
}

export interface Change extends Gap {
  operation: Operation;
  side: string;
}

interface Used extends Map<string, Used> {}

interface Place {
  path: string;
  isRequest: boolean;
  used: Used[];
  visited: Set<string>;
}

/** Changes between two documents that a consumer could notice. */
export function compareSpecs(before: Spec, after: Spec, usages: Usage[]): Change[] {
  const changes = new Map<string, Change>();
  for (const [key, operation] of before.operations) {
    const add = (side: string, gaps: Iterable<Gap>): void => {
      for (const gap of gaps) {
        const path = gap.path.replace(/^path\.(\d+)/, (_, index) =>
          field('path', operation.pathParameters[index] ?? ''),
        );
        changes.set([key, side, path, gap.kind, gap.detail].join('\n'), { ...gap, path, operation, side });
      }
    };
    const now = after.operations.get(key);
    if (!now) {
      add('request', [{ path: '', kind: 'removed', detail: 'operation removed' }]);
      continue;
    }
    if (!operation.security.every((held) => now.security.some((needed) => suffices(held, needed)))) {
      add('request', [{ path: '', kind: 'credentials', detail: 'needs other credentials' }]);
    }
    const calls = usages.flatMap((usage) => callsTo(key, usage) ?? []);
    const sent = calls.flatMap(({ sends }) => Object.keys(sends));
    add('request', compare(operation.request, now.request, true, sent));
    for (const status of new Set([...operation.responses.keys(), ...now.responses.keys()])) {
      const old = operation.responses.get(responseKey(operation.responses, status) ?? '');
      const current = now.responses.get(responseKey(now.responses, status) ?? '');
      if (!old) {
        if (/^[23]/.test(status)) add(status, [{ path: '', kind: 'added', detail: 'response added' }]);
        continue;
      }
      if (!current) {
        add(status, [{ path: '', kind: 'removed', detail: 'response removed' }]);
        continue;
      }
      const read = calls.flatMap(({ responses }) =>
        Object.entries(responses).flatMap(([seen, reads]) =>
          covers(operation, status, seen) ? Object.keys(reads) : [],
        ),
      );
      add(status, compare(old, current, false, read));
    }
  }
  return [...changes.values()];
}

export const covers = ({ responses }: Operation, status: string, seen: string): boolean =>
  status === seen || status === responseKey(responses, seen);

const suffices = (held: Map<string, string[]>, needed: Map<string, string[]>): boolean =>
  [...needed].every(
    ([credential, scopes]) => scopes.every((scope) => held.get(credential)?.includes(scope)) && held.has(credential),
  );

const compare = (old: Schema, now: Schema, isRequest: boolean, paths: string[]): Iterable<Gap> => {
  const used: Used = new Map();
  for (const path of paths) {
    let at = used;
    for (const step of steps(path)) {
      const next: Used = at.get(step) ?? new Map();
      at.set(step, next);
      at = next;
    }
  }
  return gaps(old, now, { path: '', isRequest, used: [used], visited: new Set() });
};

/** A gap is anything one side may send and the other does not expect. */
function* gaps(old: Schema, now: Schema, place: Place): Generator<Gap> {
  const { path, isRequest, used } = place;
  const pair = `${old.id} | ${now.id}`;
  if (place.visited.has(pair) && !used.length) return;
  // with a wildcard every occurrence counts, not only the first
  const visited = used.some((node) => node.has('**')) ? new Set<string>() : place.visited;
  visited.add(pair);
  const here = { ...place, visited };

  if (old.media) {
    for (const [type, schema] of old.media) {
      const current = now.media && mediaFor(now.media, type);
      if (current) yield* gaps(schema, current, here);
      else
        yield { path, kind: 'media type', detail: `${isRequest ? 'no longer accepted' : 'no longer sent'} as ${type}` };
    }
    return;
  }

  const [sent, accepted] = isRequest ? [old, now] : [now, old];
  const unexpected = [...sent.types].filter((type) => !acceptsType(accepted, type));
  if (unexpected.join() === 'null') {
    yield { path, kind: 'nullable', detail: isRequest ? 'can no longer be null' : 'can now be null' };
  } else if (unexpected.length) {
    yield { path, kind: 'type', detail: `changed type from ${typeNames(old)} to ${typeNames(now)}` };
    return;
  }

  if (accepted.values) {
    const known = accepted.values;
    const values = sent.values?.filter((value) => !known.some((other) => sameValue(value, other, accepted.text)));
    if (!values) {
      const list = known.map((value) => JSON.stringify(value)).join(', ');
      yield {
        path,
        kind: 'values',
        detail: isRequest ? `is now limited to ${list}` : `is no longer limited to ${list}`,
      };
    } else if (values.length) {
      const list = values.map((value) => JSON.stringify(value)).join(', ');
      yield { path, kind: 'values', values, detail: isRequest ? `no longer accepts ${list}` : `can now be ${list}` };
    }
  }

  for (const [keyword, limit] of accepted.limits) {
    if (isWithin(keyword, sent.limits.get(keyword), limit)) continue;
    const [from, to] = [old, now].map((schema) => JSON.stringify(schema.limits.get(keyword)) ?? 'nothing');
    yield { path, kind: 'limit', detail: `changed ${keyword} from ${from} to ${to}` };
  }

  for (const keyword of new Set([...old.blocks, ...now.blocks].map(([name]) => name))) {
    const [a, b] = [old, now].map(({ blocks }) =>
      blocks.filter(([name]) => name === keyword).map(([, value]) => value),
    );
    if (!isSame(a, b, [old.spec, now.spec])) yield { path, kind: 'block', detail: `changed inside ${keyword}` };
  }

  if (sent.types.has('array')) yield* gaps(old.items, now.items, into(here, '[]'));
  if (sent.types.has('object') || !accepted.types.has('object')) yield* fieldGaps(old, now, here);
}

function* fieldGaps(old: Schema, now: Schema, place: Place): Generator<Gap> {
  const { isRequest, used } = place;
  const usedNames = used.flatMap((node) => [...node.keys()].filter((step) => step.startsWith('.')));
  const names = new Set([
    ...old.properties.keys(),
    ...now.properties.keys(),
    ...usedNames.map((step) => step.slice(1)),
  ]);
  for (const name of names) {
    const inside = into(place, `.${name}`, name);
    const { path } = inside;
    const before = old.properties.get(name);
    const after = now.properties.get(name);
    if (!after) {
      if (before) yield { path, kind: 'removed', detail: 'removed' };
      else yield* unlistedGaps(old, now, inside);
      continue;
    }
    const known = before ?? (old.additional || undefined);
    const isRequired = now.required.has(name);
    const wasRequired = old.required.has(name);
    if (isRequest && isRequired && !wasRequired) {
      yield { path, kind: 'required', detail: before ? 'is now required' : 'is new and required' };
    }
    if (!known && (!isRequest || inside.used.length)) yield { path, kind: 'added', detail: 'added' };
    if (!isRequest && wasRequired && !isRequired) yield { path, kind: 'optional', detail: 'can now be missing' };
    if (
      isRequest &&
      !isRequired &&
      before?.default !== undefined &&
      !sameValue(before.default, after.default ?? null)
    ) {
      const [from, to] = [before, after].map((schema) => JSON.stringify(schema.default) ?? 'nothing');
      yield { path, kind: 'default', detail: `changed default from ${from} to ${to}` };
    }
    if (now.forbidden.has(name) !== old.forbidden.has(name)) {
      if (now.forbidden.has(name)) yield { path, kind: 'removed', detail: 'forbidden by another branch of allOf' };
      else if (!isRequest) yield { path, kind: 'added', detail: 'no longer forbidden by another branch of allOf' };
    }
    if (known) yield* gaps(known, after, inside);
  }
  if (old.additional !== undefined || now.additional !== undefined) yield* unlistedGaps(old, now, into(place, '{}'));
}

function* unlistedGaps(old: Schema, now: Schema, place: Place): Generator<Gap> {
  const { path, isRequest } = place;
  const before = old.additional ?? (isRequest ? old.anything : false);
  const after = now.additional ?? now.anything;
  if (before && after) yield* gaps(before, after, place);
  else if (before) yield { path, kind: 'removed', detail: isRequest ? 'no longer accepted' : 'no longer sent' };
  else if (after && !isRequest && (now.additional || old.additional === false)) {
    yield { path, kind: 'added', detail: 'can now be there' };
  }
}

const into = (place: Place, step: string, name?: string): Place => {
  const isTop = place.path === '';
  const path = name === undefined ? place.path + step : isTop ? name : field(place.path, name);
  const used = place.used.flatMap((node) => {
    const next = [node.get(isTop ? (name ?? step) : step), name === undefined ? undefined : node.get('{}')];
    return [...next, node.has('*') ? (new Map() as Used) : undefined].filter((found) => found !== undefined);
  });
  return { ...place, path, used };
};

const acceptsType = ({ types, text }: Schema, type: string): boolean =>
  types.has(type) ||
  (type === 'integer' && types.has('number')) ||
  // any number is a valid string in a URL
  (text && (type === 'null' || (types.has('string') && /^(integer|number|boolean)$/.test(type))));

const typeNames = ({ types }: Schema): string =>
  types.size > 5 ? 'anything' : [...types].sort().join(' or ') || 'nothing';

const NOTES = /^(description|title|summary|examples?|deprecated|externalDocs|xml|\$comment|x-.*)$/;
const MAPS = /^(properties|patternProperties|dependentSchemas|dependentRequired|dependencies|mapping|\$defs)$/;

export function isSame(
  a: unknown,
  b: unknown,
  specs: [Spec, Spec],
  seen = new Map<unknown, unknown[]>(),
  isMap = false,
): boolean {
  const old = specs[0].deref(a, true);
  const now = specs[1].deref(b, true);
  if (typeof old !== 'object' || typeof now !== 'object' || old === null || now === null) return old === now;
  if (seen.get(old)?.includes(now)) return true;
  seen.set(old, [...(seen.get(old) ?? []), now]);
  return [...new Set([...Object.keys(old), ...Object.keys(now)])].every((key) => {
    if (!isMap && NOTES.test(key)) return true;
    const [left, right] = [old, now].map((node) => {
      const value = (node as Record<string, unknown>)[key];
      return key === '$ref' && !isMap && typeof value === 'string' ? { $ref: value } : value;
    });
    return isSame(left, right, specs, seen, !isMap && MAPS.test(key));
  });
}
