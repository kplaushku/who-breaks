import type { Spec } from './spec.ts';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
// biome-ignore lint/suspicious/noExplicitAny: a piece of the document as written, before anything has checked it
export type Raw = Record<string | symbol, any>;
export type Role = 'request' | 'response';

// internal keywords, as symbols to avoid clashes
export const MEDIA = Symbol('media types');
export const STYLE = Symbol('parameter style');

const ALL_TYPES = ['array', 'boolean', 'null', 'number', 'object', 'string'];
const LIMITS = [
  ...['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties'],
  ...['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties'],
  ...['pattern', 'format', 'multipleOf', 'uniqueItems', 'contentEncoding', 'contentMediaType'],
];
const BLOCKS = [
  ...['oneOf', 'anyOf', 'not', 'if', 'then', 'else', 'discriminator', 'content'],
  ...['dependentSchemas', 'dependentRequired', 'dependencies', 'patternProperties', 'propertyNames'],
  ...['prefixItems', 'contains', 'minContains', 'maxContains', 'contentSchema'],
  ...['unevaluatedProperties', 'unevaluatedItems'],
];

export const sameValue = (a: Json | undefined, b: Json | undefined, text = false): boolean =>
  text ? String(a) === String(b) : JSON.stringify(a) === JSON.stringify(b);

export const isWithin = (keyword: string, value: Json | undefined, limit: Json): boolean => {
  if (typeof value !== 'number' || typeof limit !== 'number' || keyword === 'multipleOf')
    return sameValue(value, limit);
  return /max/i.test(keyword) ? value <= limit : value >= limit;
};

/** A schema with $ref, allOf and nullable resolved. Children are created on demand. */
export class Schema {
  readonly id: string;
  readonly spec: Spec;
  /** Query and header values are text: 42 equals "42". */
  readonly text: boolean;
  readonly types: Set<string>;
  readonly values: Json[] | undefined;
  readonly default: Json | undefined;
  readonly limits = new Map<string, Json>();
  readonly required: Set<string>;
  readonly forbidden = new Set<string>();
  readonly blocks = new Map<string, Json[]>();
  readonly #parts: Raw[];
  readonly #role: Role;
  readonly #fields = new Map<string, (Raw | undefined)[]>();
  #properties: Map<string, Schema> | undefined;

  constructor(id: string, spec: Spec, included: Map<Raw, boolean>, role: Role, text: boolean) {
    this.id = id;
    this.spec = spec;
    this.text = text;
    this.#role = role;
    this.#parts = [...included.keys()];
    const constants = this.#parts.flatMap((part) => (part.const === undefined ? [] : [[part.const]]));
    const lists: Json[][] = [...this.#all('enum'), ...constants];
    const values = lists.length
      ? lists.reduce((a, b) => a.filter((one) => b.some((other) => sameValue(one, other))))
      : undefined;
    this.values = values?.filter((value) => value !== null);
    this.types = this.#readTypes(values);
    const opinions = [...included].flatMap(([part, isOrNull]) => (isOrNull ? [] : (spec.allowsNull(part) ?? [])));
    if (opinions.length && opinions.every(Boolean)) this.types.add('null');
    else if (opinions.length) this.types.delete('null');
    if (!this.types.size) this.types.add('nothing');
    this.default = this.#parts.find((part) => part.default !== undefined)?.default;
    this.required = new Set(this.#all('required').flat());
    this.#readFields();

    for (const keyword of [...LIMITS, STYLE]) {
      const isSaying = (value: Json) => value !== false && !(value === 0 && /^min[LIP]/.test(String(keyword)));
      const said = [...new Set(this.#all(keyword).filter(isSaying))].sort();
      if (said.length) this.limits.set(keyword === STYLE ? 'style' : String(keyword), said.length > 1 ? said : said[0]);
    }
    for (const keyword of BLOCKS) {
      const said = this.#parts.filter((part) => (part[keyword] ?? null) !== null && !spec.orNull(part, keyword));
      const write = (part: Raw) => (keyword === 'discriminator' ? spec.withSubtypes(part) : part[keyword]);
      if (said.length) this.blocks.set(keyword, said.map(write));
    }
  }

  get properties(): Map<string, Schema> {
    this.#properties ??= new Map([...this.#fields].map(([name, raws]) => [name, this.#child(raws)]));
    return this.#properties;
  }

  get items(): Schema {
    return this.#child(this.#all('items'));
  }

  get anything(): Schema {
    return this.#child([]);
  }

  get additional(): Schema | false | undefined {
    const raws = this.#all('additionalProperties');
    if (raws.includes(false)) return false;
    return raws.length ? this.#child(raws) : undefined;
  }

  get media(): Map<string, Schema> | undefined {
    const content: Record<string, Raw> | undefined = this.#parts.find((part) => part[MEDIA])?.[MEDIA];
    if (!content) return undefined;
    const read = ([type, media]: [string, Raw]): [string, Schema] => {
      const name = type.toLowerCase().replace(/\s*;\s*charset="?utf-8"?/, '');
      return [name, this.spec.schema([media?.schema], this.#role, !/json|\*/.test(name))];
    };
    return new Map(Object.entries(content).map(read));
  }

  #child(raws: (Raw | undefined)[]): Schema {
    return this.spec.schema(raws, this.#role, this.text);
  }

  // biome-ignore lint/suspicious/noExplicitAny: see Raw
  #all(keyword: string | symbol): any[] {
    return this.#parts.flatMap((part) => ((part[keyword] ?? null) === null ? [] : [part[keyword]]));
  }

  #readTypes(values: Json[] | undefined): Set<string> {
    const declared: string[][] = this.#all('type').map((type) => [type].flat());
    if (declared.length) return new Set(declared.reduce(commonTypes));
    const says = (keyword: string) => this.#all(keyword).length > 0;
    if (says('properties') || says('additionalProperties') || says('required')) return new Set(['object']);
    if (says('items')) return new Set(['array']);
    return new Set(values?.map((value) => (value === null ? 'null' : typeof value)) ?? ALL_TYPES);
  }

  #readFields(): void {
    // readOnly is never sent, writeOnly never received
    const hidden = this.#role === 'request' ? 'readOnly' : 'writeOnly';
    const listed = this.#all('properties');
    for (const name of new Set([...listed.flatMap(Object.keys), ...this.required])) {
      const others = this.#parts.filter(({ properties }) => properties?.[name] === undefined);
      const raws = [
        ...listed.map((group) => group[name]),
        ...others.map((part) => part.additionalProperties || undefined),
      ];
      const isHidden = raws.includes(false) || [...this.spec.expand(raws).keys()].some((part) => part[hidden] === true);
      if (isHidden) this.required.delete(name);
      else this.#fields.set(name, raws);
      if (others.length < this.#parts.length && others.some((part) => part.additionalProperties === false))
        this.forbidden.add(name);
    }
  }
}

const commonTypes = (a: string[], b: string[]): string[] =>
  a.flatMap((type) => {
    if (b.includes(type)) return [type];
    const isNumber = (one: string) => one === 'number' || one === 'integer';
    return isNumber(type) && b.some(isNumber) ? ['integer'] : [];
  });
