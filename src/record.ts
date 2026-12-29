import { relative, resolve } from 'node:path';
import { type Json, mediaFor, type Operation, responseKey, type Schema, Spec, sameValue } from './spec.ts';
import { addToFile, type Facts, field, mergeCalls, mergeUsage, type OperationUsage, type Usage } from './usage.ts';

type Fetch = typeof globalThis.fetch;

export interface RecordOptions {
  /** Name shown in reports. */
  consumer: string;
  /** Path of the OpenAPI document. */
  spec: string;
  /** Usage file, created or extended. */
  out: string;
  /** Base URL of the API, if fetch also calls other services. */
  baseUrl?: string;
  /** Name of the running test. Defaults to node:test, then to the file name. */
  test?: () => string | undefined;
}

/** Wraps fetch and records what is sent and read. */
export function recordUsage(fetch: Fetch, options: RecordOptions): Fetch {
  const { consumer } = options;
  const spec = new Spec(options.spec);
  const base = options.baseUrl === undefined ? undefined : new URL(options.baseUrl);
  const file = resolve(options.out);
  const testName = () => options.test?.() ?? currentTest();
  const written = new Set<string>();
  let usage: Usage = { consumer, operations: {} };
  letStructuredCloneAcceptWatchedValues();

  const addCall = (operation: Operation, call: OperationUsage): void => {
    usage = mergeUsage(usage, { consumer, operations: { [operation.name]: call } });
    addToFile(file, usage);
  };

  const addRead = (operation: Operation, status: string, path: string): void => {
    const test = testName();
    const key = [operation.name, status, path, test].join('\n');
    if (written.has(key)) return;
    written.add(key);
    const { responses } = usage.operations[operation.name] as OperationUsage;
    const reads: Facts = responses[status] ?? {};
    const known = reads[path];
    responses[status] = { ...reads, [path]: known !== undefined && known < test ? known : test };
    addToFile(file, usage);
  };

  return async (input, init) => {
    const isRequest = input instanceof Request;
    const url = new URL(isRequest ? input.url : String(input), base ?? 'http://localhost');
    const pathname = base ? pathUnder(base, url) : url.pathname;
    if (pathname === undefined) return fetch(input, init);
    const method = (init?.method ?? (isRequest ? input.method : 'GET')).toUpperCase();
    const operation = spec.find(method, pathname);
    if (!operation) {
      throw new Error(
        `who-breaks: ${method} ${url.href} is not an operation of ${options.spec}. Update that copy, or set baseUrl ` +
          'if the API is mounted under a prefix or this fetch also calls other services.',
      );
    }
    const headers = new Headers(init?.headers ?? (isRequest ? input.headers : undefined));
    const body = copyBody(input, init, headers);
    // called synchronously, tests may inspect their mock right away
    const pending = (async () => fetch(input, init))();
    pending.catch(() => {});
    addCall(operation, await describeCall(operation.request, url.searchParams, headers, body, testName()));
    const response = await pending;
    if (!response) return response;
    const status = statusOf(response, operation);
    addRead(operation, status, 'status');
    const documented = operation.responses.get(responseKey(operation.responses, status) ?? '');
    const media = documented?.properties.get('body')?.media;
    return watchResponse(response, media, (path) => addRead(operation, status, path));
  };
}

function currentTest(): string {
  const runner = process.getBuiltinModule('node:test') as { getTestContext?: () => { fullName: string } | undefined };
  return runner.getTestContext?.()?.fullName ?? relative(process.cwd(), process.argv[1] ?? '');
}

const pathUnder = (base: URL, url: URL): string | undefined => {
  const root = base.pathname.replace(/\/$/, '');
  const isInside = url.origin === base.origin && `${url.pathname}/`.startsWith(`${root}/`);
  return isInside ? url.pathname.slice(root.length) : undefined;
};

function statusOf(response: Response, { name, responses }: Operation): string {
  if (response.status !== undefined) return String(response.status);
  const successes = [...responses.keys()].filter((status) => /^2\d\d$/.test(status));
  if (response.ok !== false && successes.length === 1) return successes[0] as string;
  throw new Error(`who-breaks: the mocked response to ${name} has no status, so it could be any of those documented`);
}

const STREAM = Symbol('a body that can be read only once');

function copyBody(input: Parameters<Fetch>[0], init: RequestInit | undefined, headers: Headers) {
  if (init?.body instanceof ReadableStream) return STREAM;
  const body = init?.body ?? (input instanceof Request ? input.clone().body : null);
  if (body === null) return undefined;
  const type = headers.get('content-type');
  return new Response(body, type === null ? {} : { headers: { 'content-type': type } });
}

