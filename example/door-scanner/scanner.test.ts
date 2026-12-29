import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordUsage } from 'who-breaks';
import { createScanner } from './scanner.ts';

const booking = {
  code: 'K7Q',
  status: 'valid',
  holder: { name: 'Ada', email: 'ada@example.com' },
  seats: [
    { row: 'c', number: 4 },
    { row: 'c', number: 5 },
  ],
};

const scannerWith = (answer: () => Promise<Response>) =>
  createScanner(
    recordUsage(answer, { consumer: 'door-scanner', spec: 'example/api.yaml', out: 'example/usage/door-scanner.json' }),
  );

test('a valid ticket shows name and seats', async () => {
  assert.equal(await scannerWith(async () => Response.json(booking)).scan('K7Q'), 'Ada: C4, C5');
});

test('a used ticket is refused', async () => {
  const used = async () => Response.json({ ...booking, status: 'used' });
  assert.equal(await scannerWith(used).scan('K7Q'), 'Not valid: used');
});

test('an unknown code is refused', async () => {
  assert.equal(await scannerWith(async () => new Response(null, { status: 404 })).scan('XXX'), 'Unknown ticket');
});

test('a ticket scanned before is known without a network', async () => {
  let isOnline = true;
  const scanner = scannerWith(async () => (isOnline ? Response.json(booking) : Promise.reject(new Error('offline'))));
  await scanner.scan('K7Q');
  isOnline = false;
  assert.equal(await scanner.scan('K7Q'), 'Ada: C4, C5');
});
