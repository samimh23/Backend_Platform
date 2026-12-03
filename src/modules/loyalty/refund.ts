import { and, eq, gt, gte, isNull, lt, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { loyaltyGifts, loyaltyLedger, loyaltyMilestoneAwards, loyaltyPrograms } from '../../db/schema.js';
import { newId } from '../../shared/ids.js';
import { dt } from '../notifications/sales-notices.js';
import { tunisMonth, type LoyaltyProgramView, type Milestone } from './loyalty.js';

/**
 * A refunded ticket is undone for loyalty, as if it never happened:
 * 1. points earned with its receipt are taken back (and its spending leaves the month);
 * 2. points spent on a reward on that ticket come back;
 * 3. a café gift used on it can be used again (if it hasn't expired);
 * 4. a monthly milestone the customer no longer reaches is taken back
 *    (bonus points removed, or the unused milestone gift removed).
 * Safe to run twice (sync retries): each step happens once.
 */

type LedgerKind = 'earn' | 'redeem' | 'refund' | 'bonus' | 'redeem_back';

export interface LedgerInsert {
  customerId: string;
  branchId: string;
  points: number;
  spent: number;
  kind: LedgerKind;
  orderId: string | null;
  receiptNumber: string | null;
  rewardName: string | null;
  createdAt: Date;
}

/** What reversing needs — the database (in the sync transaction) or the test fakes. */
export interface LoyaltyRefundStore {
  earnOf(orderId: string): Promise<{ customerId: string; branchId: string; points: number; spent: number; receiptNumber: string | null; createdAt: Date } | null>;
  /** false if an entry of this kind already exists for this ticket (already undone). */
  insertOnce(e: LedgerInsert): Promise<boolean>;
  redeemedOn(orderId: string): Promise<{ customerId: string; branchId: string; points: number; rewardName: string | null }[]>;
  /** Gifts used on this ticket become usable again, if still valid. */
  releaseGifts(orderId: string, now: Date): Promise<void>;
  program(branchId: string): Promise<LoyaltyProgramView | null>;
  spentBetween(customerId: string, branchId: string, from: Date, to: Date): Promise<number>;
  awards(customerId: string, branchId: string, month: string): Promise<string[]>;
  removeAward(customerId: string, branchId: string, milestoneId: string, month: string): Promise<void>;
  /** The milestone's gift of this month, if not used yet. */
  removeUnusedMilestoneGift(customerId: string, branchId: string, milestoneId: string, since: Date): Promise<void>;
}

export async function reverseLoyaltyForRefund(s: LoyaltyRefundStore, orderId: string, refundedAt: Date): Promise<void> {
  // 1. Points earned with this receipt.
  const earn = await s.earnOf(orderId);
  // A refund in a later month doesn't change a month already over.
  const sameMonth = !!earn && tunisMonth(earn.createdAt).month === tunisMonth(refundedAt).month;
  if (earn) {
    const first = await s.insertOnce({
      customerId: earn.customerId,
      branchId: earn.branchId,
      points: -earn.points,
      spent: sameMonth ? -earn.spent : 0,
      kind: 'refund',
      orderId,
      receiptNumber: earn.receiptNumber,
      rewardName: null,
      createdAt: refundedAt,
    });
    if (!first) return; // this refund was already applied
  }

  // 2. Points spent on rewards on this ticket come back.
  const redeemed = await s.redeemedOn(orderId);
  const byCustomer = new Map<string, { branchId: string; points: number; names: string[] }>();
  for (const r of redeemed) {
    const c = byCustomer.get(r.customerId) ?? { branchId: r.branchId, points: 0, names: [] };
    c.points += r.points;
    if (r.rewardName) c.names.push(r.rewardName);
    byCustomer.set(r.customerId, c);
  }
  for (const [customerId, c] of byCustomer) {
    if (c.points <= 0) continue;
    await s.insertOnce({
      customerId,
      branchId: c.branchId,
      points: c.points,
      spent: 0,
      kind: 'redeem_back',
      orderId,
      receiptNumber: null,
      rewardName: `${c.names.join(', ') || 'Récompense'} annulée (ticket remboursé)`,
      createdAt: refundedAt,
    });
  }

  // 3. A gift used on this ticket can be used again.
  await s.releaseGifts(orderId, refundedAt);

  // 4. Monthly milestones this ticket helped reach, and the customer no longer reaches.
  if (!earn || !sameMonth || earn.spent <= 0) return;
  const program = await s.program(earn.branchId);
  if (!program?.milestonesEnabled) return;
  const { month, from, to } = tunisMonth(refundedAt);
  const after = await s.spentBetween(earn.customerId, earn.branchId, from, to);
  for (const id of await s.awards(earn.customerId, earn.branchId, month)) {
    const m = (program.milestones as Milestone[]).find((x) => x.id === id);
    if (!m || m.spend <= after) continue; // still reached (or no longer configured)
    await s.removeAward(earn.customerId, earn.branchId, m.id, month);
    if (m.kind === 'points') {
      await s.insertOnce({
        customerId: earn.customerId,
        branchId: earn.branchId,
        points: -(m.points ?? 0),
        spent: 0,
        kind: 'bonus',
        orderId: null,
        receiptNumber: null,
        rewardName: `Palier ${dt(m.spend)} annulé (ticket remboursé)`,
        createdAt: refundedAt,
      });
    } else {
      await s.removeUnusedMilestoneGift(earn.customerId, earn.branchId, m.id, from);
    }
  }
}

/** A Drizzle transaction (the sync one). */
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** The real store, inside the sync transaction. */
export function drizzleRefundStore(tx: Tx): LoyaltyRefundStore {
  return {
    async earnOf(orderId) {
      const [e] = await tx
        .select({
          customerId: loyaltyLedger.customerId,
          branchId: loyaltyLedger.branchId,
          points: loyaltyLedger.points,
          spent: loyaltyLedger.spent,
          receiptNumber: loyaltyLedger.receiptNumber,
          createdAt: loyaltyLedger.createdAt,
        })
        .from(loyaltyLedger)
        .where(and(eq(loyaltyLedger.orderId, orderId), eq(loyaltyLedger.kind, 'earn')));
      return e ?? null;
    },
    async insertOnce(e) {
      const rows = await tx
        .insert(loyaltyLedger)
        .values({ id: newId(), ...e })
        .onConflictDoNothing()
        .returning({ id: loyaltyLedger.id });
      return rows.length === 1;
    },
    redeemedOn(orderId) {
      return tx
        .select({
          customerId: loyaltyLedger.customerId,
          branchId: loyaltyLedger.branchId,
          points: sql<number>`-${loyaltyLedger.points}`.mapWith(Number),
          rewardName: loyaltyLedger.rewardName,
        })
        .from(loyaltyLedger)
        .where(and(eq(loyaltyLedger.orderId, orderId), eq(loyaltyLedger.kind, 'redeem')));
    },
    async releaseGifts(orderId, now) {
      await tx
        .update(loyaltyGifts)
        .set({ usedAt: null, orderId: null })
        .where(and(eq(loyaltyGifts.orderId, orderId), gt(loyaltyGifts.expiresAt, now)));
    },
    async program(branchId) {
      const [p] = await tx.select().from(loyaltyPrograms).where(eq(loyaltyPrograms.branchId, branchId));
      return p
        ? {
            enabled: p.enabled,
            pointsEnabled: p.pointsEnabled,
            pointsPerDinar: p.pointsPerDinar,
            rewards: p.rewards as LoyaltyProgramView['rewards'],
            milestonesEnabled: p.milestonesEnabled,
            milestones: p.milestones as Milestone[],
          }
        : null;
    },
    async spentBetween(customerId, branchId, from, to) {
      const [r] = await tx
        .select({ n: sql<number>`coalesce(sum(${loyaltyLedger.spent}), 0)::int` })
        .from(loyaltyLedger)
        .where(
          and(
            eq(loyaltyLedger.customerId, customerId),
            eq(loyaltyLedger.branchId, branchId),
            gte(loyaltyLedger.createdAt, from),
            lt(loyaltyLedger.createdAt, to),
          ),
        );
      return Number(r?.n ?? 0);
    },
    async awards(customerId, branchId, month) {
      const rows = await tx
        .select({ id: loyaltyMilestoneAwards.milestoneId })
        .from(loyaltyMilestoneAwards)
        .where(
          and(
            eq(loyaltyMilestoneAwards.customerId, customerId),
            eq(loyaltyMilestoneAwards.branchId, branchId),
            eq(loyaltyMilestoneAwards.month, month),
          ),
        );
      return rows.map((r) => r.id);
    },
    async removeAward(customerId, branchId, milestoneId, month) {
      await tx
        .delete(loyaltyMilestoneAwards)
        .where(
          and(
            eq(loyaltyMilestoneAwards.customerId, customerId),
            eq(loyaltyMilestoneAwards.branchId, branchId),
            eq(loyaltyMilestoneAwards.milestoneId, milestoneId),
            eq(loyaltyMilestoneAwards.month, month),
          ),
        );
    },
    async removeUnusedMilestoneGift(customerId, branchId, milestoneId, since) {
      await tx
        .delete(loyaltyGifts)
        .where(
          and(
            eq(loyaltyGifts.customerId, customerId),
            eq(loyaltyGifts.branchId, branchId),
            eq(loyaltyGifts.milestoneId, milestoneId),
            gte(loyaltyGifts.createdAt, since),
            isNull(loyaltyGifts.usedAt),
          ),
        );
    },
  };
}
