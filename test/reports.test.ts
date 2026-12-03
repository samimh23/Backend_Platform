import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { v7 } from 'uuid';
import type { buildApp } from '../src/app.js';
import type { SyncEvent } from '../src/modules/sync/sync.schema.js';
import { splitVat } from '../src/shared/money.js';
import { buildTestApp, fakeRepos, publicKey } from './fakes.js';

type App = Awaited<ReturnType<typeof buildApp>>;

/** Reports for the accountant: a period of days, every split the declarations need. */
describe('reports', () => {
  let app: App;
  let owner: { token: string; branchId: string };
  let pos: { token: string; deviceId: string };
  let riadh: string;
  let amel: string;
  let seq = 0;

  beforeEach(async () => {
    app = await buildTestApp(fakeRepos().repos);
    const s = (
      await app.inject({
        method: 'POST',
        url: '/v1/auth/signup',
        payload: { email: 'o@example.com', password: 'correct horse battery', name: 'Owner', businessName: 'Café' },
      })
    ).json();
    owner = { token: s.accessToken, branchId: s.branches[0].id };
    const { code } = (await req('POST', `/v1/owner/branches/${owner.branchId}/pairing-codes`, { role: 'hub' })).json();
    pos = (await app.inject({ method: 'POST', url: '/v1/devices/pair', payload: { code, name: 'Comptoir', publicKey } })).json();
    riadh = (await req('POST', `/v1/owner/branches/${owner.branchId}/staff`, { name: 'Riadh', role: 'cashier', pin: '2580' })).json().id;
    amel = (await req('POST', `/v1/owner/branches/${owner.branchId}/staff`, { name: 'Amel', role: 'server', pin: '1470' })).json().id;
    seq = 0;
  });
  afterEach(() => app.close());

  const req = (method: 'GET' | 'POST', url: string, payload?: object, token = owner.token) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload && { payload }) });
  const ev = (type: string, entityId: string, payload: Record<string, unknown>, at: Date, staffId: string | null): SyncEvent => ({
    id: v7(),
    type,
    version: 1,
    branchId: owner.branchId,
    deviceId: pos.deviceId,
    staffId,
    entityId,
    deviceSeq: ++seq,
    occurredAt: at.toISOString(),
    payload,
  });
  const push = (events: SyncEvent[]) =>
    app.inject({ method: 'POST', url: '/v1/sync/push', headers: { authorization: `Device ${pos.token}` }, payload: { events } });

  /** One paid ticket: [name, unit price, vat bp, qty] lines, paid by [method] at [at] (UTC). */
  function ticket(at: string, staff: string, method: 'cash' | 'card', lines: [string, number, number, number][], discount?: number) {
    const id = v7();
    const t = new Date(at);
    const total = lines.reduce((s, [, p, , q]) => s + p * q, 0) - (discount ?? 0);
    const lineIds = lines.map(() => v7());
    return {
      id,
      events: [
        ev('order.opened', id, { type: 'takeaway' }, t, staff),
        ...lines.map(([name, unitPrice, vatRateBp, qty], i) =>
          ev('order.item_added', id, { lineId: lineIds[i], productId: `p-${name}`, name, unitPrice, qty, vatRateBp, station: 'bar', modifiers: [] }, t, staff),
        ),
        ...(discount
          ? [ev('order.item_discounted', id, { reason: 'geste', lines: [{ lineId: lineIds[0], type: 'amount', value: discount }] }, t, staff)]
          : []),
        ev('payment.added', id, { paymentId: v7(), method, amount: total, tendered: total, change: 0 }, t, staff),
        ev('order.closed', id, { receiptNumber: `T1-${seq}`, total, itemCount: lines.reduce((s, l) => s + l[3], 0), vat: [] }, t, staff),
      ],
    };
  }

  it('a month: totals, VAT by rate, days, products, payments, staff, closings', async () => {
    const a = ticket('2026-11-02T08:00:00Z', riadh, 'cash', [['Express', 1200, 1900, 2], ['Croissant', 1500, 700, 1]]);
    const b = ticket('2026-11-02T10:00:00Z', amel, 'card', [['Cappuccino', 3500, 1900, 1]], 500);
    // 30 Nov at 23:30 Tunis time = 22:30 UTC: still November.
    const c = ticket('2026-11-30T22:30:00Z', riadh, 'cash', [['Express', 1200, 1900, 1]]);
    // 1 Dec at 00:30 Tunis time = 30 Nov 23:30 UTC: December, not in the report.
    const d = ticket('2026-11-30T23:30:00Z', riadh, 'cash', [['Express', 1200, 1900, 5]]);
    // Refunded later: counted as a refund, not as revenue.
    const r = ticket('2026-11-03T09:00:00Z', amel, 'cash', [['Thé', 1800, 1900, 1]]);
    const session = v7();
    await push([
      ...a.events,
      ...b.events,
      ...c.events,
      ...d.events,
      ...r.events,
      ev('order.refunded', r.id, { reason: 'Erreur', payments: [{ paymentId: v7(), method: 'cash', amount: -1800 }] }, new Date('2026-11-03T09:10:00Z'), riadh),
      ev('cash_session.opened', session, { drawerId: pos.deviceId, openingFloat: 50_000 }, new Date('2026-11-02T07:00:00Z'), riadh),
      ev(
        'cash_session.closed',
        session,
        { countedCash: 52_400, expectedCash: 52_400, difference: 0, cashSales: 3900, cardSales: 3000, cashIn: 0, cashOut: 0, ticketCount: 2, note: null },
        new Date('2026-11-02T20:00:00Z'),
        riadh,
      ),
    ]).then((res) => expect(res.json().rejected).toEqual([]));

    const res = await req('GET', `/v1/owner/branches/${owner.branchId}/reports?from=2026-11-01&to=2026-11-30`);
    expect(res.statusCode).toBe(200);
    const rep = res.json();

    // a = 3900, b = 3500 − 500 = 3000, c = 1200
    expect(rep.totals).toMatchObject({ tickets: 3, revenue: 8100, averageTicket: 2700, items: 5 });
    expect(rep.totals.discounts).toEqual({ amount: 500, lines: 1 });
    expect(rep.totals.refunds).toEqual({ count: 1, amount: 1800 });
    // 19 %: 2400 + 3000 + 1200 = 6600; 7 %: 1500
    expect(rep.vat).toEqual([splitVat(1900, 6600), splitVat(700, 1500)]);
    expect(rep.totals.ht + rep.totals.vat).toBe(8100);

    expect(rep.byMonth).toEqual([{ month: '2026-11', tickets: 3, revenue: 8100, ht: rep.totals.ht, vat: rep.totals.vat }]);
    expect(rep.byDay.map((x: { date: string; tickets: number; revenue: number }) => [x.date, x.tickets, x.revenue])).toEqual([
      ['2026-11-02', 2, 6900],
      ['2026-11-30', 1, 1200],
    ]);
    expect(rep.byProduct.map((p: { name: string; qty: number; revenue: number }) => [p.name, p.qty, p.revenue])).toEqual([
      ['Express', 3, 3600],
      ['Cappuccino', 1, 3000],
      ['Croissant', 1, 1500],
    ]);
    expect(rep.byPaymentMethod).toEqual([
      { method: 'cash', amount: 5100, count: 2 },
      { method: 'card', amount: 3000, count: 1 },
    ]);
    expect(rep.byStaff).toEqual([
      { staffId: riadh, name: 'Riadh', tickets: 2, revenue: 5100 },
      { staffId: amel, name: 'Amel', tickets: 1, revenue: 3000 },
    ]);
    expect(rep.closings).toHaveLength(1);
    expect(rep.closings[0]).toMatchObject({ status: 'closed', openedBy: 'Riadh', closedBy: 'Riadh', cashSales: 3900 });

    // The next month starts with ticket d.
    const dec = (await req('GET', `/v1/owner/branches/${owner.branchId}/reports?from=2026-12-01&to=2026-12-31`)).json();
    expect(dec.totals).toMatchObject({ tickets: 1, revenue: 6000 });
    expect(dec.closings).toEqual([]);
  });

  it('a whole year splits by month', async () => {
    const a = ticket('2026-01-15T10:00:00Z', riadh, 'cash', [['Express', 1200, 1900, 1]]);
    const b = ticket('2026-03-15T10:00:00Z', riadh, 'cash', [['Express', 1200, 1900, 2]]);
    await push([...a.events, ...b.events]);
    const rep = (await req('GET', `/v1/owner/branches/${owner.branchId}/reports?from=2026-01-01&to=2026-12-31`)).json();
    expect(rep.byMonth.map((m: { month: string; revenue: number }) => [m.month, m.revenue])).toEqual([
      ['2026-01', 1200],
      ['2026-03', 2400],
    ]);
  });

  it('rejects a backwards or too-long period, and other cafés', async () => {
    const url = (q: string) => `/v1/owner/branches/${owner.branchId}/reports?${q}`;
    expect((await req('GET', url('from=2026-11-30&to=2026-11-01'))).json().error.code).toBe('INVALID_RANGE');
    expect((await req('GET', url('from=2025-01-01&to=2026-06-01'))).json().error.code).toBe('INVALID_RANGE');
    expect((await req('GET', url('from=2026-11-01'))).statusCode).toBe(400);

    const other = (
      await app.inject({
        method: 'POST',
        url: '/v1/auth/signup',
        payload: { email: 'x@example.com', password: 'correct horse battery', name: 'X', businessName: 'Autre' },
      })
    ).json();
    const res = await req('GET', url('from=2026-11-01&to=2026-11-30'), undefined, other.accessToken);
    expect(res.statusCode).toBe(404);
  });
});
