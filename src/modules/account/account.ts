import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { and, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  customerCafes,
  customerRefreshTokens,
  customers,
  emailChanges,
  loyaltyGifts,
  loyaltyRedemptions,
  notifications,
  ownerInvitations,
  ownerUsers,
  refreshTokens,
  tenants,
} from '../../db/schema.js';
import { hashToken, newToken } from '../../shared/crypto.js';
import { AppError, Errors } from '../../shared/errors.js';
import { newId } from '../../shared/ids.js';
import type { PasswordHasher } from '../../shared/passwords.js';
import type { AuthService, OwnerContext } from '../auth/auth.service.js';
import type { CustomerContext, CustomersService } from '../customers/customers.js';
import type { Mailer } from '../mail/mailer.js';
import { emailChangeEmail, invitationEmail } from '../mail/templates.js';

/**
 * Accounts:
 * - the owner invites managers to the owner area (link by email, 7 days);
 * - "Mon compte" for owners and customers: name, password, email (confirmed by a link to the new address);
 * - a customer can delete their account: name and email are erased, links to cafés removed;
 *   sales stay (they belong to the café's accounts) but no longer point to a person.
 */

export type AccountKind = 'owner' | 'customer';

// ── Repo ────────────────────────────────────────────────────────

export interface Invitation {
  id: string;
  tenantId: string;
  email: string;
  name: string;
  expiresAt: Date;
}

export interface AccountRepo {
  team(tenantId: string): Promise<{
    members: { id: string; name: string; email: string; role: 'owner' | 'manager' }[];
    invitations: { id: string; email: string; name: string; expiresAt: Date }[];
  }>;
  businessName(tenantId: string): Promise<string | null>;
  ownerEmailTaken(email: string): Promise<boolean>;
  customerEmailTaken(email: string): Promise<boolean>;
  createInvitation(i: Invitation & { tokenHash: string; createdBy: string }): Promise<void>;
  /** A pending invitation (not accepted, not cancelled, not expired). */
  liveInvitation(tokenHash: string, now: Date): Promise<Invitation | null>;
  /** Creates the manager and closes the invitation, together. false if the email got taken meanwhile. */
  acceptInvitation(inv: Invitation, user: { id: string; passwordHash: string }, now: Date): Promise<boolean>;
  cancelInvitation(id: string, tenantId: string, now: Date): Promise<boolean>;
  /** Removes a manager (never the owner): sessions closed. */
  removeManager(userId: string, tenantId: string): Promise<boolean>;
  user(kind: AccountKind, id: string): Promise<{ id: string; name: string; email: string; passwordHash: string } | null>;
  setName(kind: AccountKind, id: string, name: string): Promise<void>;
  /** New password; every session of the account is closed. */
  setPassword(kind: AccountKind, id: string, passwordHash: string, now: Date): Promise<void>;
  createEmailChange(c: { id: string; kind: AccountKind; userId: string; newEmail: string; tokenHash: string; expiresAt: Date }): Promise<void>;
  /** Applies the change (once). null if the link isn't valid; 'taken' if the address got used meanwhile. */
  useEmailChange(tokenHash: string, now: Date): Promise<{ kind: AccountKind } | 'taken' | null>;
  /** Erases the customer's personal data and links; sales and points history stay anonymous. */
  deleteCustomer(id: string, now: Date): Promise<void>;
}

const userTable = (kind: AccountKind) => (kind === 'owner' ? ownerUsers : customers);

export class DrizzleAccountRepo implements AccountRepo {
  constructor(private readonly db: Db) {}

  async team(tenantId: string) {
    const [members, invitations] = await Promise.all([
      this.db
        .select({ id: ownerUsers.id, name: ownerUsers.name, email: ownerUsers.email, role: ownerUsers.role })
        .from(ownerUsers)
        .where(eq(ownerUsers.tenantId, tenantId))
        .orderBy(ownerUsers.createdAt),
      this.db
        .select({ id: ownerInvitations.id, email: ownerInvitations.email, name: ownerInvitations.name, expiresAt: ownerInvitations.expiresAt })
        .from(ownerInvitations)
        .where(
          and(
            eq(ownerInvitations.tenantId, tenantId),
            isNull(ownerInvitations.acceptedAt),
            isNull(ownerInvitations.cancelledAt),
            gt(ownerInvitations.expiresAt, new Date()),
          ),
        ),
    ]);
    return { members, invitations };
  }

