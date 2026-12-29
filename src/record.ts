import { relative, resolve } from 'node:path';
import { type Schema, sameValue } from './schema.ts';
import { type Operation, responseKey, Spec } from './spec.ts';
import { addToFile, field, mergeCalls, mergeUsage, type OperationUsage, type Usage, union } from './usage.ts';
import { childAt, replaceGlobals, schemaFor, watchResponse } from './watch.ts';

type Fetch = typeof globalThis.fetch;

const { parse } = JSON; // the original, before replaceGlobals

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
  const spec = specAt(resolve(options.spec));
  const base = options.baseUrl === undefined ? undefined : new URL(options.baseUrl);
  const file = resolve(options.out);
  const testName = () => options.test?.() ?? currentTest();
  const written = new Set<string>();
  let usage: Usage = { consumer, operations: {} };
  replaceGlobals();

  const addRead = (operation: Operation, status: string, path: string): void => {
    const test = testName();
    const key = [operation.name, status, path, test].join('\n');
    if (written.has(key)) return;
    written.add(key);
    const { responses } = usage.operations[operation.name] as OperationUsage;
    responses[status] = union(responses[status] ?? {}, { [path]: test });
    addToFile(file, usage);
  };

  return async (input, init) => {
    const from: Partial<Request> = input instanceof Request ? input : {};
    const url = new URL(from.url ?? String(input), base ?? 'http://localhost');
    const pathname = base ? pathUnder(base, url) : url.pathname;
    if (pathname === undefined) return fetch(input, init);
    const method = (init?.method ?? from.method ?? 'GET').toUpperCase();
    const operation = spec.find(method, pathname);
    if (!operation) {
      throw new Error(
        `who-breaks: ${method} ${url.href} is not an operation of ${options.spec}. Update that copy, or set baseUrl ` +
          'if the API is mounted under a prefix or this fetch also calls other services.',
      );
    }
    const headers = new Headers(init?.headers ?? from.headers);
    // fetch consumes the body, so it is read first
    const isStream = init?.body instanceof ReadableStream;
    const body = isStream ? undefined : (init?.body ?? from.clone?.().body);
    const text = body ? new Response(body).text() : undefined;
    // called synchronously, tests may inspect their mock right away
    const pending = (async () => fetch(input, init))();
    pending.catch(() => {});
    const call = describeCall(operation.request, url.searchParams, headers, isStream ? '' : await text, testName());
    usage = mergeUsage(usage, { consumer, operations: { [operation.name]: call } });
    addToFile(file, usage);

    const response = await pending;
    if (!response) return response;
    const status = statusOf(response, operation);
    addRead(operation, status, 'status');
    const documented = operation.responses.get(responseKey(operation.responses, status) ?? '');
    const media = documented?.properties.get('body')?.media;
    return watchResponse(response, media, (path) => addRead(operation, status, path));
  };
}

const specs = new Map<string, Spec>();
const specAt = (file: string): Spec => {
  const spec = specs.get(file) ?? new Spec(file);
  specs.set(file, spec);
  return spec;
};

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

function describeCall(
  request: Schema,
  query: URLSearchParams,
  headers: Headers,
  body: string | undefined,
  test: string,
): OperationUsage {
  const parts: OperationUsage[] = [];
  const add = (place: string, name: string, read: (schema: Schema | undefined) => unknown): void => {
    const schema = request.properties.get(place)?.properties.get(name);
    parts.push(contents(read(schema), schema, field(place, name), test));
  };
  for (const name of new Set(query.keys())) add('query', name, (schema) => splitArray(query.getAll(name), schema));
  for (const [name, { types }] of request.properties.get('query')?.properties ?? []) {
    const isObject = types.has('object') && !types.has('string');
    if (isObject) parts.push({ ...nothing(test), sends: { [`${field('query', name)}.**`]: test } });
  }
  for (const [name, value] of headers) {
    if (!/^(accept|content-type|authorization|cookie)$/.test(name)) add('header', name, () => value);
  }
  for (const pair of headers.get('cookie')?.split('; ') ?? []) add('cookie', pair.split('=')[0] as string, () => pair);
  if (body !== undefined) {
    try {
      const schema = schemaFor(request.properties.get('body')?.media, headers);
      parts.push(contents(parse(body), schema, 'body', test));
    } catch {
      parts.push(everything('body', test));
    }
  }
  return sideBySide(test, parts);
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
  const isPacked =
    schema?.text && typeof value === 'string' && (schema.types.has('object') || schema.types.has('array'));
  if (isPacked) return everything(path, test);
  const here = nothing(test);
  here.sends[path] = test;
  if (typeof value === 'object' && value !== null) {
    const children = Object.entries(value).map(([key, inner]) => ({ ...childAt(value, schema, path, key), inner }));
    const byPath = Object.values(Object.groupBy(children, (child) => child.path)) as (typeof children)[];
    const parts = byPath.map((same) => same.map((c) => contents(c.inner, c.schema, c.path, test)).reduce(mergeCalls));
    return sideBySide(test, [here, ...parts]);
  }
  const listed = schema?.values?.find((known) => sameValue(known, value as string, schema.text));
  if (listed !== undefined) here.values[path] = [listed];
  return here;
}
