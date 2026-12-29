/** Mock server for an OpenAPI document. Validation is done by Ajv, not by who-breaks. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';

// biome-ignore lint/suspicious/noExplicitAny: documents are plain JSON
export type Any = any;

interface Request {
  method: string;
  url: URL;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

class Refusal extends Error {
  readonly status: number;
  constructor(status: number, title: string) {
    super(title);
    this.status = status;
  }
}

export async function startServer() {
  let document: Any;
  let failure: Error | undefined;
  const server = createServer(async (incoming, outgoing) => {
    let body = '';
    for await (const chunk of incoming) body += chunk;
    const { method = 'GET', headers } = incoming;
    try {
      const answer = respond(document, {
        method,
        url: new URL(incoming.url ?? '/', 'http://localhost'),
        headers,
        body,
      });
      outgoing.writeHead(answer.status, answer.headers).end(answer.body);
    } catch (error) {
      if (!(error instanceof Refusal)) failure = error as Error;
      const problem = JSON.stringify({ title: (error as Error).message });
      const status = error instanceof Refusal ? error.status : 500;
      outgoing.writeHead(status, { 'content-type': 'application/problem+json' }).end(problem);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    serve: (next: Any) => {
      document = next;
      failure = undefined;
    },
    check: () => {
      if (failure) throw failure;
    },
    close: () => server.close(),
  };
}

function respond(document: Any, request: Request) {
  const { item, operation, inPath } = findOperation(document, request);
  checkCredentials(document, operation, request);
  const query = checkParameters(
    document,
    [...(item.parameters ?? []), ...(operation.parameters ?? [])],
    inPath,
    request,
  );
  checkBody(document, operation.requestBody, request);

  const status = pickStatus(Object.keys(operation.responses), Object.values(inPath));
  const { headers = {}, content = {} } = follow(document, operation.responses[status]);
  const context: Context = { document, query, depth: 0 };
  const sent: Record<string, string> = {};
  for (const [name, header] of Object.entries<Any>(headers)) {
    const value = checked(document, header.schema, sample(header.schema, 0, context));
    if (value !== undefined) sent[name] = String(value);
  }
  const [type] = Object.keys(content);
  if (type === undefined) return { status: Number(status), headers: sent, body: '' };
  const data = checked(document, content[type].schema, sample(content[type].schema, 0, context));
  const body = type.includes('json') ? JSON.stringify(data) : typeof data === 'string' ? data : `<${typeof data}/>`;
  return { status: Number(status), headers: { ...sent, 'content-type': type }, body };
}

function findOperation(document: Any, { method, url }: Request) {
  const templates = Object.keys(document.paths).sort((a, b) => a.split('{').length - b.split('{').length);
  for (const template of templates) {
    const names = [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1] as string);
    const match = new RegExp(`^${template.replaceAll(/\{\w+\}/g, '([^/]+)')}$`).exec(url.pathname);
    if (!match) continue;
    const item = document.paths[template];
    const operation = item[method.toLowerCase()];
    if (!operation) throw new Refusal(405, 'No such method');
    return { item, operation, inPath: Object.fromEntries(names.map((name, i) => [name, match[i + 1] as string])) };
  }
  throw new Refusal(404, 'No such path');
}

function checkCredentials(document: Any, operation: Any, { headers }: Request): void {
  const alternatives: Any[] = operation.security ?? document.security ?? [{}];
  const isPresent = (name: string) => {
    const { type, name: header } = document.components.securitySchemes[name];
    return type === 'http'
      ? `${headers.authorization}`.startsWith('Bearer ')
      : headers[header.toLowerCase()] !== undefined;
  };
  if (!alternatives.some((needed) => Object.keys(needed).every(isPresent))) throw new Refusal(401, 'No credentials');
}

function checkParameters(document: Any, written: Any[], inPath: Record<string, string>, { url, headers }: Request) {
  const parameters = written.map((parameter) => follow(document, parameter));
  const query: Record<string, Any> = {};
  for (const { in: place, name, required, schema } of parameters) {
    const found =
      place === 'query'
        ? url.searchParams.getAll(name)
        : [place === 'path' ? inPath[name] : headers[name.toLowerCase()]];
    const texts = found.filter((text) => text !== undefined);
    const { type, default: preset } = inline(document, schema, 'request');
    if (place === 'query') query[name] = preset;
    if (!texts.length && required) throw new Refusal(400, `${name} is required`);
    if (!texts.length) continue;
    const types = [type].flat();
    const isNumber = types.includes('integer') || types.includes('number');
    const read = (text: Any) => (isNumber && text !== '' && !Number.isNaN(Number(text)) ? Number(text) : text);
    const value = types.includes('array') ? texts : read(texts[0]);
    if (!isValid(document, schema, value, 'request')) throw new Refusal(400, `${name} is not valid`);
    if (place === 'query') query[name] = value;
  }
  const unknown = [...url.searchParams.keys()].find((name) => !(name in query));
  if (unknown) throw new Refusal(400, `${unknown} is unknown`);
  return query;
}

function checkBody(document: Any, written: Any, { headers, body }: Request): void {
  const { required, content = {} } = follow(document, written) ?? {};
  if (!body && required) throw new Refusal(400, 'A body is required');
  if (!body) return;
  const media = content[`${headers['content-type']}`];
  if (!media) throw new Refusal(415, 'No such media type');
  if (!isValid(document, media.schema, JSON.parse(body), 'request')) throw new Refusal(422, 'The body is not valid');
}

function pickStatus(documented: string[], ids: string[]): string {
  const success = documented.find((status) => status.startsWith('2'));
  const wanted = ids.includes('missing') ? '404' : ids.includes('locked') ? '409' : success;
  return documented.find((status) => status === wanted) ?? success ?? (documented[0] as string);
}

interface Context {
  document: Any;
  query: Record<string, Any>;
  depth: number;
}

function sample(schema: Any, index: number, context: Context): Any {
  const hint = schema['x-mock'];
  if (hint === 'absent') return undefined;
  if (hint && 'value' in hint) return hint.value;
  if (hint && context.query[hint.query] !== undefined) return context.query[hint.query];
  if (schema.$ref) return sample(follow(context.document, schema), index, context);
  if (schema.allOf) return Object.assign({}, ...schema.allOf.map((part: Any) => sample(part, index, context)));
  if (schema.anyOf) return sample(schema.anyOf[0], index, context);
  const deeper = { ...context, depth: context.depth + 1 };
  const type = [schema.type].flat().find((name) => name !== 'null');
  const example = schema.examples?.[index % schema.examples.length];
  if (type === 'array') return context.depth > 4 ? [] : [0, 1].map((each) => sample(schema.items, each, deeper));
  if (type === 'object') {
    const { properties = {}, additionalProperties: rest } = schema;
    const listed = Object.entries<Any>(properties).map(([name, inner]) => [name, sample(inner, index, deeper)]);
    const others = rest
      ? Object.keys(example ?? { any: 0 }).map((name, each) => [name, sample(rest, each, deeper)])
      : [];
    return Object.fromEntries([...listed, ...others].filter(([, value]) => value !== undefined));
  }
  if (isValid(context.document, schema, example, 'response')) return example;
  return schema.enum?.[0] ?? { string: 'text', integer: 7, number: 1.5, boolean: true }[type as string];
}

function checked(document: Any, schema: Any, value: Any): Any {
  if (value === undefined || isValid(document, schema, value, 'response')) return value;
  throw new Error(`the answer ${JSON.stringify(value)} does not fit ${JSON.stringify(schema)}`);
}

const ajv = new Ajv2020({ strict: false });
ajv.addFormat('date', /^\d{4}-\d\d-\d\d$/).addFormat('date-time', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
ajv
  .addFormat('email', /^\S+@\S+$/)
  .addFormat('uri', /^https?:/)
  .addFormat('uuid', /^[\da-f-]{36}$/);
const validators = new Map<string, ValidateFunction>();

function isValid(document: Any, schema: Any, value: Any, side: 'request' | 'response'): boolean {
  const text = JSON.stringify(inline(document, schema, side));
  const validate = validators.get(text) ?? ajv.compile(JSON.parse(text));
  validators.set(text, validate);
  return validate(value);
}

const follow = (document: Any, node: Any): Any =>
  node?.$ref
    ? node.$ref
        .slice(2)
        .split('/')
        .reduce((at: Any, step: string) => at[step], document)
    : node;

function inline(document: Any, schema: Any, side: 'request' | 'response', depth = 0): Any {
  if (Array.isArray(schema)) return schema.map((item) => inline(document, item, side, depth + 1));
  if (typeof schema !== 'object' || schema === null) return schema;
  if (depth > 24) return {};
  const { $ref, 'x-mock': _, ...own } = schema;
  const { 'x-mock': __, ...target } = $ref ? follow(document, schema) : {};
  const merged = { ...target, ...own };
  const hidden = side === 'request' ? 'readOnly' : 'writeOnly';
  const result: Any = {};
  for (const [key, value] of Object.entries<Any>(merged)) {
    if (key === 'examples' || key === 'required') continue;
    result[key] = key === 'enum' || key === 'default' ? value : inline(document, value, side, depth + 1);
  }
  const isHidden = (name: string) => follow(document, merged.properties?.[name])?.[hidden] === true;
  if (merged.properties)
    for (const name of Object.keys(merged.properties)) if (isHidden(name)) delete result.properties[name];
  if (merged.required) result.required = merged.required.filter((name: string) => !isHidden(name));
  return result;
}
