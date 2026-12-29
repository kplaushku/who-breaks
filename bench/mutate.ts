/** Single changes to an OpenAPI document. x-mock notes tell the mock server what to send. */
import type { Any } from './server.ts';

export interface Mutation {
  title: string;
  document: Any;
}

type Edit = (title: string, apply: (copy: Any) => void) => void;

const METHODS = ['get', 'put', 'post', 'patch', 'delete'];

export function mutationsOf(document: Any): Mutation[] {
  const found: Mutation[] = [];
  const edit: Edit = (title, apply) => {
    const copy = structuredClone(document);
    apply(copy);
    found.push({ title, document: copy });
  };
  for (const path of Object.keys(document.paths)) {
    for (const method of METHODS.filter((name) => document.paths[path][name]))
      editOperation(document, path, method, edit);
  }
  for (const [name, parameter] of Object.entries<Any>(document.components.parameters)) {
    editParameter(parameter, ['components', 'parameters', name], edit);
  }
  for (const name of Object.keys(document.components.schemas)) {
    editSchema(document, ['components', 'schemas', name], name === 'NewOrder', edit);
  }
  return found;
}

export function shuffled<T>(items: T[], seed: number): T[] {
  let state = seed;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j] as T, result[i] as T];
  }
  return result;
}

const at = (document: Any, path: string[]): Any => path.reduce((node, step) => node[step], document);

const resolve = (document: Any, schema: Any): Any =>
  schema.$ref ? at(document, schema.$ref.slice(2).split('/')) : schema;

function editOperation(document: Any, path: string, method: string, edit: Edit): void {
  const name = `${method.toUpperCase()} ${path}`;
  const here = ['paths', path, method];
  const operation = at(document, here);
  const change = (title: string, apply: (operation: Any, copy: Any) => void) =>
    edit(`${name}: ${title}`, (copy) => apply(at(copy, here), copy));

  change('removed', (_, copy) => delete copy.paths[path][method]);
  change('moved to /v2', (own, copy) => {
    copy.paths[`/v2${path}`] = { ...copy.paths[path], [method]: own };
    delete copy.paths[path][method];
  });
  if (path.includes('{')) {
    edit(`${name}: path parameter renamed`, (copy) => {
      const text = JSON.stringify(copy.paths[path]).replaceAll(/"name":"\w+Id"/g, '"name":"key"');
      copy.paths[path.replace(/\{\w+Id\}/, '{key}')] = JSON.parse(text);
      if (path.includes('Id}')) delete copy.paths[path];
    });
  }
  change('described differently', (own) => {
    own.summary = 'Something else';
  });
  change('needs an API key', (own, copy) => {
    copy.components.securitySchemes.key = { type: 'apiKey', in: 'header', name: 'X-Key' };
    own.security = [{ token: [], key: [] }];
  });
  const extra = (more: object) => (own: Any) => {
    own.parameters = [...(own.parameters ?? []), more];
  };
  change(
    'needs a new query parameter',
    extra({ in: 'query', name: 'shop', required: true, schema: { type: 'string' } }),
  );
  change('takes a new query parameter', extra({ in: 'query', name: 'shop', schema: { type: 'string' } }));
  change('needs a new header', extra({ in: 'header', name: 'X-Client', required: true, schema: { type: 'string' } }));

  for (const [index, parameter] of (operation.parameters ?? []).entries()) {
    const title = `${name}: ${parameter.name ?? parameter.$ref.split('/').at(-1)}`;
    edit(`${title} removed`, (copy) => at(copy, here).parameters.splice(index, 1));
    if (!parameter.$ref) editParameter(parameter, [...here, 'parameters', `${index}`], edit, name);
  }
  for (const type of Object.keys(operation.requestBody?.content ?? {})) {
    change(`takes XML instead of ${type}`, (own) => {
      own.requestBody.content = { 'application/xml': own.requestBody.content[type] };
    });
    editSchema(document, [...here, 'requestBody', 'content', type, 'schema'], true, edit);
  }

  for (const status of Object.keys(operation.responses)) {
    change(`${status} removed`, (own) => {
      delete own.responses[status];
      if (!Object.keys(own.responses).length) own.responses['202'] = { description: 'Accepted' };
    });
    if (status.startsWith('2')) {
      change(`answers 202 instead of ${status}`, (own) => {
        own.responses = { 202: own.responses[status], ...own.responses };
        delete own.responses[status];
      });
    }
    const response = resolve(document, operation.responses[status]);
    for (const header of Object.keys(response.headers ?? {})) {
      change(`${status} without ${header}`, (own) => delete own.responses[status].headers[header]);
      change(`${status} ${header} turned into text`, (own) => {
        own.responses[status].headers[header].schema = { type: 'string', 'x-mock': { value: 'many' } };
      });
    }
    for (const type of Object.keys(response.content ?? {})) {
      const isShared = operation.responses[status].$ref;
      if (isShared) continue;
      change(`${status} sent as XML instead of ${type}`, (own) => {
        own.responses[status].content = { 'application/xml': own.responses[status].content[type] };
      });
      editSchema(document, [...here, 'responses', status, 'content', type, 'schema'], false, edit);
    }
  }
  change('can answer 429', (own) => {
    own.responses['429'] = { description: 'Slow down' };
  });
}

