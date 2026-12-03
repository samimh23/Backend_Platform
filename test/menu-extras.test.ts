import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { buildApp } from '../src/app.js';
import { buildTestApp, fakeRepos, publicKey, type FakeCatalogRepo } from './fakes.js';

type App = Awaited<ReturnType<typeof buildApp>>;

/** A tiny real JPEG / PNG header is enough: the server checks the first bytes. */
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 1)]);

describe('menu: product photos and happy hours', () => {
  let app: App;
  let catalog: FakeCatalogRepo;
  let token: string;
  let branchId: string;
  let categoryId: string;
  let productId: string;

  beforeEach(async () => {
    const f = fakeRepos();
    catalog = f.catalog;
    app = await buildTestApp(f.repos);
    const s = (
      await app.inject({
        method: 'POST',
        url: '/v1/auth/signup',
        payload: { email: 'owner@example.com', password: 'correct horse battery', name: 'Owner', businessName: 'Café' },
      })
    ).json();
    token = s.accessToken;
    branchId = s.branches[0].id;
    categoryId = (await req('POST', `/v1/owner/branches/${branchId}/categories`, { name: 'Boissons chaudes' })).json().id;
    productId = (await req('POST', `/v1/owner/branches/${branchId}/products`, { categoryId, name: 'Express', price: 1200 })).json().id;
  });
  afterEach(() => app.close());

  const req = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, t = token) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${t}` }, ...(payload && { payload }) });
  const upload = (body: Buffer, contentType = 'image/jpeg', t = token) =>
    app.inject({ method: 'PUT', url: `/v1/owner/products/${productId}/image`, headers: { authorization: `Bearer ${t}`, 'content-type': contentType }, payload: body });

  async function pairedDevice() {
    const { code } = (await req('POST', `/v1/owner/branches/${branchId}/pairing-codes`, { role: 'hub' })).json();
    return (await app.inject({ method: 'POST', url: '/v1/devices/pair', payload: { code, name: 'Caisse', publicKey } })).json().token as string;
  }
  const pull = (device: string, cursor?: string) =>
    app.inject({ url: `/v1/sync/pull${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, headers: { authorization: `Device ${device}` } });

  it('a photo is uploaded, served publicly with a long cache, replaced and removed', async () => {
    const first = await upload(jpeg);
    expect(first.statusCode).toBe(200);
    const imageId = first.json().imageId as string;
    expect(imageId).toBeTruthy();

    const served = await app.inject({ url: `/v1/images/${imageId}` });
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-type']).toBe('image/jpeg');
    expect(served.headers['cache-control']).toContain('immutable');
    expect(served.rawPayload.equals(jpeg)).toBe(true);

    // The type comes from the file itself, not from the header.
    const second = (await upload(png, 'image/jpeg')).json();
    expect(second.imageId).not.toBe(imageId);
    expect((await app.inject({ url: `/v1/images/${second.imageId}` })).headers['content-type']).toBe('image/png');
    // The old photo is gone.
    expect((await app.inject({ url: `/v1/images/${imageId}` })).statusCode).toBe(404);

    const menu = (await req('GET', `/v1/owner/branches/${branchId}/menu`)).json();
    expect(menu.products[0].imageId).toBe(second.imageId);

    const removed = (await req('DELETE', `/v1/owner/products/${productId}/image`)).json();
    expect(removed.imageId).toBeNull();
    expect(catalog.images.size).toBe(0);
  });

  it('refuses what is not a photo, a too big file, and another café', async () => {
    expect((await upload(Buffer.from('<svg onload=alert(1)>'), 'image/png')).json().error.code).toBe('INVALID_IMAGE');
    const big = Buffer.concat([jpeg, Buffer.alloc(1_000_001)]);
    expect((await upload(big)).statusCode).toBe(413);
    expect((await upload(jpeg, 'text/plain')).statusCode).toBe(400);

    const other = (
      await app.inject({
        method: 'POST',
        url: '/v1/auth/signup',
        payload: { email: 'x@example.com', password: 'correct horse battery', name: 'X', businessName: 'Autre' },
      })
    ).json().accessToken;
    expect((await upload(jpeg, 'image/jpeg', other)).statusCode).toBe(404);
    expect(catalog.images.size).toBe(0);
  });

  it('happy hours: created, checked, listed in the menu and pulled by the POS with photos', async () => {
    const device = await pairedDevice();
    const first = (await pull(device)).json();
    expect(first.happyHours).toEqual([]);

    const bad = await req('POST', `/v1/owner/branches/${branchId}/happy-hours`, {
      name: 'Après-midi',
      days: [1],
      startMinute: 1020,
      endMinute: 900,
      discountBp: 2000,
      categoryIds: [],
    });
    expect(bad.json().error.code).toBe('INVALID_HOURS');

    const hh = (
      await req('POST', `/v1/owner/branches/${branchId}/happy-hours`, {
        name: ' Après-midi ',
        days: [5, 1, 2, 1],
        startMinute: 900,
        endMinute: 1020,
        discountBp: 2000,
        categoryIds: [categoryId],
      })
    ).json();
    expect(hh).toMatchObject({ name: 'Après-midi', days: [1, 2, 5], startMinute: 900, endMinute: 1020, discountBp: 2000, categoryIds: [categoryId], active: true });

    await upload(jpeg);
    const next = (await pull(device, first.cursor)).json();
    expect(next.happyHours).toEqual([expect.objectContaining({ id: hh.id, discountBp: 2000, deleted: false })]);
    expect(next.products).toEqual([expect.objectContaining({ id: productId, imageId: expect.any(String) })]);

    // Turned off, then deleted: the POS learns both.
    expect((await req('PATCH', `/v1/owner/happy-hours/${hh.id}`, { active: false })).json().active).toBe(false);
    expect((await req('PATCH', `/v1/owner/happy-hours/${hh.id}`, { endMinute: 800 })).json().error.code).toBe('INVALID_HOURS');
    await req('DELETE', `/v1/owner/happy-hours/${hh.id}`);
    const last = (await pull(device, next.cursor)).json();
    expect(last.happyHours).toEqual([expect.objectContaining({ id: hh.id, deleted: true })]);
    expect((await req('GET', `/v1/owner/branches/${branchId}/menu`)).json().happyHours).toEqual([]);

    // A category of another café is refused.
    const res = await req('POST', `/v1/owner/branches/${branchId}/happy-hours`, {
      name: 'X',
      days: [1],
      startMinute: 0,
      endMinute: 60,
      discountBp: 1000,
      categoryIds: ['01890000-0000-7000-8000-000000000000'],
    });
    expect(res.json().error.code).toBe('CATEGORY_NOT_FOUND');
  });
});
