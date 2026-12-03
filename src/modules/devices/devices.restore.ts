import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type, type Static } from '@sinclair/typebox';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { cashMovements, cashSessions, salesOrderLines, salesOrders, salesPayments } from '../../db/schema.js';
import type { DeviceContext } from './devices.service.js';

/**
 * A replacement main POS starts with an empty database: this gives it back what was
 * still open on the old one when it was last synced — tickets not paid yet and cash
 * drawers not closed yet — so the café carries on where it stopped.
 */

const Nullable = <T extends ReturnType<typeof Type.String>>(t: T) => Type.Union([t, Type.Null()]);

export const RestoreResult = Type.Object({
  openOrders: Type.Array(
    Type.Object({
      id: Type.String(),
      type: Type.String(),
      openedAt: Type.String(),
      tableId: Nullable(Type.String()),
      tableName: Nullable(Type.String()),
      lines: Type.Array(
        Type.Object({
          id: Type.String(),
          productId: Type.String(),
          name: Type.String(),
          unitPrice: Type.Integer(),
          modifiersPrice: Type.Integer(),
          modifiers: Type.Unknown(),
          qty: Type.Integer(),
          vatRateBp: Type.Integer(),
          voided: Type.Boolean(),
          discountType: Nullable(Type.String()),
          discountValue: Type.Integer(),
          discountReason: Nullable(Type.String()),
          discountApprovedBy: Nullable(Type.String()),
        }),
      ),
      /** Part payments already taken (split bill). */
      payments: Type.Array(
        Type.Object({ id: Type.String(), method: Type.String(), amount: Type.Integer(), tendered: Type.Integer(), changeGiven: Type.Integer(), createdAt: Type.String() }),
      ),
    }),
  ),
  openCashSessions: Type.Array(
    Type.Object({
      id: Type.String(),
      drawerId: Type.String(),
      openedAt: Type.String(),
      openedBy: Nullable(Type.String()),
      openingFloat: Type.Integer(),
      movements: Type.Array(
        Type.Object({ id: Type.String(), type: Type.String(), amount: Type.Integer(), reason: Type.String(), staffId: Nullable(Type.String()), createdAt: Type.String() }),
      ),
    }),
  ),
});
export type RestoreResult = Static<typeof RestoreResult>;

export interface RestoreRepo {
  open(branchId: string): Promise<RestoreResult>;
}

export class DrizzleRestoreRepo implements RestoreRepo {
  constructor(private readonly db: Db) {}

  async open(branchId: string): Promise<RestoreResult> {
    const [orders, sessions] = await Promise.all([
      this.db
        .select()
        .from(salesOrders)
        .where(and(eq(salesOrders.branchId, branchId), eq(salesOrders.status, 'open')))
        .orderBy(asc(salesOrders.openedAt)),
      this.db
        .select()
        .from(cashSessions)
        .where(and(eq(cashSessions.branchId, branchId), eq(cashSessions.status, 'open')))
        .orderBy(asc(cashSessions.openedAt)),
    ]);
    const orderIds = orders.map((o) => o.id);
    const sessionIds = sessions.map((s) => s.id);
    const [lines, payments, movements] = await Promise.all([
      orderIds.length ? this.db.select().from(salesOrderLines).where(inArray(salesOrderLines.orderId, orderIds)) : [],
      orderIds.length ? this.db.select().from(salesPayments).where(inArray(salesPayments.orderId, orderIds)) : [],
      sessionIds.length ? this.db.select().from(cashMovements).where(inArray(cashMovements.sessionId, sessionIds)) : [],
    ]);
    return {
      openOrders: orders.map((o) => ({
        id: o.id,
        type: o.type,
        openedAt: o.openedAt.toISOString(),
        tableId: o.tableId,
        tableName: o.tableName,
        lines: lines
          .filter((l) => l.orderId === o.id)
          .map((l) => ({
            id: l.id,
            productId: l.productId,
            name: l.name,
            unitPrice: l.unitPrice,
            modifiersPrice: l.modifiersPrice,
            modifiers: l.modifiers,
            qty: l.qty,
            vatRateBp: l.vatRateBp,
            voided: l.voided,
            discountType: l.discountType,
            discountValue: l.discountValue,
            discountReason: l.discountReason,
            discountApprovedBy: l.discountApprovedBy,
          })),
        payments: payments
          .filter((p) => p.orderId === o.id)
          .map((p) => ({ id: p.id, method: p.method, amount: p.amount, tendered: p.tendered, changeGiven: p.changeGiven, createdAt: p.createdAt.toISOString() })),
      })),
      openCashSessions: sessions.map((s) => ({
        id: s.id,
        drawerId: s.drawerDeviceId,
        openedAt: s.openedAt.toISOString(),
        openedBy: s.openedBy,
        openingFloat: s.openingFloat,
        movements: movements
          .filter((m) => m.sessionId === s.id)
          .map((m) => ({ id: m.id, type: m.type, amount: m.amount, reason: m.reason, staffId: m.staffId, createdAt: m.createdAt.toISOString() })),
      })),
    };
  }
}

export class RestoreService {
  constructor(private readonly repo: RestoreRepo) {}
  open(device: DeviceContext): Promise<RestoreResult> {
    return this.repo.open(device.branchId);
  }
}

export const restoreRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.get('/v1/devices/restore', { schema: { response: { 200: RestoreResult } }, preHandler: app.requireDevice }, (req) =>
    app.services.restore.open(req.device),
  );
};