function editParameter(parameter: Any, path: string[], edit: Edit, where = 'every use of'): void {
  const { name, required, schema } = parameter;
  const change = (title: string, apply: (parameter: Any) => void) =>
    edit(`${where}: ${name} ${title}`, (copy) => apply(at(copy, path)));
  if (!required) {
    change('made required', (own) => {
      own.required = true;
    });
  }
  if (schema.default !== undefined) {
    change('has another default', (own) => {
      own.schema.default = schema.enum?.at(-1) ?? 3;
    });
  }
  if (schema.type === 'string' && !schema.enum) {
    change('turned into a number', (own) => {
      own.schema = { type: 'integer' };
    });
  }
  if (schema.type === 'integer') {
    change('turned into text', (own) => {
      own.schema = { type: 'string' };
    });
  }
  for (const value of schema.enum ?? []) {
    change(`no longer accepts ${value}`, (own) => {
      own.schema.enum = schema.enum.filter((other: string) => other !== value);
      if (own.schema.default === value) delete own.schema.default;
    });
  }
}

function editSchema(document: Any, path: string[], isRequest: boolean, edit: Edit): void {
  const schema = at(document, path);
  if (schema.$ref) return;
  const title = path
    .filter((step) => !/^(components|schemas|paths|content|schema|properties|\d)$/.test(step))
    .join(' ');
  if (schema.type === 'array') {
    editSchema(document, [...path, 'items'], isRequest, edit);
    editValue(document, [...path, 'items'], `${title} items`, isRequest, edit);
  }
  for (const index of (schema.allOf ?? []).keys())
    editSchema(document, [...path, 'allOf', `${index}`], isRequest, edit);
  if (schema.enum && path.length === 3) editValue(document, path, title, isRequest, edit);
  if (typeof schema.additionalProperties === 'object') {
    editValue(document, [...path, 'additionalProperties'], `${title} entries`, isRequest, edit);
  }
  if (!schema.properties) return;

  const change = (what: string, apply: (object: Any) => void) =>
    edit(`${title} ${what}`, (copy) => apply(at(copy, path)));
  const add = (isRequired: boolean) => (object: Any) => {
    object.properties.extra = { type: 'string', examples: ['new'] };
    if (isRequired) object.required = [...(object.required ?? []), 'extra'];
  };
  change('gains an optional field', add(false));
  change('gains a required field', add(true));
  if (schema.additionalProperties === undefined) {
    change('allows no other fields', (object) => {
      if (!path.includes('allOf')) object.additionalProperties = false;
    });
  }
  for (const name of Object.keys(schema.properties)) {
    const isRequired = schema.required?.includes(name);
    const others = (object: Any) => object.required?.filter((other: string) => other !== name);
    change(`${name} removed`, (object) => {
      delete object.properties[name];
      object.required = others(object) ?? [];
    });
    change(`${name} renamed`, (object) => {
      object.properties[`${name}Value`] = object.properties[name];
      delete object.properties[name];
      object.required = [...(others(object) ?? []), ...(isRequired ? [`${name}Value`] : [])];
    });
    if (isRequired) {
      change(`${name} made optional`, (object) => {
        object.required = others(object);
        object.properties[name] = { ...object.properties[name], 'x-mock': 'absent' };
      });
    } else {
      change(`${name} made required`, (object) => {
        object.required = [...(object.required ?? []), name];
      });
    }
    editSchema(document, [...path, 'properties', name], isRequest, edit);
    editValue(document, [...path, 'properties', name], `${title} ${name}`, isRequest, edit);
  }
}

