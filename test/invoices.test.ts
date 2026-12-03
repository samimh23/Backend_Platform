import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { v7 } from 'uuid';
import type { buildApp } from '../src/app.js';
import type { SyncEvent } from '../src/modules/sync/sync.schema.js';
import { splitVat } from '../src/shared/money.js';
import { buildTestApp, fakeRepos, publicKey } from './fakes.js';

type App = Awaited<ReturnType<typeof buildApp>>;

/** Factures: from a paid ticket, for a company, numbered apart from receipts. */
describe('invoices', () => {
  let app: App;
  let owner: { token: string; branchId: string };
  let pos: { token: string; deviceId: string };
  let seq = 0;

  beforeEach(async () => {
    app = await buildTestApp(fakeRepos().repos);
    owner = await signup('o@example.com', 'Café');
    const { code } = (await req('POST', `/v1/owner/branches/${owner.branchId}/pairing-codes`, { role: 'hub' })).json();
    pos = (await app.inject({ method: 'POST', url: '/v1/devices/pair', payload: { code, name: 'Comptoir', publicKey } })).json();
    seq = 0;
  });
  afterEach(() => app.close());

  async function signup(email: string, businessName: string) {
    const s = (
      await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email, password: 'correct horse battery', name: 'Owner', businessName } })
    ).json();
    return { token: s.accessToken as string, branchId: s.branches[0].id as string };
  }
  const req = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, token = owner.token) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload && { payload }) });
  const ev = (type: string, entityId: string, payload: Record<string, unknown>): SyncEvent => ({
    id: v7(),
    type,
    version: 1,
    branchId: owner.branchId,
    deviceId: pos.deviceId,
    entityId,
    deviceSeq: ++seq,
    occurredAt: new Date().toISOString(),
    payload,
  });
  const push = (events: SyncEvent[]) =>
    app.inject({ method: 'POST', url: '/v1/sync/push', headers: { authorization: `Device ${pos.token}` }, payload: { events } });

  /** 2 × Express (19 %) with a removed Thé, + Croissant (7 %): 3 900 paid by card. */
  async function paidTicket(opts: { paid?: boolean } = {}) {
    const id = v7();
    const [a, b, c] = [v7(), v7(), v7()];
    await push([
      ev('order.opened', id, { type: 'takeaway' }),
      ev('order.item_added', id, { lineId: a, productId: 'p1', name: 'Express', unitPrice: 1200, qty: 2, vatRateBp: 1900, station: 'bar', modifiers: [] }),
      ev('order.item_added', id, { lineId: b, productId: 'p2', name: 'Croissant', unitPrice: 1500, qty: 1, vatRateBp: 700, station: 'bar', modifiers: [] }),
      ev('order.item_added', id, { lineId: c, productId: 'p3', name: 'Thé', unitPrice: 1800, qty: 1, vatRateBp: 1900, station: 'bar', modifiers: [] }),
      ev('order.item_voided', id, { lineId: c }),
      ...(opts.paid === false
        ? []
        : [
            ev('payment.added', id, { paymentId: v7(), method: 'card', amount: 3900, tendered: 3900, change: 0 }),
            ev('order.closed', id, { receiptNumber: `T1-00000${seq}`, total: 3900, itemCount: 3, vat: [] }),
          ]),
    ]);
    return id;
  }
  const setTaxId = (taxId: string | null) => req('PATCH', `/v1/owner/branches/${owner.branchId}/business`, { taxId, address: '12 rue de Marseille, Tunis' });
  const company = { customerName: 'Société Exemple SARL', customerTaxId: ' 1234567 a/m/000 ', customerAddress: 'Les Berges du Lac' };

  it('makes a facture from a paid ticket: snapshot, VAT, stamp, own numbering', async () => {
    await setTaxId('7654321/B/A/000');
    const orderId = await paidTicket();
    const res = await req('POST', `/v1/owner/orders/${orderId}/invoice`, company);
    expect(res.statusCode).toBe(200);
    const inv = res.json();
    const year = new Date(Date.now() + 3600_000).getUTCFullYear();
    expect(inv).toMatchObject({
      number: `F${year}-0001`,
      orderId,
      customerName: 'Société Exemple SARL',
      customerTaxId: '1234567 A/M/000',
      customerAddress: 'Les Berges du Lac',
      seller: { businessName: 'Café', taxId: '7654321/B/A/000', address: '12 rue de Marseille, Tunis' },
      paymentMethod: 'card',
      totalTtc: 3900,
      stamp: 1000,
      totalDue: 4900,
      orderRefunded: false,
    });
    expect(inv.receiptNumber).toMatch(/^T1-/);
    // The removed Thé is not on it.
    expect(inv.lines.map((l: { name: string; qty: number; total: number }) => [l.name, l.qty, l.total])).toEqual([
      ['Express', 2, 2400],
      ['Croissant', 1, 1500],
    ]);
    expect(inv.vat).toEqual([splitVat(1900, 2400), splitVat(700, 1500)]);
    expect(inv.totalHt + inv.totalVat).toBe(3900);

    // Same facture by ticket and by id; one per ticket.
    expect((await req('GET', `/v1/owner/orders/${orderId}/invoice`)).json().id).toBe(inv.id);
    expect((await req('GET', `/v1/owner/invoices/${inv.id}`)).json().number).toBe(inv.number);
    expect((await req('POST', `/v1/owner/orders/${orderId}/invoice`, company)).json().error.code).toBe('INVOICE_EXISTS');

    // Next one: next number, without stamp.
    const second = await paidTicket();
    const inv2 = (await req('POST', `/v1/owner/orders/${second}/invoice`, { ...company, stamp: false })).json();
    expect(inv2).toMatchObject({ number: `F${year}-0002`, stamp: 0, totalDue: 3900 });

    // List of the year, newest first.
    const list = (await req('GET', `/v1/owner/branches/${owner.branchId}/invoices?from=${year}-01-01&to=${year}-12-31`)).json();
    expect(list.map((i: { number: string }) => i.number)).toEqual([`F${year}-0002`, `F${year}-0001`]);
  });

  it('a later refund shows on the facture (it is not changed)', async () => {
    await setTaxId('7654321/B/A/000');
    const orderId = await paidTicket();
    await req('POST', `/v1/owner/orders/${orderId}/invoice`, company);
    await push([ev('order.refunded', orderId, { reason: 'error', payments: [{ paymentId: v7(), method: 'card', amount: -3900 }] })]);
    const inv = (await req('GET', `/v1/owner/orders/${orderId}/invoice`)).json();
    expect(inv).toMatchObject({ orderRefunded: true, totalTtc: 3900 });
  });

  it('needs a paid ticket and the café matricule fiscal; other cafés see nothing', async () => {
    const orderId = await paidTicket();
    expect((await req('POST', `/v1/owner/orders/${orderId}/invoice`, company)).json().error.code).toBe('BUSINESS_TAX_ID_MISSING');
    await setTaxId('7654321/B/A/000');
    const open = await paidTicket({ paid: false });
    expect((await req('POST', `/v1/owner/orders/${open}/invoice`, company)).json().error.code).toBe('ORDER_NOT_PAID');
    expect((await req('GET', `/v1/owner/orders/${orderId}/invoice`)).json().error.code).toBe('INVOICE_NOT_FOUND');
    expect((await req('POST', `/v1/owner/orders/${orderId}/invoice`, { customerName: 'X', customerTaxId: '' })).statusCode).toBe(400);

    const inv = (await req('POST', `/v1/owner/orders/${orderId}/invoice`, company)).json();
    const other = await signup('x@example.com', 'Autre');
    expect((await req('GET', `/v1/owner/invoices/${inv.id}`, undefined, other.token)).statusCode).toBe(404);
    expect((await req('POST', `/v1/owner/orders/${orderId}/invoice`, company, other.token)).statusCode).toBe(404);
    // Another business starts its own numbering.
    expect(inv.number).toMatch(/-0001$/);
  });
});
