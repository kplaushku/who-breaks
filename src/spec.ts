import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse } from 'yaml';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
// biome-ignore lint/suspicious/noExplicitAny: a piece of the document as written, before anything has checked it
export type Raw = Record<string | symbol, any>;
type Role = 'request' | 'response';

export class SpecError extends Error {}

export interface Operation {
  name: string;
  path: string;
  pathParameters: string[];
  request: Schema;
  responses: Map<string, Schema>;
  security: Map<string, string[]>[];
  callbacks: Json;
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const ALL_TYPES = ['array', 'boolean', 'null', 'number', 'object', 'string'];

const MEDIA = Symbol('media types');
const STYLE = Symbol('parameter style');

const UPPER_LIMITS = ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties'];
const LOWER_LIMITS = ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties'];
const EXACT_LIMITS = ['pattern', 'format', 'multipleOf', 'uniqueItems', 'contentEncoding', 'contentMediaType', STYLE];

const BLOCKS = [
  ...['oneOf', 'anyOf', 'not', 'if', 'then', 'else', 'discriminator', 'content'],
  ...['dependentSchemas', 'dependentRequired', 'patternProperties', 'propertyNames', 'unevaluatedProperties'],
  ...['prefixItems', 'contains', 'minContains', 'maxContains', 'unevaluatedItems', 'contentSchema'],
];

const isObject = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);

export const sameValue = (a: Json, b: Json, text = false): boolean =>
  text ? String(a) === String(b) : JSON.stringify(a) === JSON.stringify(b);

export const isWithin = (keyword: string, value: Json | undefined, limit: Json): boolean => {
  if (value === undefined) return false;
  if (UPPER_LIMITS.includes(keyword)) return (value as number) <= (limit as number);
  if (LOWER_LIMITS.includes(keyword)) return (value as number) >= (limit as number);
  return sameValue(value, limit);
};

const nullableUnion = (branches: Raw[] = []): Raw | undefined => {
  const rest = branches.filter((branch) => branch.type !== 'null' && branch.const !== null);
  return rest.length === 1 && rest.length < branches.length ? rest[0] : undefined;
};

export class Schema {
  readonly id: string;
  readonly spec: Spec;
  readonly text: boolean;
  readonly types: Set<string>;
  readonly values: Json[] | undefined;
  readonly default: Json | undefined;
  readonly limits = new Map<string, Json>();
  readonly required: Set<string>;
  readonly blocks: [keyword: string, value: Json][] = [];
  readonly #parts: Raw[];
  readonly #role: Role;
  readonly #fields = new Map<string, Raw[]>();
  #properties: Map<string, Schema> | undefined;

  constructor(id: string, spec: Spec, parts: Raw[], role: Role, text: boolean) {
    this.id = id;
    this.spec = spec;
    this.text = text;
    this.#parts = parts;
    this.#role = role;
    const values = this.#readValues();
    this.types = this.#readTypes(values);
    this.values = values?.filter((value) => value !== null);
    this.default = this.#all('default')[0];
    this.required = new Set(this.#all('required').flat());
    this.#readFields();
    for (const part of parts) {
      this.#readLimits(part);
      for (const keyword of BLOCKS) {
        const value = part[keyword];
        if (value === undefined || (keyword.endsWith('Of') && nullableUnion(value))) continue;
        this.blocks.push([keyword, keyword === 'discriminator' ? spec.withSubtypes(part) : value]);
      }
    }
  }

  get properties(): Map<string, Schema> {
    this.#properties ??= new Map([...this.#fields].map(([name, raws]) => [name, this.#child(raws)]));
    return this.#properties;
  }

  get items(): Schema | undefined {
    const raws = this.#all('items');
    return raws.length ? this.#child(raws) : undefined;
  }

  get additional(): Schema | false | undefined {
    const raws = this.#all('additionalProperties');
    if (raws.includes(false)) return false;
    return raws.length ? this.#child(raws) : undefined;
  }

  get media(): Map<string, Schema> | undefined {
    const content: Raw | undefined = this.#parts.find((part) => part[MEDIA])?.[MEDIA];
    if (!content) return undefined;
    return new Map(
      Object.entries(content).map(([type, value]) => {
        const name = type.toLowerCase().replace(/\s*;\s*charset=[^;]*/, '');
        return [name, this.spec.schema([value?.schema], this.#role, !/json|\*/.test(name))];
      }),
    );
  }

  #child(raws: Raw[]): Schema {
    return this.spec.schema(raws, this.#role, this.text);
  }

  // biome-ignore lint/suspicious/noExplicitAny: see Raw
  #all(keyword: string): any[] {
    return this.#parts.flatMap((part) => (part[keyword] === undefined ? [] : [part[keyword]]));
  }

  #readFields(): void {
    // readOnly is never sent, writeOnly never received
    const hidden = this.#role === 'request' ? 'readOnly' : 'writeOnly';
    for (const [name, raw] of this.#all('properties').flatMap((group) => Object.entries<Raw>(group))) {
      const raws = [...(this.#fields.get(name) ?? []), raw];
      this.#fields.set(name, raws);
    }
    for (const [name, raws] of this.#fields) {
      const isHidden = this.spec.expand(raws).some((part) => part[hidden] === true);
      if (!isHidden && !raws.some((raw: unknown) => raw === false)) continue;
      this.#fields.delete(name);
      this.required.delete(name);
    }
  }

  #readValues(): Json[] | undefined {
    const lists: Json[][] = [...this.#all('enum'), ...this.#all('const').map((value) => [value])];
    if (!lists.length) return undefined;
    return lists.reduce((a, b) => a.filter((value) => b.some((other) => sameValue(value, other, this.text))));
  }

  #readTypes(values: Json[] | undefined): Set<string> {
    const declared: string[][] = this.#all('type').map((type) => [type].flat());
    const types = new Set(declared.length ? declared.reduce(commonTypes) : this.#inferTypes(values));
    const nullable = this.#parts.some(
      (part) => part.nullable === true || nullableUnion(part.anyOf) || nullableUnion(part.oneOf),
    );
    return nullable ? types.add('null') : types;
  }

  #inferTypes(values: Json[] | undefined): string[] {
    const says = (keyword: string) => this.#all(keyword).length > 0;
    if (says('properties') || says('additionalProperties') || says('required')) return ['object'];
    if (says('items')) return ['array'];
    if (!values) return ALL_TYPES;
    return values.map((value) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value));
  }