  async businessName(tenantId: string) {
    const [t] = await this.db.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, tenantId));
    return t?.name ?? null;
  }

  async ownerEmailTaken(email: string) {
    return (await this.db.select({ id: ownerUsers.id }).from(ownerUsers).where(eq(ownerUsers.email, email))).length > 0;
  }

  async customerEmailTaken(email: string) {
    return (await this.db.select({ id: customers.id }).from(customers).where(eq(customers.email, email))).length > 0;
  }

  async createInvitation(i: Invitation & { tokenHash: string; createdBy: string }) {
    await this.db.insert(ownerInvitations).values({ ...i, role: 'manager' });
  }

  async liveInvitation(tokenHash: string, now: Date) {
    const [i] = await this.db
      .select({ id: ownerInvitations.id, tenantId: ownerInvitations.tenantId, email: ownerInvitations.email, name: ownerInvitations.name, expiresAt: ownerInvitations.expiresAt })
      .from(ownerInvitations)
      .where(
        and(
          eq(ownerInvitations.tokenHash, tokenHash),
          isNull(ownerInvitations.acceptedAt),
          isNull(ownerInvitations.cancelledAt),
          gt(ownerInvitations.expiresAt, now),
        ),
      );
    return i ?? null;
  }

  async acceptInvitation(inv: Invitation, user: { id: string; passwordHash: string }, now: Date) {
    return this.db.transaction(async (tx) => {
      const closed = await tx
        .update(ownerInvitations)
        .set({ acceptedAt: now })
        .where(and(eq(ownerInvitations.id, inv.id), isNull(ownerInvitations.acceptedAt)))
        .returning({ id: ownerInvitations.id });
      if (closed.length !== 1) return false;
      const created = await tx
        .insert(ownerUsers)
        .values({ id: user.id, tenantId: inv.tenantId, email: inv.email, name: inv.name, passwordHash: user.passwordHash, role: 'manager' })
        .onConflictDoNothing()
        .returning({ id: ownerUsers.id });
      if (created.length !== 1) {
        tx.rollback(); // the email got an account meanwhile
      }
      return true;
    }).catch(() => false);
  }

  async cancelInvitation(id: string, tenantId: string, now: Date) {
    const rows = await this.db
      .update(ownerInvitations)
      .set({ cancelledAt: now })
      .where(and(eq(ownerInvitations.id, id), eq(ownerInvitations.tenantId, tenantId), isNull(ownerInvitations.acceptedAt)))
      .returning({ id: ownerInvitations.id });
    return rows.length === 1;
  }

  async removeManager(userId: string, tenantId: string) {
    return this.db.transaction(async (tx) => {
      const [u] = await tx
        .select({ id: ownerUsers.id })
        .from(ownerUsers)
        .where(and(eq(ownerUsers.id, userId), eq(ownerUsers.tenantId, tenantId), ne(ownerUsers.role, 'owner')));
      if (!u) return false;
      await tx.delete(refreshTokens).where(eq(refreshTokens.userId, userId));
      await tx.delete(notifications).where(and(eq(notifications.recipientKind, 'owner'), eq(notifications.recipientId, userId)));
      await tx.delete(ownerUsers).where(eq(ownerUsers.id, userId));
      return true;
    });
  }

  async user(kind: AccountKind, id: string) {
    const t = userTable(kind);
    const [u] = await this.db.select({ id: t.id, name: t.name, email: t.email, passwordHash: t.passwordHash }).from(t).where(eq(t.id, id));
    return u ?? null;
  }

  async setName(kind: AccountKind, id: string, name: string) {
    if (kind === 'owner') await this.db.update(ownerUsers).set({ name, updatedAt: new Date() }).where(eq(ownerUsers.id, id));
    else await this.db.update(customers).set({ name }).where(eq(customers.id, id));
  }

  async setPassword(kind: AccountKind, id: string, passwordHash: string, now: Date) {
    await this.db.transaction(async (tx) => {
      if (kind === 'owner') {
        await tx.update(ownerUsers).set({ passwordHash, updatedAt: now }).where(eq(ownerUsers.id, id));
        await tx.update(refreshTokens).set({ revokedAt: now }).where(and(eq(refreshTokens.userId, id), isNull(refreshTokens.revokedAt)));
      } else {
        await tx.update(customers).set({ passwordHash }).where(eq(customers.id, id));
        await tx
          .update(customerRefreshTokens)
          .set({ revokedAt: now })
          .where(and(eq(customerRefreshTokens.customerId, id), isNull(customerRefreshTokens.revokedAt)));
      }
    });
  }

  async createEmailChange(c: { id: string; kind: AccountKind; userId: string; newEmail: string; tokenHash: string; expiresAt: Date }) {
    await this.db.insert(emailChanges).values(c);
  }

  async useEmailChange(tokenHash: string, now: Date) {
    try {
      return await this.db.transaction(async (tx) => {
        const [c] = await tx
          .update(emailChanges)
          .set({ usedAt: now })
          .where(and(eq(emailChanges.tokenHash, tokenHash), isNull(emailChanges.usedAt), gt(emailChanges.expiresAt, now)))
          .returning({ kind: emailChanges.kind, userId: emailChanges.userId, newEmail: emailChanges.newEmail });
        if (!c) return null;
        if (c.kind === 'owner') await tx.update(ownerUsers).set({ email: c.newEmail, updatedAt: now }).where(eq(ownerUsers.id, c.userId));
        else await tx.update(customers).set({ email: c.newEmail }).where(eq(customers.id, c.userId));
        return { kind: c.kind };
      });
    } catch (e) {
      // Unique email: someone took this address between the request and the click.
      if (String((e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code) === '23505') return 'taken' as const;
      throw e;
    }
  }

  async deleteCustomer(id: string, now: Date) {
    await this.db.transaction(async (tx) => {
      await tx.delete(customerRefreshTokens).where(eq(customerRefreshTokens.customerId, id));
      await tx.delete(customerCafes).where(eq(customerCafes.customerId, id));
      await tx.delete(notifications).where(and(eq(notifications.recipientKind, 'customer'), eq(notifications.recipientId, id)));
      await tx.delete(loyaltyGifts).where(and(eq(loyaltyGifts.customerId, id), isNull(loyaltyGifts.usedAt)));
      await tx
        .update(loyaltyRedemptions)
        .set({ cancelledAt: now })
        .where(and(eq(loyaltyRedemptions.customerId, id), isNull(loyaltyRedemptions.usedAt), isNull(loyaltyRedemptions.cancelledAt)));
      await tx.delete(emailChanges).where(and(eq(emailChanges.kind, 'customer'), eq(emailChanges.userId, id)));
      await tx
        .update(customers)
        .set({
          name: 'Client supprimé',
          email: sql`'deleted-' || ${customers.id}::text || '@deleted.invalid'`,
          passwordHash: '!deleted',
          deletedAt: now,
        })
        .where(eq(customers.id, id));
    });
  }
}

