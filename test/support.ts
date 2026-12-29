import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { readUsage } from '../src/usage.ts';

const folder = mkdtempSync(join(tmpdir(), 'who-breaks-'));
after(() => rmSync(folder, { recursive: true }));

let files = 0;
export const temporaryFile = (name: string): string => join(folder, `${files++}-${name}`);

export const documentFile = (document: object): string => {
  const file = temporaryFile('openapi.json');
  writeFileSync(file, JSON.stringify(document));
  return file;
};

export const json = (schema: object, more: object = {}) => ({ content: { 'application/json': { schema } }, ...more });

export const recorded = (file: string) => {
  const [operation] = Object.values(readUsage(file).operations);
  if (!operation) throw new Error(`${file} has no operations`);
  return operation;
};
