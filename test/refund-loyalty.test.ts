import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { v7 } from 'uuid';
import type { buildApp } from '../src/app.js';
import type { SyncEvent } from '../src/modules/sync/sync.schema.js';
import { buildTestApp, fakeRepos } from './fakes.js';

type App = Awaited<ReturnType<typeof buildApp>>;
type Fakes = ReturnType<typeof fakeRepos>;

/** A refunded ticket is undone for loyalty, as if it never happened. */
describe('refund and loyalty', () => {
  let app: App;
  let f: Fakes;
  let owner: { token: string; branchId: string };
  let pos: { token: string; deviceId: string; key: KeyObject };
  let leila: { auth: string; id: string };
  let seq = 0;

  const as = (auth: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
    app.inject({ method, url, headers: { authorization: auth }, ...(payload && { payload }) });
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
  const push = (events: SyncEvent[]) => as(`Device ${pos.token}`, 'POST', '/v1/sync/push', { events });

  /** A paid ticket, its receipt code (to claim points), and how to refund it. */
  async function ticket(total: number) {
    const orderId = v7();
    const n = `T1-${String(seq + 1).padStart(6, '0')}`;
    await push([
      ev('order.opened', orderId, { type: 'takeaway' }),
      ev('order.item_added', orderId, { lineId: v7(), productId: 'p', name: 'Café', unitPrice: total, qty: 1, vatRateBp: 1900, modifiers: [] }),
      ev('payment.added', orderId, { paymentId: v7(), method: 'cash', amount: total, tendered: total, change: 0 }),
      ev('order.closed', orderId, { receiptNumber: n, total, itemCount: 1, vat: [] }),
    ]);
    const payload = Buffer.from(JSON.stringify({ o: orderId, d: pos.deviceId, n, t: total, at: Math.floor(Date.now() / 1000) })).toString('base64url');
    const refund = ev('order.refunded', orderId, { reason: 'quality', payments: [{ paymentId: v7(), method: 'cash', amount: -total }] });
    return { orderId, code: `${payload}.${sign(null, Buffer.from(payload), pos.key).toString('base64url')}`, refund };
  }
  const balance = async () => (await as(leila.auth, 'GET', `/v1/customer/points/${owner.branchId}`)).json().balance as number;
  /** The customer shows a code at the counter; the POS redeems it on [orderId]. */
  const redeemAtCounter = async (code: string, orderId: string) =>
    as(`Device ${pos.token}`, 'POST', `/v1/devices/loyalty/redemptions/${code}/redeem`, { orderId });

  beforeEach(async () => {
    f = fakeRepos();
    app = await buildTestApp(f.repos);
    const s = (
      await app.inject({
        method: 'POST',
        url: '/v1/auth/signup',
        payload: { email: 'sami@example.com', password: 'correct horse battery', name: 'Sami', businessName: 'Kahwet Sami' },
      })
    ).json();
    owner = { token: s.accessToken, branchId: s.branches[0].id };
    const { code } = (await as(`Bearer ${owner.token}`, 'POST', `/v1/owner/branches/${owner.branchId}/pairing-codes`, { role: 'hub' })).json();
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const paired = (
      await app.inject({ method: 'POST', url: '/v1/devices/pair', payload: { code, name: 'Caisse', publicKey: publicKey.export({ format: 'jwk' }).x } })
    ).json();
    pos = { token: paired.token, deviceId: paired.deviceId, key: privateKey };
    await as(`Bearer ${owner.token}`, 'PUT', `/v1/owner/branches/${owner.branchId}/loyalty`, {
      enabled: true,
      pointsPerDinar: 1,
      rewards: [{ name: 'Un express offert', points: 10, kind: 'free_product', productId: 'p-express' }],
    });
    const c = (
      await app.inject({ method: 'POST', url: '/v1/customer/auth/signup', payload: { email: 'leila@example.com', password: 'un mot de passe', name: 'Leila' } })
    ).json();
    leila = { auth: `Bearer ${c.accessToken}`, id: c.customer.id };
    seq = 0;
  });
  afterEach(() => app.close());

  it('points spent on a reward on a refunded ticket come back (and its earned points go)', async () => {
    const first = await ticket(12_000);
    await as(leila.auth, 'POST', '/v1/customer/claims', { code: first.code }); // 12 points
    const [reward] = (await as(leila.auth, 'GET', `/v1/customer/points/${owner.branchId}`)).json().rewards;
    const { code } = (await as(leila.auth, 'POST', `/v1/customer/points/${owner.branchId}/redemptions`, { rewardId: reward.id })).json();

    // Second visit: the free express on this ticket, then the ticket is refunded.
    const second = await ticket(3_500);
    expect((await redeemAtCounter(code, second.orderId)).statusCode).toBe(200);
    expect(await balance()).toBe(2);
    await as(leila.auth, 'POST', '/v1/customer/claims', { code: second.code }); // +3
    expect(await balance()).toBe(5);

    await push([second.refund]);
    // As if the 2nd visit never happened: the 3 earned go, the 10 spent come back.
    expect(await balance()).toBe(12);
    const history = (await as(leila.auth, 'GET', `/v1/customer/points/${owner.branchId}`)).json().history;
    expect(history.find((h: { kind: string }) => h.kind === 'redeem_back')).toMatchObject({
      points: 10,
      rewardName: 'Un express offert annulée (ticket remboursé)',
    });

    // The same refund synced again (bad network) changes nothing.
    await push([second.refund]);
    expect(await balance()).toBe(12);
  });

  it('a café gift used on a refunded ticket can be used again (unless it has expired)', async () => {
    const t = await ticket(5_000);
    await as(leila.auth, 'POST', '/v1/customer/claims', { code: t.code, optIn: true });
    await as(`Bearer ${owner.token}`, 'POST', `/v1/owner/branches/${owner.branchId}/gifts`, {
      customerIds: [leila.id],
      name: 'Un express offert',
      kind: 'free_product',
      productId: 'p-express',
      validDays: 7,
    });
    const gifts = async () => (await as(leila.auth, 'GET', '/v1/customer/gifts')).json() as { id: string }[];
    const [gift] = await gifts();
    const { code } = (await as(leila.auth, 'POST', `/v1/customer/gifts/${gift!.id}/code`)).json();

    const visit = await ticket(1_500);
    await redeemAtCounter(code, visit.orderId);
    expect(await gifts()).toEqual([]); // used
    await push([visit.refund]);
    expect((await gifts()).map((g) => g.id)).toEqual([gift!.id]); // usable again
    expect(await balance()).toBe(5); // gifts never cost points

    // Used again, refunded again, but expired meanwhile: it stays used.
    const { code: code2 } = (await as(leila.auth, 'POST', `/v1/customer/gifts/${gift!.id}/code`)).json();
    const visit2 = await ticket(1_500);
    await redeemAtCounter(code2, visit2.orderId);
    f.club.gifts[0]!.expiresAt = new Date(Date.now() - 1000);
    await push([visit2.refund]);
    expect(f.club.gifts[0]!.usedAt).not.toBeNull();
  });

  it('a refund in a later month takes the points back but leaves that past month alone', async () => {
    const t = await ticket(40_000);
    await as(leila.auth, 'POST', '/v1/customer/claims', { code: t.code });
    // The visit was "last month".
    for (const l of f.loyalty.ledger) l.createdAt = new Date(l.createdAt.getTime() - 40 * 86_400_000);
    await push([t.refund]);
    expect(await balance()).toBe(0);
    const mine = (await as(leila.auth, 'GET', `/v1/customer/points/${owner.branchId}`)).json();
    expect(mine.monthSpent).toBe(0); // this month isn't pushed below zero by an old ticket
    expect(f.loyalty.ledger.find((l) => l.kind === 'refund')).toMatchObject({ points: -40, spent: 0 });
  });
});