// ── Service ─────────────────────────────────────────────────────

export const AccountErrors = {
  wrongPassword: () => new AppError('WRONG_PASSWORD', 'The current password is not right', 400),
  emailTaken: () => new AppError('EMAIL_TAKEN', 'An account already exists with this email', 409),
  invitationInvalid: () => new AppError('INVITATION_INVALID', 'This invitation is expired, used or cancelled', 400),
  linkInvalid: () => new AppError('EMAIL_LINK_INVALID', 'This link is expired or was already used', 400),
  memberNotFound: () => new AppError('MEMBER_NOT_FOUND', 'Member not found', 404),
};

export const INVITATION_DAYS = 7;
export const EMAIL_CHANGE_MINUTES = 60;
const normalize = (e: string) => e.trim().toLowerCase();

export class AccountService {
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly repo: AccountRepo,
    private readonly passwords: PasswordHasher,
    private readonly mailer: Mailer,
    private readonly webUrl: string,
    private readonly auth: AuthService,
    private readonly customers: CustomersService,
    private readonly log: (msg: string, err?: unknown) => void = () => {},
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Emails go in the background; tests wait for them. */
  async settled() {
    await Promise.all([...this.inFlight]);
  }

  private send(job: () => Promise<void>) {
    const p = job().catch((e) => this.log('account email failed', e));
    this.inFlight.add(p);
    void p.finally(() => this.inFlight.delete(p));
  }

  // ── Team (owner area) ──

  async team(owner: OwnerContext) {
    const t = await this.repo.team(owner.tenantId);
    return { members: t.members, invitations: t.invitations.map((i) => ({ ...i, expiresAt: i.expiresAt.toISOString() })) };
  }

