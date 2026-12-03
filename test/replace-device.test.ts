import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { v7 } from 'uuid';
import type { buildApp } from '../src/app.js';
import type { SyncEvent } from '../src/modules/sync/sync.schema.js';
import { TokenService } from '../src/shared/tokens.js';
import { buildTestApp, fakeRepos, publicKey, testAuthConfig, type FakeAuthRepo } from './fakes.js';

type App = Awaited<ReturnType<typeof buildApp>>;

/** A broken or lost POS: the new one takes its identity and carries on where it stopped. */
describe('replacing a POS', () => {
  let app: App;
  let auth: FakeAuthRepo;
  let owner: { token: string; branchId: string };
  let hub: { token: string; deviceId: string; deviceCode: string };
  let seq = 0;

  beforeEach(async () => {
    const f = fakeRepos();
    auth = f.auth;
    app = await buildTestApp(f.repos);
    owner = await signup('o@example.com');
    const { code } = (await req('POST', `/v1/owner/branches/${owner.branchId}/pairing-codes`, { role: 'hub' })).json();
    hub = (await pair(code, 'Caisse principale')).json();
    seq = 0;
  });
  afterEach(() => app.close());

  async function signup(email: string) {
    const s = (
      await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email, password: 'correct horse battery', name: 'O', businessName: 'Café' } })
    ).json();
    return { token: s.accessToken as string, branchId: s.branches[0].id as string };
  }
  const req = (method: 'GET' | 'POST', url: string, payload?: object, token = owner.token) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload && { payload }) });
  const pair = (code: string, name: string) => app.inject({ method: 'POST', url: '/v1/devices/pair', payload: { code, name, publicKey } });
  const ev = (type: string, entityId: string, payload: Record<string, unknown>, s = ++seq): SyncEvent => ({
    id: v7(),
    type,
    version: 1,
    branchId: owner.branchId,
    deviceId: hub.deviceId,
    entityId,
    deviceSeq: s,
    occurredAt: new Date().toISOString(),
    payload,
  });
  const push = (token: string, events: SyncEvent[]) =>
    app.inject({ method: 'POST', url: '/v1/sync/push', headers: { authorization: `Device ${token}` }, payload: { events } });
  const line = (lineId: string, name: string, unitPrice: number) => ({ lineId, productId: `p-${name}`, name, unitPrice, qty: 1, vatRateBp: 1900, station: 'bar', modifiers: [] });

  /** Three paid tickets, one still open with a part payment, a drawer still open. */
  async function aMorning() {
    const events: SyncEvent[] = [];
    for (let i = 1; i <= 3; i++) {
      const id = v7();
      events.push(
        ev('order.opened', id, { type: 'takeaway' }),
        ev('order.item_added', id, line(v7(), 'Express', 1200)),
        ev('payment.added', id, { paymentId: v7(), method: 'cash', amount: 1200, tendered: 1200, change: 0 }),
        ev('order.closed', id, { receiptNumber: `${hub.deviceCode}-00000${i}`, total: 1200, itemCount: 1, vat: [] }),
      );
    }
    const open = v7();
    const session = v7();
    events.push(
      ev('order.opened', open, { type: 'table', tableId: v7(), tableName: 'T4' }),
      ev('order.item_added', open, line(v7(), 'Cappuccino', 3500)),
      ev('order.item_added', open, line(v7(), 'Thé', 1800)),
      ev('payment.added', open, { paymentId: v7(), method: 'card', amount: 1800, tendered: 1800, change: 0 }),
      ev('cash_session.opened', session, { drawerId: hub.deviceId, openingFloat: 50_000 }),
      ev('cash.moved', session, { movementId: v7(), type: 'out', amount: 5000, reason: 'Pain' }),
    );
    const res = (await push(hub.token, events)).json();
    expect(res.rejected).toEqual([]);
    return { open, session };
  }

  it('the new POS gets the same identity, continues numbering, and the old one is locked out', async () => {
    const { open, session } = await aMorning();
    const lastSeq = seq;

    const code = (await req('POST', `/v1/owner/devices/${hub.deviceId}/replace`)).json();
    expect(code).toMatchObject({ role: 'hub', replacesDeviceId: hub.deviceId });
    // The code shows in the list of waiting codes, with what it replaces.
    const codes = (await req('GET', `/v1/owner/branches/${owner.branchId}/pairing-codes`)).json();
    expect(codes).toContainEqual(expect.objectContaining({ code: code.code, replacesDeviceId: hub.deviceId }));

    const res = await pair(code.code, 'Nouveau PC');
    expect(res.statusCode).toBe(200);
    const fresh = res.json();
    expect(fresh).toMatchObject({ deviceId: hub.deviceId, deviceCode: hub.deviceCode, role: 'hub', restore: { lastSeq, lastReceiptSeq: 3 } });
    expect(fresh.token).not.toBe(hub.token);

    // Old hardware: token refused. New one: works, and its next event follows without a gap.
    expect((await app.inject({ url: '/v1/devices/me', headers: { authorization: `Device ${hub.token}` } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/v1/devices/me', headers: { authorization: `Device ${fresh.token}` } })).statusCode).toBe(200);
    const next = (await push(fresh.token, [ev('order.opened', v7(), { type: 'takeaway' }, lastSeq + 1)])).json();
    expect(next.rejected).toEqual([]);
    expect(next.accepted).toHaveLength(1);

    // Still one device in the list, renamed; the code is used.
    const list = (await req('GET', `/v1/owner/branches/${owner.branchId}/devices`)).json();
    expect(list.map((d: { code: string; name: string }) => [d.code, d.name])).toEqual([[hub.deviceCode, 'Nouveau PC']]);
    expect((await pair(code.code, 'Encore')).json().error.code).toBe('PAIRING_CODE_INVALID');

    // What was still open comes back to the new main POS.
    const restore = (await app.inject({ url: '/v1/devices/restore', headers: { authorization: `Device ${fresh.token}` } })).json();
    expect(restore.openOrders.map((o: { id: string }) => o.id)).toContain(open);
    const o = restore.openOrders.find((x: { id: string }) => x.id === open);
    expect(o).toMatchObject({ type: 'table', tableName: 'T4' });
    expect(o.lines.map((l: { name: string }) => l.name)).toEqual(['Cappuccino', 'Thé']);
    expect(o.payments).toEqual([expect.objectContaining({ method: 'card', amount: 1800 })]);
    expect(restore.openCashSessions).toEqual([
      expect.objectContaining({ id: session, drawerId: hub.deviceId, openingFloat: 50_000, movements: [expect.objectContaining({ type: 'out', amount: 5000, reason: 'Pain' })] }),
    ]);
  });

  it('a disabled (stolen) POS is unlocked on its replacement; a new device has no restore info', async () => {
    await app.inject({ method: 'PATCH', url: `/v1/owner/devices/${hub.deviceId}`, headers: { authorization: `Bearer ${owner.token}` }, payload: { disabled: true } });
    const code = (await req('POST', `/v1/owner/devices/${hub.deviceId}/replace`)).json();
    const fresh = (await pair(code.code, 'Nouveau')).json();
    expect(fresh.restore).toEqual({ lastSeq: 0, lastReceiptSeq: 0 });
    expect((await app.inject({ url: '/v1/devices/me', headers: { authorization: `Device ${fresh.token}` } })).statusCode).toBe(200);

    const { code: plain } = (await req('POST', `/v1/owner/branches/${owner.branchId}/pairing-codes`, { role: 'pos' })).json();
    const tablet = (await pair(plain, 'Tablette')).json();
    expect(tablet).toMatchObject({ deviceCode: 'T2', restore: null });
  });

  it('only the owner of the café can replace a POS', async () => {
    const u = auth.users[0]!;
    auth.users.push({ ...u, id: 'manager-1', email: 'm@example.com', role: 'manager' });
    const manager = new TokenService(testAuthConfig.jwtSecret, 900).signAccess({ sub: 'manager-1', tenantId: u.tenantId, role: 'manager' });
    expect((await req('POST', `/v1/owner/devices/${hub.deviceId}/replace`, undefined, manager)).json().error.code).toBe('FORBIDDEN');
    const other = await signup('x@example.com');
    expect((await req('POST', `/v1/owner/devices/${hub.deviceId}/replace`, undefined, other.token)).statusCode).toBe(404);
  });
});
