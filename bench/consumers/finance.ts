type Fetch = typeof globalThis.fetch;

const base = 'https://api.tea.example/v1';
const headers = { Authorization: 'Bearer test', 'Content-Type': 'application/json' };

export const scenarios: Record<string, (fetch: Fetch) => Promise<unknown>> = {
  'journal > has a line for each invoice line': async (fetch) => {
    const response = await fetch(`${base}/invoices?month=2026-11`, { headers });
    if (!response.ok) throw new Error(`invoices: ${response.status}`);
    const invoices = await response.json();
    if (invoices.length !== Number(response.headers.get('x-total-count'))) throw new Error('there are more pages');
    return invoices.flatMap((invoice: { number: string; lines: { text: string; net: number; account?: string }[] }) =>
      invoice.lines.map(({ text, net, account = '9999' }) =>
        [invoice.number, account, text, (net / 100).toFixed(2)].join(';'),
      ),
    );
  },

  'archive > keeps each invoice as it is': async (fetch) => {
    const response = await fetch(`${base}/invoices?month=2026-11`, { headers });
    return (await response.json()).map((invoice: object) => JSON.stringify(invoice));
  },

  'archive > keeps the head of an order': async (fetch) => {
    const response = await fetch(`${base}/orders/OR-1`, { headers });
    const { lines, customer, ...head } = await response.json();
    return { ...head, customer: customer.id, lines: lines.length };
  },

  'refunds > refunds a damaged cup': async (fetch) => {
    const body = { amount: { cents: 480, currency: 'EUR' }, reason: 'damaged', comment: 'Broken on arrival' };
    const response = await fetch(`${base}/orders/OR-1/refunds`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    if (response.status !== 201) return 'refused';
    const { id, state } = await response.json();
    return state === 'failed' ? 'failed' : `${id} is ${state}`;
  },

  'stock > stores the file': async (fetch) =>
    (await (await fetch(`${base}/stock`, { headers })).text()).trim().split('\n'),
};