function editValue(document: Any, path: string[], title: string, isRequest: boolean, edit: Edit): void {
  const holder = path.slice(0, -1);
  const key = path.at(-1) as string;
  const written = at(document, path);
  const schema = resolve(document, written);
  const types = [schema.type].flat();
  const [type] = types;
  const put = (what: string, next: Any) =>
    edit(`${title} ${what}`, (copy) => {
      at(copy, holder)[key] = next;
    });
  const notNull = { ...schema, type };

  if (types.includes('null')) put('can no longer be null', notNull);
  else if (written.$ref) put('can now be null', { anyOf: [written, { type: 'null' }], 'x-mock': { value: null } });
  else {
    const list = schema.enum && { enum: [...schema.enum, null] };
    put('can now be null', { ...schema, ...list, type: [type ?? 'object', 'null'], 'x-mock': { value: null } });
  }

  if (type === 'string') put('turned into a number', { type: 'integer' });
  if (type === 'integer' || type === 'number' || type === 'boolean') put('turned into text', { type: 'string' });
  if (type === 'object' || type === 'array' || !type) put('turned into text', { type: 'string' });
  if (type === 'string') put('turned into an object', { type: 'object', properties: { text: { type: 'string' } } });
  if (type === 'integer') put('can now be a fraction', { ...schema, type: 'number', 'x-mock': { value: 2.5 } });
  if (type === 'number') put('has to be whole', { ...schema, type: 'integer' });
  if (written.$ref) return;

  const examples = schema.examples ?? [];
  if (schema.enum) {
    put('can now be something new', {
      ...schema,
      enum: [...schema.enum, 'brand new'],
      'x-mock': { value: 'brand new' },
    });
    put('can now be any text', { ...schema, enum: undefined, 'x-mock': { value: 'anything at all' } });
    for (const value of schema.enum.filter((one: string) => isRequest || !examples.includes(one))) {
      put(`can no longer be ${value}`, { ...schema, enum: schema.enum.filter((other: string) => other !== value) });
    }
  } else if (type === 'string' && !schema.format) {
    put('is now one of a list', { ...schema, enum: [...examples, 'another'] });
    put('is now one of a list or free', { ...schema, enum: undefined });
    const longest = isRequest ? 4 : Math.max(...examples.map((text: string) => text.length), 1);
    put('has a new maximum length', { ...schema, maxLength: Math.min(longest, schema.maxLength ?? longest) });
    if (schema.maxLength) {
      const longer = 'x'.repeat(schema.maxLength + 5);
      put('can now be longer', { ...schema, maxLength: longer.length, 'x-mock': { value: longer } });
      put('can now be of any length', { ...schema, maxLength: undefined, 'x-mock': { value: longer } });
    }
  }
  if (schema.format === 'date')
    put('now has a time', { type, format: 'date-time', 'x-mock': { value: '2026-12-01T10:00:00Z' } });
  if (schema.format === 'date-time') put('lost its time', { type, format: 'date', 'x-mock': { value: '2026-12-01' } });
  if (type === 'integer') {
    const smallest = isRequest ? 1000 : Math.min(...examples);
    if (Number.isFinite(smallest))
      put('has a new minimum', { ...schema, minimum: Math.max(smallest, schema.minimum ?? 0) });
    if (schema.minimum !== undefined) put('can now be negative', { ...schema, minimum: -9, 'x-mock': { value: -9 } });
    if (schema.maximum !== undefined)
      put('can now be larger', { ...schema, maximum: schema.maximum * 2, 'x-mock': { value: schema.maximum + 1 } });
  }
  if (type === 'array') put('holds at most two', { ...schema, maxItems: isRequest ? 1 : 2 });
}