async function describeCall(
  request: Schema,
  query: URLSearchParams,
  headers: Headers,
  body: ReturnType<typeof copyBody>,
  test: string,
): Promise<OperationUsage> {
  const parts: OperationUsage[] = [];
  const add = (place: string, name: string, value: unknown): void => {
    const schema = request.properties.get(place)?.properties.get(name);
    parts.push(contents(value, schema, field(place, name), test));
  };
  for (const name of new Set(query.keys())) {
    add('query', name, splitArray(query.getAll(name), request.properties.get('query')?.properties.get(name)));
  }
  for (const [name, schema] of request.properties.get('query')?.properties ?? []) {
    const isObject = schema.types.has('object') && !schema.types.has('string');
    if (isObject) parts.push({ ...nothing(test), sends: { [`${field('query', name)}.**`]: test } });
  }
  for (const [name, value] of headers) {
    if (!/^(accept|content-type|authorization|cookie)$/.test(name)) add('header', name, value);
  }
  for (const pair of headers.get('cookie')?.split('; ') ?? []) add('cookie', pair.split('=')[0] as string, pair);
  if (body) {
    const value = body === STREAM ? undefined : await parseBody(body);
    const media = request.properties.get('body')?.media;
    const schema = body === STREAM ? undefined : schemaFor(media, body);
    parts.push(value === undefined ? everything('body', test) : contents(value, schema, 'body', test));
  }
  return sideBySide(test, parts);
}

const schemaFor = (media: Map<string, Schema> | undefined, message: Response): Schema | undefined =>
  media && (mediaFor(media, mediaTypeOf(message)) ?? [...media.values()][0]);

const mediaTypeOf = ({ headers }: Response): string =>
  headers?.get?.('content-type')?.split(';')[0]?.toLowerCase() ?? '';

async function parseBody(body: Response): Promise<unknown> {
  try {
    if (!mediaTypeOf(body).includes('form')) return JSON.parse(await body.text());
    const fields = [...(await body.formData())].map(([name, value]) => ({ name, value }));
    const byName = Object.entries(Object.groupBy(fields, ({ name }) => name)).map(([name, same = []]) => {
      const values = same.map(({ value }) => value);
      return [name, values.length > 1 ? values : values[0]];
    });
    return Object.fromEntries(byName);
  } catch {
    return undefined;
  }
}

const splitArray = (sent: string[], schema: Schema | undefined): string | string[] => {
  if (!schema?.types.has('array')) return sent[0] as string;
  const separators: Record<string, string> = { form: ',', spaceDelimited: ' ', pipeDelimited: '|' };
  const separator = separators[String(schema.limits.get('style'))];
  return separator ? sent.flatMap((value) => value.split(separator)) : sent;
};

const nothing = (test: string): OperationUsage => ({ test, sends: {}, omits: {}, values: {}, responses: {} });

const everything = (path: string, test: string): OperationUsage => ({
  ...nothing(test),
  sends: { [path]: test, [`${path}.**`]: test },
});

const sideBySide = (test: string, parts: OperationUsage[]): OperationUsage => {
  const all = nothing(test);
  for (const part of parts) {
    for (const facts of ['sends', 'omits', 'values'] as const) Object.assign(all[facts], part[facts]);
  }
  return all;
};

function contents(value: unknown, schema: Schema | undefined, path: string, test: string): OperationUsage {
  const isText = schema?.text && typeof value === 'string';
  if (isText && (schema.types.has('object') || schema.types.has('array'))) return everything(path, test);
  const here = nothing(test);
  here.sends[path] = test;
  if (typeof value === 'object' && value !== null) {
    const children = Object.entries(value).map(([key, inner]) => ({ ...childAt(value, schema, path, key), inner }));
    const byPath = Object.values(Object.groupBy(children, (child) => child.path)) as (typeof children)[];
    const parts = byPath.map((same) => same.map((c) => contents(c.inner, c.schema, c.path, test)).reduce(mergeCalls));
    return sideBySide(test, [here, ...parts]);
  }
  const listed = schema?.values?.find((known) => sameValue(known, value as Json, schema.text));
  if (listed !== undefined) here.values[path] = [listed];
  return here;
}

