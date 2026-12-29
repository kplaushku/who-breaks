import { setImmediate } from 'node:timers'; // the global one is often mocked
import type { Schema } from './schema.ts';
import { mediaFor } from './spec.ts';
import { field } from './usage.ts';

type Note = (path: string) => void;

const RAW_BODY = new Set<string | symbol>(['arrayBuffer', 'blob', 'bytes', 'formData']);

/** Proxies the response and reports every path that is read. */
export function watchResponse(response: Response, media: Map<string, Schema> | undefined, note: Note): Response {
  const watchBody = (value: unknown): unknown => {
    note('body');
    return watch(value, schemaFor(media, response.headers), 'body', note);
  };
  const noteAll = () => note('body.**');
  let isOurs = false;
  const read = (method: 'json' | 'text') => {
    isOurs = true;
    try {
      return response[method]();
    } finally {
      isOurs = false;
    }
  };
  return new Proxy(response, {
    get(target, key) {
      if (key === 'clone') return () => watchResponse(target.clone(), media, note);
      if (key === 'headers' && target.headers) return watchHeaders(target.headers, note);
      if (key === 'json') return async () => watchBody(await read('json'));
      if (key === 'text') {
        return async () => {
          const isPackage = isCalledFromPackage();
          const text = await read('text');
          if (isPackage) expectParse(text, { watchBody, noteAll });
          else noteAll();
          return text;
        };
      }
      // methods need the real object, Response uses private fields
      const value = Reflect.get(target, key, target);
      if (key === 'body' && value) noteStream(value, () => isOurs || noteAll());
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (RAW_BODY.has(key)) noteAll();
        return value.apply(target, args);
      };
    },
  });
}

function noteStream(stream: ReadableStream, noteAll: () => void): void {
  if (typeof stream.getReader !== 'function') noteAll();
  for (const name of ['getReader', 'pipeTo', 'pipeThrough', 'tee', 'values', Symbol.asyncIterator] as const) {
    const method = stream[name] as (...args: unknown[]) => unknown;
    if (typeof method !== 'function') continue;
    const noting = (...args: unknown[]) => {
      noteAll();
      return method.apply(stream, args);
    };
    Object.defineProperty(stream, name, { value: noting, configurable: true });
  }
}

interface Taker {
  watchBody: (value: unknown) => unknown;
  noteAll: () => void;
}

const expected = new Map<string, Taker[]>();

/** ky, ofetch, openapi-fetch and axios read text and call JSON.parse. This links the two. */
function expectParse(text: string, taker: Taker): void {
  expected.set(text, [...(expected.get(text) ?? []), taker]);
  setImmediate(() => {
    if (expected.get(text)?.includes(taker)) giveUp(text);
  });
}

function giveUp(text: string): void {
  for (const { noteAll } of expected.get(text) ?? []) noteAll();
  expected.delete(text);
}

const isCalledFromPackage = (): boolean => {
  // as text, Error.prepareStackTrace can be replaced
  const [, , , caller = ''] = String(new Error().stack).split('\n');
  return /[\\/]node_modules[\\/]/.test(caller);
};

export const schemaFor = (media: Map<string, Schema> | undefined, headers: Headers | undefined): Schema | undefined => {
  const type = headers?.get?.('content-type')?.split(';')[0]?.toLowerCase() ?? '';
  return media && (mediaFor(media, type) ?? [...media.values()][0]);
};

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

export const childAt = (parent: object, schema: Schema | undefined, path: string, key: string) => {
  if (Array.isArray(parent)) return { path: `${path}[]`, schema: schema?.items };
  const declared = schema?.properties.get(key);
  // map keys are data, such as ids
  if (!declared && schema?.additional) return { path: `${path}{}`, schema: schema.additional };
  return { path: field(path, key), schema: declared };
};

const watched = new WeakMap<object, { target: object; note: Note; readAll: () => void }>();

const isPlain = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return Array.isArray(value) || prototype === null || Object.getPrototypeOf(prototype) === null;
};

/** Recursive proxy that notes every property access, missing fields included. */
function watch(value: unknown, schema: Schema | undefined, path: string, note: Note): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (watched.get(value)?.note === note) return value;
  const readAll = () => note(`${path}.**`);
  if (!isPlain(value)) {
    readAll();
    return value;
  }
  const isArray = Array.isArray(value);
  const target: object = isArray ? [] : {};
  for (const [key, inner] of Object.entries(value)) {
    const child = childAt(value, schema, path, key);
    const wrapped = watch(inner, child.schema, child.path, note);
    Object.defineProperty(target, key, { value: wrapped, writable: true, enumerable: true, configurable: true });
  }
  const own = new Set<string | symbol>();
  const look = (key: string | symbol): void => {
    if (typeof key === 'symbol' || own.has(key)) return;
    const isProbe = key in target || key === 'then' || key === 'asymmetricMatch';
    const isData = !isProbe || Object.hasOwn(target, key) || schema?.properties.has(key);
    if (key === 'toJSON') readAll();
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
  watched.set(proxy, { target, note, readAll });
  return proxy;
}

let isReplaced = false;

/** Patches structuredClone and JSON.parse to accept watched values. */
export function replaceGlobals(): void {
  if (isReplaced) return;
  isReplaced = true;
  const { structuredClone } = globalThis;
  const { parse } = JSON;
  globalThis.structuredClone = (value, options) => {
    try {
      return structuredClone(value, options);
    } catch {
      return structuredClone(unwatch(value) as typeof value, options);
    }
  };
  JSON.parse = (text, reviver) => {
    const [taker, ...others] = expected.get(text) ?? [];
    if (!taker) return parse(text, reviver);
    if (reviver || others.length || !isCalledFromPackage()) giveUp(text);
    if (!expected.delete(text)) return parse(text, reviver);
    return taker.watchBody(parse(text));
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
