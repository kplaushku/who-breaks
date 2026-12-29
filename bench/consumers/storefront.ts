type Fetch = typeof globalThis.fetch;

const base = 'https://api.tea.example/v1';
const headers = { Authorization: 'Bearer test' };

async function get(fetch: Fetch, path: string) {
  const response = await fetch(base + path, { headers });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`GET ${path}: ${response.status}`);
  return response.json();
}

const price = ({ cents, currency }: { cents: number; currency: string }) => `${(cents / 100).toFixed(2)} ${currency}`;

const STATUS: Record<string, string> = {
  new: 'Received',
  paid: 'Paid',
  packed: 'Packed',
  shipped: 'On its way',
  cancelled: 'Cancelled',
};

interface Category {
  slug: string;
  name: string;
  children: Category[];
}
const menu = ({ slug, name, children }: Category): string =>
  `<li><a href="/c/${slug}">${name}</a>${children.length ? `<ul>${children.map(menu).join('')}</ul>` : ''}</li>`;

export const scenarios: Record<string, (fetch: Fetch) => Promise<unknown>> = {
  'product list > shows names and prices': async (fetch) => {
    const response = await fetch(`${base}/products?category=tea&sort=price`, { headers });
    const { items, page, perPage } = await response.json();
    const total = Number(response.headers.get('X-Total-Count'));
    const cards = items.map((item: { name: string; price: never; stock?: number }) => ({
      title: item.name,
      price: price(item.price),
      badge: item.stock === undefined || item.stock > 5 ? null : `Only ${item.stock} left`,
    }));
    return { cards, pages: Math.ceil(total / perPage), page };
  },

  'product page > converts the price': async (fetch) => {
    const product = await get(fetch, '/products/TEA-1');
    const { rates } = await get(fetch, '/exchange-rates');
    const dollars = (product.price.cents / 100) * rates.USD;
    const stars = '*'.repeat(product.rating ?? 0);
    return `${product.name} ${stars} ${price(product.price)} (about $${dollars.toFixed(2)}) ${product.tags.sort().join(', ')}`;
  },

  'product page > says when a product is gone': async (fetch) => (await get(fetch, '/products/missing')) ?? 'gone',

  'menu > nests the categories': async (fetch) => (await get(fetch, '/categories')).map(menu).join(''),

  'checkout > places an order': async (fetch) => {
    const body = {
      email: 'ada@example.com',
      payment: 'card',
      shipTo: { street: 'Via Roma 1', city: 'Turin', zip: '10121', country: 'IT' },
      lines: [
        { sku: 'TEA-1', quantity: 2, giftWrap: true },
        { sku: 'CUP-4', quantity: 1 },
      ],
    };
    const response = await fetch(`${base}/orders`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': 'order-0001' },
      body: JSON.stringify(body),
    });
    const answer = await response.json();
    if (response.status !== 201) return { error: answer.detail ?? answer.title };
    return { goTo: `/orders/${answer.id}`, paid: price(answer.total) };
  },

  'order page > shows the order': async (fetch) => {
    const order = await get(fetch, '/orders/OR-1');
    const { address, name } = order.customer;
    return [
      `Order ${order.id}: ${STATUS[order.status] ?? 'Unknown'}`,
      `For ${name}, ${address.street}, ${address.zip ?? ''} ${address.city}`,
      ...order.lines.map((line: { sku: string; quantity: number }) => `${line.quantity} x ${line.sku}`),
      ...('discount' in order ? [`Discount: ${price(order.discount)}`] : []),
      `Total: ${price(order.total)}`,
    ];
  },
};