  async invite(owner: OwnerContext, body: { email: string; name: string }) {
    if (owner.role !== 'owner') throw Errors.forbidden();
    const email = normalize(body.email);
    if (await this.repo.ownerEmailTaken(email)) throw AccountErrors.emailTaken();
    const token = newToken();
    const inv: Invitation = {
      id: newId(),
      tenantId: owner.tenantId,
      email,
      name: body.name.trim(),
      expiresAt: new Date(this.now().getTime() + INVITATION_DAYS * 86_400_000),
    };
    await this.repo.createInvitation({ ...inv, tokenHash: hashToken(token), createdBy: owner.userId });
    const [businessName, inviter] = await Promise.all([this.repo.businessName(owner.tenantId), this.repo.user('owner', owner.userId)]);
    this.send(() =>
      this.mailer.send(
        invitationEmail({
          to: email,
          name: inv.name,
          businessName: businessName ?? 'votre café',
          inviterName: inviter?.name ?? 'Le propriétaire',
          link: `${this.webUrl}/invite?token=${encodeURIComponent(token)}`,
          days: INVITATION_DAYS,
        }),
      ),
    );
    return { id: inv.id, email, name: inv.name, expiresAt: inv.expiresAt.toISOString() };
  }

  async cancelInvitation(owner: OwnerContext, id: string) {
    if (owner.role !== 'owner') throw Errors.forbidden();
    if (!(await this.repo.cancelInvitation(id, owner.tenantId, this.now()))) throw AccountErrors.memberNotFound();
  }

  async removeMember(owner: OwnerContext, userId: string) {
    if (owner.role !== 'owner') throw Errors.forbidden();
    if (!(await this.repo.removeManager(userId, owner.tenantId))) throw AccountErrors.memberNotFound();
  }

  /** What the invitation page shows before the person sets a password. */
  async invitation(token: string) {
    const inv = await this.repo.liveInvitation(hashToken(token), this.now());
    if (!inv) throw AccountErrors.invitationInvalid();
    return { email: inv.email, name: inv.name, businessName: (await this.repo.businessName(inv.tenantId)) ?? '' };
  }

  async acceptInvitation(token: string, password: string) {
    const inv = await this.repo.liveInvitation(hashToken(token), this.now());
    if (!inv) throw AccountErrors.invitationInvalid();
    if (await this.repo.ownerEmailTaken(inv.email)) throw AccountErrors.emailTaken();
    const id = newId();
    if (!(await this.repo.acceptInvitation(inv, { id, passwordHash: await this.passwords.hash(password) }, this.now()))) {
      throw AccountErrors.invitationInvalid();
    }
    return this.auth.sessionFor(id);
  }

  // ── Mon compte ──

  async setName(kind: AccountKind, userId: string, name: string) {
    await this.repo.setName(kind, userId, name.trim());
  }

  /** Checks the current password; every other session is closed; returns a new one for this device. */
  async changePassword(kind: AccountKind, userId: string, current: string, next: string) {
    const u = await this.repo.user(kind, userId);
    if (!u) throw Errors.unauthorized();
    if (!(await this.passwords.verify(u.passwordHash, current))) throw AccountErrors.wrongPassword();
    await this.repo.setPassword(kind, userId, await this.passwords.hash(next), this.now());
    return kind === 'owner' ? this.auth.sessionFor(userId) : this.customers.sessionFor(userId);
  }

  /** Sends a confirmation link to the new address; nothing changes until it is opened. */
  async requestEmailChange(kind: AccountKind, userId: string, newEmail: string, password: string) {
    const u = await this.repo.user(kind, userId);
    if (!u) throw Errors.unauthorized();
    if (!(await this.passwords.verify(u.passwordHash, password))) throw AccountErrors.wrongPassword();
    const email = normalize(newEmail);
    if (email === u.email) return;
    if (await (kind === 'owner' ? this.repo.ownerEmailTaken(email) : this.repo.customerEmailTaken(email))) throw AccountErrors.emailTaken();
    const token = newToken();
    await this.repo.createEmailChange({
      id: newId(),
      kind,
      userId,
      newEmail: email,
      tokenHash: hashToken(token),
      expiresAt: new Date(this.now().getTime() + EMAIL_CHANGE_MINUTES * 60_000),
    });
    this.send(() =>
      this.mailer.send(
        emailChangeEmail({ to: email, name: u.name, link: `${this.webUrl}/confirm-email?token=${encodeURIComponent(token)}`, minutes: EMAIL_CHANGE_MINUTES }),
      ),
    );
  }

  async confirmEmailChange(token: string) {
    const r = await this.repo.useEmailChange(hashToken(token), this.now());
    if (r === 'taken') throw AccountErrors.emailTaken();
    if (!r) throw AccountErrors.linkInvalid();
    return r;
  }

