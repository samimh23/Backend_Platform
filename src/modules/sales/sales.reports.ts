import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type, type Static } from '@sinclair/typebox';
import { AppError } from '../../shared/errors.js';
import { discountOf, roundDiv, vatBreakdown, type VatSplit } from '../../shared/money.js';
import type { OwnerContext } from '../auth/auth.service.js';
import type { CashRepo } from '../cash/cash.repo.js';
import { CashSessionView } from '../cash/cash.schema.js';
import type { CashService } from '../cash/cash.service.js';
import type { SalesLineRecord, SalesRepo } from './sales.repo.js';
import { BranchParams } from './sales.schema.js';
import { dayRange, SalesErrors, TUNIS_OFFSET_MS } from './sales.service.js';

/**
 * Reports for the accountant: one period (a month, a year, any range of days),
 * every number the declarations need. Paid tickets only, counted on the day they
 * were paid (Tunisia time). Amounts in millimes.
 */

const DateParam = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'YYYY-MM-DD (Tunisia time)' });
export const ReportQuery = Type.Object({ from: DateParam, to: DateParam });

const Vat = Type.Object({ rateBp: Type.Integer(), ttc: Type.Integer(), ht: Type.Integer(), vat: Type.Integer() });
const Amounts = { tickets: Type.Integer(), revenue: Type.Integer(), ht: Type.Integer(), vat: Type.Integer() };

export const SalesReport = Type.Object({
  from: Type.String(),
  to: Type.String(),
  totals: Type.Object({
    ...Amounts,
    averageTicket: Type.Integer(),
    items: Type.Integer(),
    discounts: Type.Object({ amount: Type.Integer(), lines: Type.Integer() }),
    refunds: Type.Object({ count: Type.Integer(), amount: Type.Integer() }),
    cancelled: Type.Integer(),
  }),
  vat: Type.Array(Vat),
  byMonth: Type.Array(Type.Object({ month: Type.String(), ...Amounts })),
  byDay: Type.Array(Type.Object({ date: Type.String(), ...Amounts })),
  byProduct: Type.Array(
    Type.Object({ productId: Type.String(), name: Type.String(), qty: Type.Integer(), revenue: Type.Integer(), ht: Type.Integer(), vat: Type.Integer() }),
  ),
  byPaymentMethod: Type.Array(Type.Object({ method: Type.String(), amount: Type.Integer(), count: Type.Integer() })),
  /** Who took the payment (or opened the ticket when unknown). */
  byStaff: Type.Array(Type.Object({ staffId: Type.Union([Type.String(), Type.Null()]), name: Type.Union([Type.String(), Type.Null()]), tickets: Type.Integer(), revenue: Type.Integer() })),
  /** The drawer closings of the period (the daily Z). */
  closings: Type.Array(CashSessionView),
});
export type SalesReport = Static<typeof SalesReport>;

export const MAX_REPORT_DAYS = 366;

export const ReportErrors = {
  invalidRange: () => new AppError('INVALID_RANGE', 'The period is invalid (from ≤ to, at most one year)', 400),
};

const lineGross = (l: SalesLineRecord) => (l.voided ? 0 : (l.unitPrice + l.modifiersPrice) * l.qty);
const lineTotal = (l: SalesLineRecord) => lineGross(l) - discountOf(lineGross(l), l.discountType, l.discountValue);
const sumVat = (v: VatSplit[]) => v.reduce((a, x) => ({ ht: a.ht + x.ht, vat: a.vat + x.vat }), { ht: 0, vat: 0 });

export class ReportsService {
  constructor(
    private readonly sales: SalesRepo,
    private readonly cashRepo: CashRepo,
    private readonly cash: CashService,
  ) {}

