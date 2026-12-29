const API = 'https://tickets.example';

const price = new Intl.NumberFormat('en', { style: 'currency', currency: 'EUR' });

export const createWebsite = (fetch: typeof globalThis.fetch) => ({
  async listing(city: string): Promise<string[]> {
    const response = await fetch(`${API}/events?city=${encodeURIComponent(city)}`);
    const events = await response.json();
    return events
      .filter((event: { status: string }) => event.status !== 'cancelled')
      .map((event: { title: string; price: number; venue: { name: string } }) => {
        const { title, venue } = event;
        return `${title} at ${venue.name}, ${event.price === 0 ? 'free' : price.format(event.price)}`;
      });
  },

  async book(eventId: string, email: string, seats: number): Promise<string> {
    const response = await fetch(`${API}/events/${eventId}/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, seats, payment: 'card' }),
    });
    if (!response.ok) throw new Error('This event cannot be booked');
    return (await response.json()).code;
  },
});