  /** The customer's right to delete their data (INPDP): password asked again. */
  async deleteCustomer(ctx: CustomerContext, password: string) {
    const u = await this.repo.user('customer', ctx.customerId);
    if (!u) throw Errors.unauthorized();
    if (!(await this.passwords.verify(u.passwordHash, password))) throw AccountErrors.wrongPassword();
    await this.repo.deleteCustomer(ctx.customerId, this.now());
  }
}

// ── Routes ──────────────────────────────────────────────────────

const Email = Type.String({ minLength: 3, maxLength: 254, pattern: '@' });
const Name = Type.String({ minLength: 1, maxLength: 80 });
const Token = Type.String({ minLength: 20, maxLength: 200 });
const Ok = { 200: Type.Object({ ok: Type.Literal(true) }) };
const IdParams = Type.Object({ id: Type.String({ format: 'uuid' }) });

export const accountRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const account = app.services.account;
  const limited = { rateLimit: { max: 10, timeWindow: '1 minute' } };

  // Team (owner area)
  app.get('/v1/owner/team', { preHandler: app.requireOwner }, (req) => account.team(req.owner));
  app.post(
    '/v1/owner/team/invitations',
    { config: limited, schema: { body: Type.Object({ email: Email, name: Name }, { additionalProperties: false }) }, preHandler: app.requireOwner },
    (req) => account.invite(req.owner, req.body),
  );
  app.delete('/v1/owner/team/invitations/:id', { schema: { params: IdParams, response: Ok }, preHandler: app.requireOwner }, async (req) => {
    await account.cancelInvitation(req.owner, req.params.id);
    return { ok: true as const };
  });
  app.delete('/v1/owner/team/members/:id', { schema: { params: IdParams, response: Ok }, preHandler: app.requireOwner }, async (req) => {
    await account.removeMember(req.owner, req.params.id);
    return { ok: true as const };
  });

  // Invitation (public: the link from the email)
  app.get('/v1/auth/invitations/:token', { config: limited, schema: { params: Type.Object({ token: Token }) } }, (req) =>
    account.invitation(req.params.token),
  );
  app.post(
    '/v1/auth/invitations/accept',
    { config: limited, schema: { body: Type.Object({ token: Token, password: Type.String({ minLength: 10, maxLength: 128 }) }, { additionalProperties: false }) } },
    (req) => account.acceptInvitation(req.body.token, req.body.password),
  );

  // Email change confirmation (public: the link from the email)
  app.post(
    '/v1/auth/email/confirm',
    { config: limited, schema: { body: Type.Object({ token: Token }, { additionalProperties: false }) } },
    (req) => account.confirmEmailChange(req.body.token),
  );

  // Mon compte — owners and customers
  for (const kind of ['owner', 'customer'] as const) {
    const base = kind === 'owner' ? '/v1/auth/me' : '/v1/customer/me';
    const pre = kind === 'owner' ? app.requireOwner : app.requireCustomer;
    const who = (req: { owner: OwnerContext; customer: CustomerContext }) => (kind === 'owner' ? req.owner.userId : req.customer.customerId);
    const minPassword = kind === 'owner' ? 10 : 8;

    app.patch(base, { schema: { body: Type.Object({ name: Name }, { additionalProperties: false }), response: Ok }, preHandler: pre }, async (req) => {
      await account.setName(kind, who(req), req.body.name);
      return { ok: true as const };
    });
    app.post(
      `${base}/password`,
      {
        config: limited,
        schema: {
          body: Type.Object(
            { currentPassword: Type.String({ minLength: 1, maxLength: 128 }), newPassword: Type.String({ minLength: minPassword, maxLength: 128 }) },
            { additionalProperties: false },
          ),
        },
        preHandler: pre,
      },
      (req) => account.changePassword(kind, who(req), req.body.currentPassword, req.body.newPassword),
    );
    app.post(
      `${base}/email`,
      {
        config: limited,
        schema: { body: Type.Object({ newEmail: Email, password: Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false }), response: Ok },
        preHandler: pre,
      },
      async (req) => {
        await account.requestEmailChange(kind, who(req), req.body.newEmail, req.body.password);
        return { ok: true as const };
      },
    );
  }

  app.post(
    '/v1/customer/me/delete',
    { config: limited, schema: { body: Type.Object({ password: Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false }), response: Ok }, preHandler: app.requireCustomer },
    async (req) => {
      await account.deleteCustomer(req.customer, req.body.password);
      return { ok: true as const };
    },
  );
};
