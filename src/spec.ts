import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse } from 'yaml';
import { type Json, MEDIA, type Raw, type Role, Schema, STYLE } from './schema.ts';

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

const NOTHING: Raw = { enum: [] };

export class Spec {
  readonly file: string;
  /** Keyed without parameter names: GET /orders/{} */
  readonly operations = new Map<string, Operation>();
  readonly webhooks: Json;
  readonly #root: Raw;
  readonly #files = new Map<string, Raw>();
  readonly #ids = new Map<Raw, number>();
  readonly #schemas = new Map<string, Schema>();
  readonly #basePaths: string[];
  /** OpenAPI 3.0 ignores siblings of $ref, 3.1 applies them. */
  readonly #refStandsAlone: boolean;

  constructor(file: string) {
    this.file = file;
    this.#root = this.#read(resolve(file));
    const { openapi, swagger, paths, servers, webhooks } = this.#root;
    const version = String(openapi ?? (swagger ? `Swagger ${swagger}` : 'no version'));
    if (!/^3\.[01](\.|$)/.test(version)) {
      throw new SpecError(`${file}: only OpenAPI 3.0 and 3.1 are supported, and this document says ${version}`);
    }
    this.#refStandsAlone = version.startsWith('3.0');
    this.#basePaths = [...(servers ?? []).map(basePath), ''].sort((a, b) => b.length - a.length);
    this.webhooks = webhooks;
    for (const [path, raw] of Object.entries<Raw>(paths ?? {})) {
      const item = this.deref(raw);
      for (const method of METHODS) {
        if (item[method]) this.operations.set(operationKey(`${method} ${path}`), this.#operation(method, path, item));
      }
    }
    if (!this.operations.size) throw new SpecError(`${file} describes no operations`);
  }

  find(method: string, pathname: string): Operation | undefined {
    const candidates = [...this.operations.values()]
      .filter(({ name }) => name.startsWith(`${method} `))
      .sort((a, b) => a.pathParameters.length - b.pathParameters.length || b.path.length - a.path.length);
    const matches = this.#basePaths
      .filter((base) => pathname.startsWith(base))
      .map((base) => candidates.find(({ path }) => pathPattern(path).test(pathname.slice(base.length) || '/')));
    return matches.find((match) => match);
  }

  schema(raws: (Raw | undefined)[], role: Role, text: boolean): Schema {
    const parts = this.expand(raws);
    const idOf = (part: Raw) => {
      if (!this.#ids.has(part)) this.#ids.set(part, this.#ids.size);
      return this.#ids.get(part);
    };
    const ids = [...parts].map(([part, isOrNull]) => `${idOf(part)}${isOrNull ? '?' : ''}`);
    const id = `${role} ${text ? 'text' : 'json'} ${ids.sort()}`;
    const schema = this.#schemas.get(id) ?? new Schema(id, this, parts, role, text);
    this.#schemas.set(id, schema);
    return schema;
  }

  deref<T>(node: T, isSchema = false): T {
    let target = node as Raw;
    for (let hops = 0; typeof target?.$ref === 'string'; hops++) {
      if (isSchema && !this.#isBareRef(target)) break;
      if (hops > 100) throw new SpecError(`${this.file}: $ref ${target.$ref} only leads back to itself`);
      target = this.#follow(target.$ref);
    }
    return target as T;
  }

  /** All schemas that apply through $ref, allOf and "or null". */
  expand(raws: unknown[]): Map<Raw, boolean> {
    const found = new Map<Raw, boolean>();
    const visit = (written: unknown, isOrNull: boolean): void => {
      const raw = (written === false ? NOTHING : written) as Raw;
      if (!raw || typeof raw !== 'object' || found.get(raw) === false || found.get(raw) === isOrNull) return;
      found.set(raw, isOrNull);
      const unsupported = ['$dynamicRef', '$recursiveRef'].find((keyword) => raw[keyword]);
      if (unsupported) throw new SpecError(`${this.file}: ${unsupported} is not supported`);
      if (typeof raw.$ref === 'string') visit(this.#follow(raw.$ref), isOrNull);
      if (typeof raw.$ref === 'string' && this.#refStandsAlone) return;
      for (const branch of raw.allOf ?? []) visit(branch, isOrNull || raw.nullable === true);
      for (const keyword of ['anyOf', 'oneOf']) visit(this.orNull(raw, keyword), true);
    };
    for (const raw of raws) visit(raw, false);
    const says = new Map([...found].filter(([raw]) => !this.#isBareRef(raw)));
    if (found.size && !says.size) throw new SpecError(`${this.file}: a $ref only leads back to itself`);
    return says;
  }

  allowsNull(raw: Raw): boolean | undefined {
    if (raw.nullable === true || this.orNull(raw, 'anyOf') || this.orNull(raw, 'oneOf')) return true;
    return raw.type === undefined ? undefined : [raw.type].flat().includes('null');
  }

  orNull(raw: Raw, keyword: string): Raw | undefined {
    if (keyword !== 'anyOf' && keyword !== 'oneOf') return undefined;
    const branches: Raw[] = raw[keyword] ?? [];
    const [other, ...more] = branches.filter((branch) => branch.type !== 'null' && branch.const !== null);
    if (!other || more.length || branches.length === 1) return undefined;
    // null would match both branches, so oneOf rejects it
    return keyword === 'oneOf' && this.allowsNull(this.deref(other, true)) ? undefined : other;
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
    for (const index of pathParameters.keys()) put(places.path, `${index}`, { [STYLE]: 'simple' }, true);
    for (const written of [...(item.parameters ?? []), ...(raw.parameters ?? [])]) {
      const { in: place, name, schema, content, required, style: said, explode } = this.deref<Raw>(written);
      if (place === 'header' && /^(accept|content-type|authorization)$/i.test(name)) continue;
      if (!places[place]) throw new SpecError(`${this.file}: parameters in ${place} are not supported (${name})`);
      const key = place === 'path' ? `${pathParameters.indexOf(name)}` : place === 'header' ? name.toLowerCase() : name;
      const style = said ?? (place === 'query' || place === 'cookie' ? 'form' : 'simple');
      const isExploded = explode ?? style === 'form';
      put(
        places[place],
        key,
        { allOf: [schema], [STYLE]: isExploded ? `${style}, exploded` : style, content },
        required,
      );
    }
    const request = group();
    for (const [place, properties] of Object.entries(places)) put(request, place, properties, true);
    const body = this.deref(raw.requestBody);
    if (body) put(request, 'body', { [MEDIA]: body.content ?? {} }, body.required);
    const responses = Object.entries<Raw>(raw.responses ?? {}).map(([status, response]): [string, Schema] => [
      status.replace(/xx$/, 'XX'),
      this.#response(this.deref(response)),
    ]);
    return {
      name: `${method.toUpperCase()} ${path}`,
      path,
      pathParameters,
      request: this.schema([request], 'request', true),
      responses: new Map(responses),
      security: this.#security(raw.security ?? this.#root.security ?? []),
      callbacks: raw.callbacks,
    };
  }

  #response({ headers, content }: Raw): Schema {
    const header = group();
    for (const [name, written] of Object.entries<Raw>(headers ?? {})) {
      const { schema, required } = this.deref(written);
      put(header, name.toLowerCase(), { allOf: [schema] }, required);
    }
    const message = group();
    put(message, 'header', header, true);
    if (Object.keys(content ?? {}).length) put(message, 'body', { [MEDIA]: content }, true);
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
    let root: Raw;
    try {
      const text = readFileSync(file, 'utf8');
      // the YAML parser is slow on large JSON files
      root = file.endsWith('.json') ? JSON.parse(text) : parse(text);
    } catch (error) {
      throw new SpecError(`Cannot read ${file}: ${(error as Error).message}`);
    }
    if (typeof root !== 'object' || root === null) throw new SpecError(`${file} is not an OpenAPI document`);
    this.#files.set(file, root);
    prepare(root, file);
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

  #isBareRef(raw: Raw): boolean {
    return typeof raw.$ref === 'string' && (this.#refStandsAlone || Object.keys(raw).length === 1);
  }
}

export const responseKey = (responses: Map<string, Schema>, status: string): string | undefined =>
  [status, `${status[0]}XX`, 'default'].find((key) => responses.has(key));

export const mediaFor = (media: Map<string, Schema>, type: string): Schema | undefined => {
  const covers = (range: string, name: string) =>
    range.endsWith('*') && name.startsWith(range.replace(/(\*\/)?\*$/, ''));
  const other = [...media.keys()].find((name) => covers(name, type) || covers(type, name));
  return media.get(type) ?? (other === undefined ? undefined : media.get(other));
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

function prepare(node: Raw, file: string): void {
  if (typeof node !== 'object' || node === null) return;
  if (typeof node.$ref === 'string' && !IS_URL.test(node.$ref)) {
    const [target, pointer = ''] = node.$ref.split('#');
    node.$ref = `${target ? resolve(dirname(file), target) : file}#${pointer}`;
  }
  // normalize the exclusive bounds of OpenAPI 3.0
  for (const [bound, exclusive] of [
    ['minimum', 'exclusiveMinimum'],
    ['maximum', 'exclusiveMaximum'],
  ] as const) {
    if (node[exclusive] !== true || node[bound] === undefined) continue;
    node[exclusive] = node[bound];
    delete node[bound];
  }
  for (const child of Object.values(node)) prepare(child, file);
}
