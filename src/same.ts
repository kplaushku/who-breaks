import type { Spec } from './spec.ts';

const NOTES = /^(description|title|summary|examples?|deprecated|externalDocs|xml|\$comment|x-.*)$/;
const MAPS = /^(properties|patternProperties|dependentSchemas|dependentRequired|dependencies|mapping|\$defs)$/;

interface Pair {
  isSame: boolean;
  usedBy: Pair[];
}

/** Deep comparison through $ref, ignoring descriptions. Results are cached per pair. */
export function sameness(before: Spec, after: Spec): (a: unknown, b: unknown) => boolean {
  const known = new Map<unknown, Map<unknown, Pair>>();

  return (a, b) => {
    const root: Pair = { isSame: true, usedBy: [] };
    const different: Pair[] = [];
    const open = [{ a, b, isMap: false, parent: root }];
    for (let next = open.pop(); next; next = open.pop()) {
      const { isMap, parent } = next;
      const old = before.deref(next.a, true);
      const now = after.deref(next.b, true);
      if (typeof old !== 'object' || typeof now !== 'object' || old === null || now === null) {
        if (old !== now) different.push(parent);
        continue;
      }
      const seen = known.get(old)?.get(now);
      const pair = seen ?? { isSame: true, usedBy: [] };
      pair.usedBy.push(parent);
      if (seen?.isSame === false) different.push(parent);
      if (seen) continue;
      known.set(old, (known.get(old) ?? new Map()).set(now, pair));
      for (const key of new Set([...Object.keys(old), ...Object.keys(now)])) {
        if (!isMap && NOTES.test(key)) continue;
        const [left, right] = [old, now].map((node) => {
          const value = (node as Record<string, unknown>)[key];
          return key === '$ref' && !isMap && typeof value === 'string' ? { $ref: value } : value;
        });
        open.push({ a: left, b: right, isMap: !isMap && MAPS.test(key), parent: pair });
      }
    }
    for (let pair = different.pop(); pair; pair = different.pop()) {
      if (pair.isSame) different.push(...pair.usedBy);
      pair.isSame = false;
    }
    return root.isSame;
  };
}
