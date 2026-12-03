import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { buildApp } from '../src/app.js';
import { MemoryMailer } from '../src/modules/mail/mailer.js';
import { buildTestApp, fakeRepos } from './fakes.js';

type App = Awaited<ReturnType<typeof buildApp>>;
type Fakes = ReturnType<typeof fakeRepos>;

const tokenFrom = (text: string) => decodeURIComponent(/token=([^\s"&]+)/.exec(text)![1]!);

describe('accounts', () => {
  let app: App;
  let f: Fakes;
  let mailer: MemoryMailer;
  let owner: { token: string; userId: string; tenantId: string };
  const settle = () => app.services.account.settled();
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, token?: string) =>
    app.inject({ method, url, ...(token && { headers: { authorization: `Bearer ${token}` } }), ...(payload && { payload }) });

  beforeEach(async () => {
    f = fakeRepos();
    mailer = new MemoryMailer();
    app = await buildTestApp(f.repos, { mailer });
    const s = (
      await call('POST', '/v1/auth/signup', { email: 'sami@example.com', password: 'correct horse battery', name: 'Sami', businessName: 'Kahwet Sami' })
    ).json();
    owner = { token: s.accessToken, userId: s.user.id, tenantId: s.tenant.id };
  });
  afterEach(() => app.close());

  describe('inviting a manager', () => {
    it('the owner invites; the link opens the business; the manager sets a password and is logged in', async () => {
      const inv = await call('POST', '/v1/owner/team/invitations', { email: ' Sonia@Example.com ', name: 'Sonia' }, owner.token);
      expect(inv.json()).toMatchObject({ email: 'sonia@example.com', name: 'Sonia' });
      await settle();
      const mail = mailer.sent[0]!;
      expect(mail).toMatchObject({ to: 'sonia@example.com', subject: 'Sami vous invite à gérer Kahwet Sami sur Kahwti' });
      expect(mail.text).toContain('https://kahwti.test/invite?token=');
      const token = tokenFrom(mail.text);

      expect((await call('GET', `/v1/auth/invitations/${token}`)).json()).toEqual({ email: 'sonia@example.com', name: 'Sonia', businessName: 'Kahwet Sami' });
      const team = (await call('GET', '/v1/owner/team', undefined, owner.token)).json();
      expect(team.invitations.map((i: { email: string }) => i.email)).toEqual(['sonia@example.com']);

      const accepted = await call('POST', '/v1/auth/invitations/accept', { token, password: 'mot de passe sonia' });
      expect(accepted.json().user).toMatchObject({ name: 'Sonia', role: 'manager' });
      expect(accepted.json().tenant.id).toBe(owner.tenantId);
      // Logs in later with that password; sees the same café; can't invite.
      const login = (await call('POST', '/v1/auth/login', { email: 'sonia@example.com', password: 'mot de passe sonia' })).json();
      expect(login.branches).toHaveLength(1);
      expect((await call('POST', '/v1/owner/team/invitations', { email: 'x@example.com', name: 'X' }, login.accessToken)).statusCode).toBe(403);
      // The link works once.
      expect((await call('POST', '/v1/auth/invitations/accept', { token, password: 'encore un autre' })).json().error.code).toBe('INVITATION_INVALID');
      const after = (await call('GET', '/v1/owner/team', undefined, owner.token)).json();
      expect(after.members.map((m: { name: string; role: string }) => [m.name, m.role])).toEqual([
        ['Sami', 'owner'],
        ['Sonia', 'manager'],
      ]);
      expect(after.invitations).toEqual([]);
    });

    it('cancel an invitation; remove a manager (never the owner); an existing account email is refused', async () => {
      await call('POST', '/v1/owner/team/invitations', { email: 'sonia@example.com', name: 'Sonia' }, owner.token);
      await settle();
      const token = tokenFrom(mailer.sent[0]!.text);
      const [{ id }] = (await call('GET', '/v1/owner/team', undefined, owner.token)).json().invitations;
      await call('DELETE', `/v1/owner/team/invitations/${id}`, undefined, owner.token);
      expect((await call('GET', `/v1/auth/invitations/${token}`)).json().error.code).toBe('INVITATION_INVALID');

      await call('POST', '/v1/owner/team/invitations', { email: 'sonia@example.com', name: 'Sonia' }, owner.token);
      await settle();
      const s = (await call('POST', '/v1/auth/invitations/accept', { token: tokenFrom(mailer.sent[1]!.text), password: 'mot de passe sonia' })).json();
      expect((await call('DELETE', `/v1/owner/team/members/${owner.userId}`, undefined, owner.token)).statusCode).toBe(404);
      await call('DELETE', `/v1/owner/team/members/${s.user.id}`, undefined, owner.token);
      expect((await call('POST', '/v1/auth/refresh', { refreshToken: s.refreshToken })).statusCode).toBe(401);
      expect((await call('POST', '/v1/auth/login', { email: 'sonia@example.com', password: 'mot de passe sonia' })).statusCode).toBe(401);

      expect((await call('POST', '/v1/owner/team/invitations', { email: 'sami@example.com', name: 'Moi' }, owner.token)).json().error.code).toBe('EMAIL_TAKEN');
    });
  });

  describe('mon compte', () => {
    it('owner: name; password (old one refused, other sessions closed, new session given)', async () => {
      await call('PATCH', '/v1/auth/me', { name: ' Sami M. ' }, owner.token);
      expect((await call('GET', '/v1/auth/me', undefined, owner.token)).json().user.name).toBe('Sami M.');

      const other = (await call('POST', '/v1/auth/login', { email: 'sami@example.com', password: 'correct horse battery' })).json();
      expect((await call('POST', '/v1/auth/me/password', { currentPassword: 'pas le bon', newPassword: 'nouveau mot de passe' }, owner.token)).json().error.code).toBe(
        'WRONG_PASSWORD',
      );
      const fresh = await call('POST', '/v1/auth/me/password', { currentPassword: 'correct horse battery', newPassword: 'nouveau mot de passe' }, owner.token);
      expect(fresh.json().accessToken).toEqual(expect.any(String));
      expect((await call('POST', '/v1/auth/refresh', { refreshToken: other.refreshToken })).statusCode).toBe(401); // the other device
      expect((await call('POST', '/v1/auth/login', { email: 'sami@example.com', password: 'nouveau mot de passe' })).statusCode).toBe(200);
    });

    it('email change: confirmed by a link to the NEW address; a taken address is refused', async () => {
      expect(
        (await call('POST', '/v1/auth/me/email', { newEmail: 'new@example.com', password: 'faux' }, owner.token)).json().error.code,
      ).toBe('WRONG_PASSWORD');
      await call('POST', '/v1/auth/me/email', { newEmail: 'New@Example.com', password: 'correct horse battery' }, owner.token);
      await settle();
      const mail = mailer.sent[0]!;
      expect(mail.to).toBe('new@example.com');
      // Nothing changes until the link is opened.
      expect((await call('GET', '/v1/auth/me', undefined, owner.token)).json().user.email).toBe('sami@example.com');
      expect((await call('POST', '/v1/auth/email/confirm', { token: tokenFrom(mail.text) })).json()).toEqual({ kind: 'owner' });
      expect((await call('GET', '/v1/auth/me', undefined, owner.token)).json().user.email).toBe('new@example.com');
      expect((await call('POST', '/v1/auth/email/confirm', { token: tokenFrom(mail.text) })).json().error.code).toBe('EMAIL_LINK_INVALID');

      await call('POST', '/v1/auth/signup', { email: 'other@example.com', password: 'correct horse battery', name: 'O', businessName: 'Autre' });
      expect(
        (await call('POST', '/v1/auth/me/email', { newEmail: 'other@example.com', password: 'correct horse battery' }, owner.token)).json().error.code,
      ).toBe('EMAIL_TAKEN');
    });

    it('client: name, password and email the same way', async () => {
      const c = (await call('POST', '/v1/customer/auth/signup', { email: 'leila@example.com', password: 'un mot de passe', name: 'Leila' })).json();
      await call('PATCH', '/v1/customer/me', { name: 'Leïla' }, c.accessToken);
      expect((await call('GET', '/v1/customer/me', undefined, c.accessToken)).json().name).toBe('Leïla');
      const fresh = (await call('POST', '/v1/customer/me/password', { currentPassword: 'un mot de passe', newPassword: 'nouveau mdp' }, c.accessToken)).json();
      expect(fresh.customer.name).toBe('Leïla');
      expect((await call('POST', '/v1/customer/auth/refresh', { refreshToken: c.refreshToken })).statusCode).toBe(401);
      await call('POST', '/v1/customer/me/email', { newEmail: 'leila2@example.com', password: 'nouveau mdp' }, fresh.accessToken);
      await settle();
      expect((await call('POST', '/v1/auth/email/confirm', { token: tokenFrom(mailer.sent[0]!.text) })).json()).toEqual({ kind: 'customer' });
      expect((await call('POST', '/v1/customer/auth/login', { email: 'leila2@example.com', password: 'nouveau mdp' })).statusCode).toBe(200);
    });
  });

  describe('client account deletion', () => {
    it('erases name and email, closes every session, frees the email; the password is asked again', async () => {
      const c = (await call('POST', '/v1/customer/auth/signup', { email: 'leila@example.com', password: 'un mot de passe', name: 'Leila' })).json();
      expect((await call('POST', '/v1/customer/me/delete', { password: 'pas le bon' }, c.accessToken)).json().error.code).toBe('WRONG_PASSWORD');
      expect((await call('POST', '/v1/customer/me/delete', { password: 'un mot de passe' }, c.accessToken)).json()).toEqual({ ok: true });

      const row = f.customers.customers.find((x) => x.id === c.customer.id)!;
      expect(row.name).toBe('Client supprimé');
      expect(row.email).not.toContain('leila');
      expect((await call('POST', '/v1/customer/auth/refresh', { refreshToken: c.refreshToken })).statusCode).toBe(401);
      expect((await call('POST', '/v1/customer/auth/login', { email: 'leila@example.com', password: 'un mot de passe' })).statusCode).toBe(401);
      // The address can be used again for a new account.
      expect((await call('POST', '/v1/customer/auth/signup', { email: 'leila@example.com', password: 'un mot de passe', name: 'Leila' })).statusCode).toBe(200);
    });
  });
});