  #readLimits(part: Raw): void {
    const own = { ...part };
    // normalize the exclusive bounds of OpenAPI 3.0
    for (const bound of ['minimum', 'maximum']) {
      const exclusive = `exclusive${bound === 'minimum' ? 'Minimum' : 'Maximum'}`;
      if (own[exclusive] !== true) continue;
      own[exclusive] = own[bound];
      delete own[bound];
    }
    const tighten = (keyword: string, pick: (...numbers: number[]) => number) => {
      const saysNothing = own[keyword] === 0 && /^min[LIP]/.test(keyword);
      if (typeof own[keyword] !== 'number' || saysNothing) return;
      this.limits.set(keyword, pick(own[keyword], (this.limits.get(keyword) as number) ?? own[keyword]));
    };
    for (const keyword of UPPER_LIMITS) tighten(keyword, Math.min);
    for (const keyword of LOWER_LIMITS) tighten(keyword, Math.max);
    for (const keyword of EXACT_LIMITS) {
      if (own[keyword] === undefined || own[keyword] === false) continue;
      const name = typeof keyword === 'symbol' ? 'style' : keyword;
      const other = this.limits.get(name);
      const both = other === undefined || sameValue(other, own[keyword]) ? own[keyword] : [other, own[keyword]].sort();
      this.limits.set(name, both);
    }
  }
}

const commonTypes = (a: string[], b: string[]): string[] =>
  a.flatMap((type) => {
    if (b.includes(type)) return [type];
    const integer = (type === 'number' && b.includes('integer')) || (type === 'integer' && b.includes('number'));
    return integer ? ['integer'] : [];
  });

export class Spec {
  readonly file: string;
  /** Keyed without parameter names: GET /orders/{} */
  readonly operations = new Map<string, Operation>();
  readonly webhooks: Json;
  readonly #root: Raw;
  readonly #files = new Map<string, Raw>();
  readonly #ids = new WeakMap<object, number>();
  readonly #schemas = new Map<string, Schema>();
  readonly #basePaths: string[];
  #nextId = 0;