const childAt = (parent: object, schema: Schema | undefined, path: string, key: string) => {
  if (Array.isArray(parent)) return { path: `${path}[]`, schema: schema?.items };
  const declared = schema?.properties.get(key);
  // map keys are data, such as ids
  if (!declared && schema?.additional) return { path: `${path}{}`, schema: schema.additional };
  return { path: field(path, key), schema: declared };
};

type Note = (path: string) => void;

const RAW_BODY = new Set<string | symbol>(['text', 'arrayBuffer', 'blob', 'bytes', 'formData', 'body']);

function watchResponse(response: Response, media: Map<string, Schema> | undefined, note: Note): Response {
  return new Proxy(response, {
    get(target, key) {
      if (key === 'json') {
        return async () => {
          const value = await target.json();
          note('body');
          return watch(value, schemaFor(media, target), 'body', note);
        };
      }
      if (key === 'clone') return () => watchResponse(target.clone(), media, note);
      if (key === 'headers' && target.headers) return watchHeaders(target.headers, note);
      // methods need the real object, Response uses private fields
      const value = Reflect.get(target, key, target);
      const isRaw = RAW_BODY.has(key);
      if (typeof value !== 'function') {
        if (isRaw && value) note('body.**');
        return value;
      }
      return (...args: unknown[]) => {
        if (isRaw) note('body.**');
        return value.apply(target, args);
      };
    },
  });
}

function watchHeaders(headers: Headers, note: Note): Headers {
  return new Proxy(headers, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const name = String(args[0]).toLowerCase();
        if (key !== 'get' && key !== 'has') note('header.*');
        else if (name !== 'content-type') note(field('header', name));
        return value.apply(target, args);
      };
    },
  });
}

const watched = new WeakMap<object, { target: object; readAll: () => void }>();

const isPlain = (value: unknown): value is object => {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return Array.isArray(value) || prototype === null || Object.getPrototypeOf(prototype) === null;
};

/** Recursive proxy that notes every property access, missing fields included. */
function watch(value: unknown, schema: Schema | undefined, path: string, note: Note): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (!isPlain(value)) {
    note(`${path}.**`);
    return value;
  }
  const isArray = Array.isArray(value);
  const target: Record<string, unknown> | unknown[] = isArray ? [] : {};
  for (const [key, inner] of Object.entries(value)) {
    const child = childAt(value, schema, path, key);
    Object.defineProperty(target, key, {
      value: watch(inner, child.schema, child.path, note),
      ...{ writable: true, enumerable: true, configurable: true },
    });
  }
  const own = new Set<string | symbol>();
  const look = (key: string | symbol): void => {
    if (typeof key === 'symbol' || own.has(key)) return;
    const isProbe = key in Object.prototype || key === 'then' || key === 'asymmetricMatch';
    const isData = !isProbe || Object.hasOwn(target, key) || schema?.properties.has(key);
    if (key === 'toJSON') note(`${path}.**`);
    else if (isArray ? /^\d+$/.test(key) : isData) note(childAt(value, schema, path, key).path);
  };
  const proxy = new Proxy(target, {
    get(object, key, receiver) {
      look(key);
      return Reflect.get(object, key, receiver);
    },
    has(object, key) {
      look(key);
      return Reflect.has(object, key);
    },
    getOwnPropertyDescriptor(object, key) {
      look(key);
      return Reflect.getOwnPropertyDescriptor(object, key);
    },
    ownKeys(object) {
      note(isArray ? `${path}[]` : `${path}.*`);
      return Reflect.ownKeys(object);
    },
    set(object, key, written, receiver) {
      own.add(key);
      return Reflect.set(object, key, written, receiver);
    },
  });
  watched.set(proxy, { target, readAll: () => note(`${path}.**`) });
  return proxy;
}

let isStructuredCloneReplaced = false;

function letStructuredCloneAcceptWatchedValues(): void {
  if (isStructuredCloneReplaced) return;
  isStructuredCloneReplaced = true;
  const native = globalThis.structuredClone;
  globalThis.structuredClone = (value, options) => {
    try {
      return native(value, options);
    } catch {
      return native(unwatch(value) as typeof value, options);
    }
  };
}

function unwatch(value: unknown, copies = new Map<unknown, unknown>()): unknown {
  const entry = watched.get(value as object);
  entry?.readAll();
  const source = entry?.target ?? value;
  if (!isPlain(source)) return value;
  if (copies.has(value)) return copies.get(value);
  const copy: Record<string, unknown> = Array.isArray(source) ? ([] as never) : {};
  copies.set(value, copy);
  for (const [key, inner] of Object.entries(source)) copy[key] = unwatch(inner, copies);
  return copy;
}
