import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { recordUsage } from 'who-breaks';
import { createWebsite } from './website.ts';

const siteWith = (answer: unknown, status = 200) =>
  createWebsite(
    recordUsage(async () => Response.json(answer, { status }), {
      consumer: 'website',
      spec: 'example/api.yaml',
      out: 'example/usage/website.json',
    }),
  );

describe('listing', () => {
  const venue = { name: 'Teatro Colosseo', city: 'Turin', phone: '+39 011 000' };
  const event = { id: 'E1', title: 'Jazz night', startsAt: '2027-02-01T20:00:00Z', price: 18, status: 'onSale', venue };

  test('shows the price', async () => {
    assert.deepEqual(await siteWith([event]).listing('Turin'), ['Jazz night at Teatro Colosseo, €18.00']);
  });
  test('leaves out what is cancelled', async () => {
    assert.deepEqual(await siteWith([{ ...event, status: 'cancelled' }]).listing('Turin'), []);
  });
});

test('booking gives the code', async () => {
  const booking = { code: 'K7Q', status: 'valid', holder: { name: 'Ada', email: 'ada@example.com' }, seats: [] };
  assert.equal(await siteWith(booking, 201).book('E1', 'ada@example.com', 2), 'K7Q');
});