  constructor(file: string) {
    this.file = file;
    this.#root = this.#read(resolve(file));
    const version = String(this.#root.openapi ?? (this.#root.swagger ? `Swagger ${this.#root.swagger}` : 'no version'));
    if (!/^3\.[01](\.|$)/.test(version)) {
      throw new SpecError(`${file}: only OpenAPI 3.0 and 3.1 are supported, and this document says ${version}`);
    }
    for (const [path, raw] of Object.entries<Raw>(this.#root.paths ?? {})) {
      const item = this.deref(raw);
      for (const method of METHODS) {
        if (item[method]) this.operations.set(operationKey(`${method} ${path}`), this.#operation(method, path, item));
      }
    }
    if (!this.operations.size) throw new SpecError(`${file} describes no operations`);
    this.webhooks = this.#root.webhooks;
    const servers: Raw[] = this.#root.servers ?? [];
    this.#basePaths = [...servers.map(basePath), ''].sort((a, b) => b.length - a.length);
  }

  find(method: string, pathname: string): Operation | undefined {
    const candidates = [...this.operations.values()]
      .filter(({ name }) => name.startsWith(`${method.toUpperCase()} `))
      .sort((a, b) => a.pathParameters.length - b.pathParameters.length || b.path.length - a.path.length);
    for (const base of this.#basePaths) {
      if (!pathname.startsWith(base)) continue;
      const match = candidates.find(({ path }) => pathPattern(path).test(pathname.slice(base.length) || '/'));
      if (match) return match;
    }
    return undefined;
  }

  schema(raws: (Raw | undefined)[], role: Role, text: boolean): Schema {
    const parts = this.expand(raws);
    const id = `${role} ${text ? 'text' : 'json'} ${parts.map((part) => this.#id(part)).sort()}`;
    const schema = this.#schemas.get(id) ?? new Schema(id, this, parts, role, text);
    this.#schemas.set(id, schema);
    return schema;
  }

  deref(node: Raw): Raw {
    let target = node;
    for (let hops = 0; typeof target?.$ref === 'string'; hops++) {
      if (hops > 100) throw new SpecError(`${this.file}: $ref ${target.$ref} only leads back to itself`);
      target = this.#follow(target.$ref);
    }
    return target;
  }

  /** All schemas that apply through $ref, allOf and "or null". */
  expand(raws: unknown[]): Raw[] {
    const refStandsAlone = String(this.#root.openapi).startsWith('3.0');
    const found = new Set<Raw>();
    const visit = (raw: unknown): void => {
      if (!isObject(raw) || found.has(raw)) return;
      found.add(raw);
      const unsupported = ['$dynamicRef', '$recursiveRef'].find((keyword) => raw[keyword]);
      if (unsupported) throw new SpecError(`${this.file}: ${unsupported} is not supported`);
      if (typeof raw.$ref === 'string') visit(this.#follow(raw.$ref));
      if (typeof raw.$ref === 'string' && refStandsAlone) return;
      for (const included of [...(raw.allOf ?? []), nullableUnion(raw.anyOf), nullableUnion(raw.oneOf)])
        visit(included);
    };
    raws.forEach(visit);
    // OpenAPI 3.0 ignores siblings of $ref, 3.1 applies them.
    const says = [...found].filter(
      (raw) => typeof raw.$ref !== 'string' || (!refStandsAlone && Object.keys(raw).length > 1),
    );
    if (found.size && !says.length) throw new SpecError(`${this.file}: a $ref only leads back to itself`);
    return says;
  }

  withSubtypes(part: Raw): Json {
    const all: Raw[] = Object.values(this.#root.components?.schemas ?? {});
    const extendsPart = (raw: Raw) => raw.allOf?.some((base: Raw) => this.deref(base) === part);
    return { mapping: part.discriminator, subtypes: all.filter(extendsPart) as Json[] };
  }

  #operation(method: string, path: string, item: Raw): Operation {
    const raw: Raw = item[method];
    const pathParameters = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1] as string);
    const places: Raw = { path: group(), query: group(), header: group(), cookie: group() };
    for (const written of [...(item.parameters ?? []), ...(raw.parameters ?? [])]) {
      const parameter = this.deref(written);
      const { in: place, name, content } = parameter;
      if (place === 'header' && /^(accept|content-type|authorization)$/i.test(name)) continue;
      if (!places[place]) throw new SpecError(`${this.file}: parameters in ${place} are not supported (${name})`);
      const key = place === 'path' ? `${pathParameters.indexOf(name)}` : place === 'header' ? name.toLowerCase() : name;
      const style = parameter.style ?? (place === 'query' || place === 'cookie' ? 'form' : 'simple');
      const exploded = parameter.explode ?? style === 'form';
      const schema = { allOf: [parameter.schema], [STYLE]: exploded ? `${style}, exploded` : style, content };
      put(places[place], key, schema, parameter.required);
    }
    const request = group();
    for (const [place, properties] of Object.entries(places)) put(request, place, properties, true);
    const body = this.deref(raw.requestBody);
    if (Object.keys(body?.content ?? {}).length) put(request, 'body', { [MEDIA]: body?.content }, body?.required);
    return {
      name: `${method.toUpperCase()} ${path}`,
      path,
      pathParameters,
      request: this.schema([request], 'request', true),
      responses: new Map(
        Object.entries<Raw>(raw.responses ?? {}).map(([status, response]) => [
          status.toLowerCase() === 'default' ? 'default' : status.toUpperCase(),
          this.#response(this.deref(response)),
        ]),
      ),
      security: this.#security(raw.security ?? this.#root.security ?? []),
      callbacks: raw.callbacks,
    };
  }

  #response({ headers = {}, content = {} }: Raw): Schema {
    const header = group();
    for (const [name, written] of Object.entries<Raw>(headers)) {
      const { schema, required } = this.deref(written);
      put(header, name.toLowerCase(), { allOf: [schema] }, required);
    }
    const message = group();
    put(message, 'header', header, true);
    if (Object.keys(content).length) put(message, 'body', { [MEDIA]: content }, true);
    return this.schema([message], 'response', true);
  }

  #security(requirements: Raw[]): Map<string, string[]>[] {
    const describe = (name: string): string => {
      const { type, scheme, in: place, name: field } = this.deref(this.#root.components?.securitySchemes?.[name]) ?? {};
      return [type ?? name, scheme?.toLowerCase(), place, field].filter(Boolean).join(' ');
    };
    const alternatives = requirements.map(
      (needed) => new Map(Object.entries<string[]>(needed).map(([name, scopes]) => [describe(name), scopes])),
    );
    return alternatives.length ? alternatives : [new Map()];
  }

  #read(file: string): Raw {
    const known = this.#files.get(file);
    if (known) return known;
    let root: unknown;
    try {
      root = parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new SpecError(`Cannot read ${file}: ${(error as Error).message}`);
    }
    if (!isObject(root)) throw new SpecError(`${file} is not an OpenAPI document`);
    this.#files.set(file, root);
    makeRefsAbsolute(root, file);
    return root;
  }

  #follow(ref: string): Raw {
    const [file = '', pointer = ''] = ref.split('#');
    if (IS_URL.test(file)) throw new SpecError(`$ref ${ref}: only files on this disk are followed`);
    if (pointer && !pointer.startsWith('/')) throw new SpecError(`$ref ${ref}: anchors are not supported`);
    const steps = pointer.split('/').slice(1);
    const names = steps.map((step) => decodeURIComponent(step).replaceAll('~1', '/').replaceAll('~0', '~'));
    const node = names.reduce<Raw | undefined>((at, name) => at?.[name], this.#read(file));
    if (node === undefined) throw new SpecError(`$ref ${ref} points to nothing`);
    return node;
  }

  #id(part: Raw): number {
    const id = this.#ids.get(part) ?? this.#nextId++;
    this.#ids.set(part, id);
    return id;
  }
}

