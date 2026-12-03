import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type, type Static } from '@sinclair/typebox';
import { and, desc, eq, gte, lt, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { invoiceCounters, invoices, salesOrders } from '../../db/schema.js';
import { AppError } from '../../shared/errors.js';
import { newId } from '../../shared/ids.js';
import type { OwnerContext } from '../auth/auth.service.js';
import type { BusinessRepo } from '../business/business.js';
import type { SalesRepo } from '../sales/sales.repo.js';
import { dayRange, SalesErrors, TUNIS_OFFSET_MS, type SalesService } from '../sales/sales.service.js';

/**
 * Factures: a business customer asks for one after paying. Made from the paid ticket,
 * with the customer's company name and matricule fiscal. Numbered per business and
 * year (F2026-0001), separately from receipts, and never changed after.
 */

/** Droit de timbre on a facture, in millimes (1 DT). */
export const INVOICE_STAMP = 1000;

// ── Schema ──────────────────────────────────────────────────────

const Nullable = <T extends ReturnType<typeof Type.String>>(t: T) => Type.Union([t, Type.Null()]);

export const CreateInvoiceBody = Type.Object(
  {
    customerName: Type.String({ minLength: 1, maxLength: 120 }),
    /** Matricule fiscal of the customer's company. */
    customerTaxId: Type.String({ minLength: 3, maxLength: 40 }),
    customerAddress: Type.Optional(Nullable(Type.String({ maxLength: 200 }))),
    /** Add the droit de timbre (default yes). */
    stamp: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type CreateInvoiceBody = Static<typeof CreateInvoiceBody>;

const Seller = Type.Object({
  businessName: Type.String(),
  taxId: Type.String(),
  branchName: Type.String(),
  address: Nullable(Type.String()),
  phone: Nullable(Type.String()),
});
const InvoiceLine = Type.Object({
  name: Type.String(),
  qty: Type.Integer(),
  /** TTC, with options. */
  unitPrice: Type.Integer(),
  vatRateBp: Type.Integer(),
  discount: Type.Integer(),
  total: Type.Integer(),
});
const VatLine = Type.Object({ rateBp: Type.Integer(), ttc: Type.Integer(), ht: Type.Integer(), vat: Type.Integer() });

export const InvoiceSummary = Type.Object({
  id: Type.String(),
  number: Type.String(),
  issuedAt: Type.String(),
  orderId: Type.String(),
  receiptNumber: Nullable(Type.String()),
  customerName: Type.String(),
  customerTaxId: Type.String(),
  totalTtc: Type.Integer(),
  totalDue: Type.Integer(),
  /** The ticket was refunded after the facture was made. */
  orderRefunded: Type.Boolean(),
});
export type InvoiceSummary = Static<typeof InvoiceSummary>;

export const InvoiceView = Type.Intersect([
  InvoiceSummary,
  Type.Object({
    customerAddress: Nullable(Type.String()),
    seller: Seller,
    paidAt: Nullable(Type.String()),
    paymentMethod: Nullable(Type.String()),
    lines: Type.Array(InvoiceLine),
    vat: Type.Array(VatLine),
    totalHt: Type.Integer(),
    totalVat: Type.Integer(),
    stamp: Type.Integer(),
  }),
]);
export type InvoiceView = Static<typeof InvoiceView>;

const OrderParams = Type.Object({ orderId: Type.String({ format: 'uuid' }) });
const InvoiceParams = Type.Object({ invoiceId: Type.String({ format: 'uuid' }) });
const BranchParams = Type.Object({ branchId: Type.String({ format: 'uuid' }) });
const DateParam = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const ListQuery = Type.Object({ from: DateParam, to: DateParam });

export const InvoiceErrors = {
  notFound: () => new AppError('INVOICE_NOT_FOUND', 'Invoice not found', 404),
  exists: () => new AppError('INVOICE_EXISTS', 'This ticket already has an invoice', 409),
  notPaid: () => new AppError('ORDER_NOT_PAID', 'Only a paid ticket can be invoiced', 409),
  sellerTaxId: () => new AppError('BUSINESS_TAX_ID_MISSING', 'Add your matricule fiscal before making invoices', 409),
  invalidRange: () => new AppError('INVALID_RANGE', 'The period is invalid (from ≤ to, at most one year)', 400),
};

// ── Repo ────────────────────────────────────────────────────────

export type Seller = Static<typeof Seller>;
export type InvoiceLine = Static<typeof InvoiceLine>;

export interface InvoiceRecord {
  id: string;
  tenantId: string;
  branchId: string;
  orderId: string;
  number: string;
  year: number;
  seq: number;
  issuedAt: Date;
  customerName: string;
  customerTaxId: string;
  customerAddress: string | null;
  seller: Seller;
  receiptNumber: string | null;
  paidAt: Date | null;
  paymentMethod: string | null;
  lines: InvoiceLine[];
  vat: { rateBp: number; ttc: number; ht: number; vat: number }[];
  totalHt: number;
  totalVat: number;
  totalTtc: number;
  stamp: number;
  totalDue: number;
  createdBy: string | null;
  /** Live: the ticket's status now is "refunded". */
  orderRefunded: boolean;
}

export type NewInvoice = Omit<InvoiceRecord, 'number' | 'seq' | 'orderRefunded'>;

export interface InvoicesRepo {
  /** Takes the next number of (tenant, year) and saves, atomically. Returns null if the order already has one. */
  create(inv: NewInvoice): Promise<InvoiceRecord | null>;
  byOrder(orderId: string): Promise<InvoiceRecord | null>;
  byId(id: string): Promise<InvoiceRecord | null>;
  list(branchId: string, from: Date, to: Date): Promise<InvoiceRecord[]>;
}

export const invoiceNumber = (year: number, seq: number) => `F${year}-${String(seq).padStart(4, '0')}`;

const columns = {
  id: invoices.id,
  tenantId: invoices.tenantId,
  branchId: invoices.branchId,
  orderId: invoices.orderId,
  number: invoices.number,
  year: invoices.year,
  seq: invoices.seq,
  issuedAt: invoices.issuedAt,
  customerName: invoices.customerName,
  customerTaxId: invoices.customerTaxId,
  customerAddress: invoices.customerAddress,
  seller: invoices.seller,
  receiptNumber: invoices.receiptNumber,
  paidAt: invoices.paidAt,
  paymentMethod: invoices.paymentMethod,
  lines: invoices.lines,
  vat: invoices.vat,
  totalHt: invoices.totalHt,
  totalVat: invoices.totalVat,
  totalTtc: invoices.totalTtc,
  stamp: invoices.stamp,
  totalDue: invoices.totalDue,
  createdBy: invoices.createdBy,
  orderRefunded: sql<boolean>`coalesce(${salesOrders.status} = 'refunded', false)`,
};

export class DrizzleInvoicesRepo implements InvoicesRepo {
  constructor(private readonly db: Db) {}

  async create(inv: NewInvoice) {
    try {
      const id = await this.db.transaction(async (tx) => {
        const [c] = await tx
          .insert(invoiceCounters)
          .values({ tenantId: inv.tenantId, year: inv.year, lastSeq: 1 })
          .onConflictDoUpdate({
            target: [invoiceCounters.tenantId, invoiceCounters.year],
            set: { lastSeq: sql`${invoiceCounters.lastSeq} + 1` },
          })
          .returning({ seq: invoiceCounters.lastSeq });
        const [row] = await tx
          .insert(invoices)
          .values({ ...inv, seq: c!.seq, number: invoiceNumber(inv.year, c!.seq) })
          .onConflictDoNothing({ target: invoices.orderId })
          .returning({ id: invoices.id });
        // Already invoiced (two clicks at once): roll back so the number isn't used up.
        if (!row) throw new AlreadyInvoiced();
        return row.id;
      });
      return this.byId(id);
    } catch (e) {
      if (e instanceof AlreadyInvoiced) return null;
      throw e;
    }
  }

  async byOrder(orderId: string) {
    return (await this.select(eq(invoices.orderId, orderId)))[0] ?? null;
  }

  async byId(id: string) {
    return (await this.select(eq(invoices.id, id)))[0] ?? null;
  }

  list(branchId: string, from: Date, to: Date) {
    return this.select(and(eq(invoices.branchId, branchId), gte(invoices.issuedAt, from), lt(invoices.issuedAt, to)));
  }

  private async select(where: ReturnType<typeof eq> | undefined) {
    const rows = await this.db
      .select(columns)
      .from(invoices)
      .leftJoin(salesOrders, eq(salesOrders.id, invoices.orderId))
      .where(where)
      .orderBy(desc(invoices.issuedAt), desc(invoices.seq));
    return rows as InvoiceRecord[];
  }
}

class AlreadyInvoiced extends Error {}

// ── Service ─────────────────────────────────────────────────────

/** "1234567 a/m/000 " → "1234567/A/M/000"-style: trimmed, upper case, single spaces. */
export const normalizeTaxId = (s: string) => s.trim().toUpperCase().replace(/\s+/g, ' ');

export class InvoicesService {
  constructor(
    private readonly repo: InvoicesRepo,
    private readonly sales: SalesService,
    private readonly salesRepo: SalesRepo,
    private readonly business: BusinessRepo,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create(owner: OwnerContext, orderId: string, body: CreateInvoiceBody): Promise<InvoiceView> {
    const order = (await this.salesRepo.findOrder(orderId)).orders[0];
    if (!order || order.tenantId !== owner.tenantId) throw SalesErrors.orderNotFound();
    if (order.status !== 'paid') throw InvoiceErrors.notPaid();
    if (await this.repo.byOrder(orderId)) throw InvoiceErrors.exists();
    const biz = await this.business.find(order.branchId);
    if (!biz?.taxId?.trim()) throw InvoiceErrors.sellerTaxId();

    const detail = await this.sales.getOrder(owner, orderId);
    const lines = detail.lines
      .filter((l) => !l.voided && l.qty > 0)
      .map((l) => ({
        name: l.name,
        qty: l.qty,
        unitPrice: l.unitPrice + l.modifiersPrice,
        vatRateBp: l.vatRateBp,
        discount: l.discount,
        total: l.total,
      }));
    const totalTtc = detail.vat.reduce((s, v) => s + v.ttc, 0);
    const stamp = body.stamp === false ? 0 : INVOICE_STAMP;
    const issuedAt = this.now();

    const created = await this.repo.create({
      id: newId(),
      tenantId: owner.tenantId,
      branchId: order.branchId,
      orderId,
      year: new Date(issuedAt.getTime() + TUNIS_OFFSET_MS).getUTCFullYear(),
      issuedAt,
      customerName: body.customerName.trim(),
      customerTaxId: normalizeTaxId(body.customerTaxId),
      customerAddress: body.customerAddress?.trim() || null,
      seller: {
        businessName: biz.businessName,
        taxId: biz.taxId.trim(),
        branchName: biz.branchName,
        address: biz.address,
        phone: biz.phone,
      },
      receiptNumber: order.receiptNumber,
      paidAt: order.closedAt,
      paymentMethod: order.paymentMethod,
      lines,
      vat: detail.vat,
      totalHt: detail.vat.reduce((s, v) => s + v.ht, 0),
      totalVat: detail.vat.reduce((s, v) => s + v.vat, 0),
      totalTtc,
      stamp,
      totalDue: totalTtc + stamp,
      createdBy: owner.userId,
    });
    if (!created) throw InvoiceErrors.exists();
    return view(created);
  }

  async byOrder(owner: OwnerContext, orderId: string): Promise<InvoiceView> {
    const inv = await this.repo.byOrder(orderId);
    if (!inv || inv.tenantId !== owner.tenantId) throw InvoiceErrors.notFound();
    return view(inv);
  }

  async get(owner: OwnerContext, id: string): Promise<InvoiceView> {
    const inv = await this.repo.byId(id);
    if (!inv || inv.tenantId !== owner.tenantId) throw InvoiceErrors.notFound();
    return view(inv);
  }

  async list(owner: OwnerContext, branchId: string, fromDate: string, toDate: string): Promise<InvoiceSummary[]> {
    const from = dayRange(fromDate).from;
    const to = dayRange(toDate).to;
    const days = (to.getTime() - from.getTime()) / 86_400_000;
    if (Number.isNaN(days) || days < 1 || days > 366) throw InvoiceErrors.invalidRange();
    if ((await this.salesRepo.branchTenant(branchId)) !== owner.tenantId) throw SalesErrors.branchNotFound();
    return (await this.repo.list(branchId, from, to)).map(summary);
  }
}

function summary(i: InvoiceRecord): InvoiceSummary {
  return {
    id: i.id,
    number: i.number,
    issuedAt: i.issuedAt.toISOString(),
    orderId: i.orderId,
    receiptNumber: i.receiptNumber,
    customerName: i.customerName,
    customerTaxId: i.customerTaxId,
    totalTtc: i.totalTtc,
    totalDue: i.totalDue,
    orderRefunded: i.orderRefunded,
  };
}

function view(i: InvoiceRecord): InvoiceView {
  return {
    ...summary(i),
    customerAddress: i.customerAddress,
    seller: i.seller,
    paidAt: i.paidAt?.toISOString() ?? null,
    paymentMethod: i.paymentMethod,
    lines: i.lines,
    vat: i.vat,
    totalHt: i.totalHt,
    totalVat: i.totalVat,
    stamp: i.stamp,
  };
}

// ── Routes ──────────────────────────────────────────────────────

export const invoicesRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.addHook('preHandler', app.requireOwner);
  const svc = app.services.invoices;

  app.post(
    '/v1/owner/orders/:orderId/invoice',
    { schema: { params: OrderParams, body: CreateInvoiceBody, response: { 200: InvoiceView } } },
    (req) => svc.create(req.owner, req.params.orderId, req.body),
  );
  app.get('/v1/owner/orders/:orderId/invoice', { schema: { params: OrderParams, response: { 200: InvoiceView } } }, (req) =>
    svc.byOrder(req.owner, req.params.orderId),
  );
  app.get('/v1/owner/invoices/:invoiceId', { schema: { params: InvoiceParams, response: { 200: InvoiceView } } }, (req) =>
    svc.get(req.owner, req.params.invoiceId),
  );
  app.get(
    '/v1/owner/branches/:branchId/invoices',
    { schema: { params: BranchParams, querystring: ListQuery, response: { 200: Type.Array(InvoiceSummary) } } },
    (req) => svc.list(req.owner, req.params.branchId, req.query.from, req.query.to),
  );
};
