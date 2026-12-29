interface Booking {
  code: string;
  status: string;
  holder: { name: string };
  seats: { row: string; number: number }[];
}

export function createScanner(fetch: typeof globalThis.fetch) {
  const kept = new Map<string, Booking>();
  return {
    async scan(code: string): Promise<string> {
      const response = await fetch(`https://tickets.example/bookings/${code}`).catch(() => undefined);
      if (response?.status === 404) return 'Unknown ticket';
      const booking: Booking | undefined = response ? await response.json() : kept.get(code);
      if (!booking) return 'Offline, and not seen before';
      kept.set(code, { ...booking, seats: booking.seats.map((seat) => ({ ...seat })) });
      if (booking.status !== 'valid') return `Not valid: ${booking.status}`;
      return `${booking.holder.name}: ${booking.seats.map(({ row, number }) => row.toUpperCase() + number).join(', ')}`;
    },
  };
}
