type Fetch = typeof globalThis.fetch;

const base = 'https://api.tea.example/v1';

async function send(fetch: Fetch, method: string, path: string, body?: object) {
  const response = await fetch(base + path, {
    method,
    headers: { Authorization: 'Bearer test', ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const data = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${data.title}`);
  return data;
}

interface Line {
  sku: string;
  quantity: number;
  giftWrap?: boolean;
}

export const scenarios: Record<string, (fetch: Fetch) => Promise<unknown>> = {
  'pick list > adds up what is needed, oldest order first': async (fetch) => {
    const { items } = await send(fetch, 'GET', '/orders?status=paid&status=packed');
    const oldestFirst = items.sort((a: { placedAt: string }, b: { placedAt: string }) =>
      a.placedAt < b.placedAt ? -1 : 1,
    );
    const needed: Record<string, number> = {};
    for (const { lines } of oldestFirst) {
      for (const { sku, quantity } of lines) needed[sku] = (needed[sku] ?? 0) + quantity;
    }
    return { first: oldestFirst[0]?.id, needed };
  },

  'packing > knows what to wrap': async (fetch) => {
    const { lines, note } = await send(fetch, 'GET', '/orders/OR-1');
    return { wrap: lines.filter((line: Line) => line.giftWrap).map((line: Line) => line.sku), note: note ?? '' };
  },

  'packing > hands the order to the carrier': async (fetch) => {
    const parcels = [{ grams: 850, fragile: true }, { grams: 1200 }];
    const shipment = await send(fetch, 'POST', '/orders/OR-1/shipments', { carrier: 'courier', parcels });
    await send(fetch, 'PATCH', '/orders/OR-1', { status: 'shipped' });
    return { label: shipment.id, link: shipment.trackingUrl ?? 'no tracking' };
  },

  'packing > takes a note': async (fetch) =>
    (await send(fetch, 'PATCH', '/orders/OR-1', { note: 'Cup is chipped' })).note,

  'tracking > shows where a parcel is': async (fetch) => {
    const { events, carrier } = await send(fetch, 'GET', '/shipments/SH-9');
    const last = events.at(-1);
    return last ? `${carrier}: ${last.what}${last.where ? ` in ${last.where}` : ''}` : 'not collected';
  },

  'orders > cancels one': async (fetch) => (await send(fetch, 'DELETE', '/orders/OR-1')) === null,

  'orders > says why one cannot be cancelled': async (fetch) =>
    send(fetch, 'DELETE', '/orders/locked').then(
      () => 'cancelled',
      (error: Error) => error.message,
    ),
};