export const responseKey = (responses: Map<string, Schema>, status: string): string | undefined =>
  [status, `${status[0]}XX`, 'default'].find((key) => responses.has(key));

export const mediaFor = (media: Map<string, Schema>, type: string): Schema | undefined => {
  const covers = (range: string, name: string) =>
    range.endsWith('*') && name.startsWith(range.replace(/(\*\/)?\*$/, ''));
  const names = [type, ...media.keys()];
  const match = names.find((name) => media.has(name) && (name === type || covers(name, type) || covers(type, name)));
  return match === undefined ? undefined : media.get(match);
};

export const operationKey = (name: string): string => {
  const [method = '', path = ''] = name.split(' ');
  return `${method.toUpperCase()} ${path.replaceAll(/\{[^}]+\}/g, '{}')}`;
};

const IS_URL = /^[a-z][a-z+.-]+:/i;

const group = (): Raw => ({ type: 'object', properties: {}, required: [] });

const put = (target: Raw, name: string, raw: Raw, required = false): void => {
  target.properties[name] = raw;
  if (required) target.required.push(name);
};

const basePath = ({ url = '', variables = {} }: Raw): string => {
  const filled = url.replaceAll(/\{([^}]+)\}/g, (_: string, name: string) => variables[name]?.default ?? '');
  return new URL(filled, 'http://localhost').pathname.replace(/\/$/, '');
};

const pathPattern = (path: string): RegExp => {
  const literals = path.split(/\{[^}]+\}/).map((literal) => encodeURI(literal).replace(/[.*+?^$()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${literals.join('[^/]+')}$`);
};

const makeRefsAbsolute = (node: unknown, file: string): void => {
  if (typeof node !== 'object' || node === null) return;
  if (isObject(node) && typeof node.$ref === 'string' && !IS_URL.test(node.$ref)) {
    const [target, pointer = ''] = node.$ref.split('#');
    node.$ref = `${target ? resolve(dirname(file), target) : file}#${pointer}`;
  }
  for (const child of Object.values(node)) makeRefsAbsolute(child, file);
};