  async report(owner: OwnerContext, branchId: string, fromDate: string, toDate: string): Promise<SalesReport> {
    const from = dayRange(fromDate).from;
    const to = dayRange(toDate).to;
    const days = (to.getTime() - from.getTime()) / 86_400_000;
    if (Number.isNaN(days) || days < 1 || days > MAX_REPORT_DAYS) throw ReportErrors.invalidRange();
    if ((await this.sales.branchTenant(branchId)) !== owner.tenantId) throw SalesErrors.branchNotFound();

    const [{ orders, lines, payments }, closings] = await Promise.all([
      this.sales.ordersInRange(branchId, from, to),
      this.cash.listRange(owner, branchId, from, to),
    ]);
    const paid = orders.filter((o) => o.status === 'paid');
    const refunded = orders.filter((o) => o.status === 'refunded');
    const paidById = new Map(paid.map((o) => [o.id, o]));
    const paidLines = lines.filter((l) => paidById.has(l.orderId) && !l.voided);
    const tunisDate = (d: Date) => new Date(d.getTime() + TUNIS_OFFSET_MS).toISOString().slice(0, 10);

    // Per day and per month: tickets and TTC from the tickets, HT/VAT from their lines.
    const group = (key: (date: string) => string) => {
      const map = new Map<string, { tickets: number; revenue: number; lines: { rateBp: number; ttc: number }[] }>();
      for (const o of paid) {
        const k = key(tunisDate(o.closedAt!));
        const g = map.get(k) ?? { tickets: 0, revenue: 0, lines: [] };
        g.tickets += 1;
        g.revenue += o.total;
        map.set(k, g);
      }
      for (const l of paidLines) map.get(key(tunisDate(paidById.get(l.orderId)!.closedAt!)))!.lines.push({ rateBp: l.vatRateBp, ttc: lineTotal(l) });
      return [...map.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, g]) => ({ key: k, tickets: g.tickets, revenue: g.revenue, ...sumVat(vatBreakdown(g.lines)) }));
    };

    const products = new Map<string, { productId: string; name: string; qty: number; lines: { rateBp: number; ttc: number }[] }>();
    for (const l of paidLines) {
      const p = products.get(l.productId) ?? { productId: l.productId, name: l.name, qty: 0, lines: [] };
      p.qty += l.qty;
      p.lines.push({ rateBp: l.vatRateBp, ttc: lineTotal(l) });
      products.set(l.productId, p);
    }

    const methods = new Map<string, { amount: number; count: number }>();
    for (const p of payments.filter((x) => paidById.has(x.orderId))) {
      const m = methods.get(p.method) ?? { amount: 0, count: 0 };
      methods.set(p.method, { amount: m.amount + p.amount, count: m.count + 1 });
    }

    const staff = new Map<string | null, { tickets: number; revenue: number }>();
    for (const o of paid) {
      const id = o.closedBy ?? o.openedBy;
      const s = staff.get(id) ?? { tickets: 0, revenue: 0 };
      staff.set(id, { tickets: s.tickets + 1, revenue: s.revenue + o.total });
    }
    const names = await this.cashRepo.staffNames([...staff.keys()].filter((x): x is string => !!x));

    const vat = vatBreakdown(paidLines.map((l) => ({ rateBp: l.vatRateBp, ttc: lineTotal(l) })));
    const revenue = paid.reduce((s, o) => s + o.total, 0);
    const discounted = paidLines.filter((l) => l.discountType);

    return {
      from: fromDate,
      to: toDate,
      totals: {
        tickets: paid.length,
        revenue,
        ...sumVat(vat),
        averageTicket: paid.length ? roundDiv(revenue, paid.length) : 0,
        items: paid.reduce((s, o) => s + o.itemCount, 0),
        discounts: {
          amount: discounted.reduce((s, l) => s + discountOf(lineGross(l), l.discountType, l.discountValue), 0),
          lines: discounted.length,
        },
        refunds: { count: refunded.length, amount: refunded.reduce((s, o) => s + o.total, 0) },
        cancelled: orders.filter((o) => o.status === 'cancelled').length,
      },
      vat,
      byMonth: group((d) => d.slice(0, 7)).map(({ key, ...g }) => ({ month: key, ...g })),
      byDay: group((d) => d).map(({ key, ...g }) => ({ date: key, ...g })),
      byProduct: [...products.values()]
        .map((p) => {
          const v = vatBreakdown(p.lines);
          return { productId: p.productId, name: p.name, qty: p.qty, revenue: v.reduce((s, x) => s + x.ttc, 0), ...sumVat(v) };
        })
        .sort((a, b) => b.revenue - a.revenue || b.qty - a.qty),
      byPaymentMethod: [...methods.entries()].map(([method, v]) => ({ method, ...v })).sort((a, b) => b.amount - a.amount),
      byStaff: [...staff.entries()]
        .map(([staffId, v]) => ({ staffId, name: staffId ? (names.get(staffId) ?? null) : null, ...v }))
        .sort((a, b) => b.revenue - a.revenue),
      closings: closings.slice().reverse(),
    };
  }
}

export const reportsRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.addHook('preHandler', app.requireOwner);
  app.get(
    '/v1/owner/branches/:branchId/reports',
    { schema: { params: BranchParams, querystring: ReportQuery, response: { 200: SalesReport } } },
    (req) => app.services.reports.report(req.owner, req.params.branchId, req.query.from, req.query.to),
  );
};
