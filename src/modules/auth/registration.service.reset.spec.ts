import { HttpStatus } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { AppException } from '../../common/errors/app.exception.js';
import { Role, UserStatus } from '../../generated/prisma/enums.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import type { AuditService } from '../audit/audit.service.js';
import type { CustomersService } from '../customers/customers.service.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import type {
  AccountToken,
  AccountTokensService,
} from '../users/account-tokens.service.js';
import type { ConsentsService } from '../users/consents.service.js';
import type { UsersService } from '../users/users.service.js';
import type { AuthService } from './auth.service.js';
import type { LoginFailures } from './login-failures.js';
import { RegistrationService } from './registration.service.js';
import type { VerificationService } from './verification.service.js';

const PASSWORD = 'correct horse battery staple';

/**
 * `POST /auth/password/reset` over mocks: a token store that can be peeked
 * and consumed, one account, and whether it has accepted the terms.
 */
function setup({
  token = { userId: 'user-1', purpose: 'invitation' } as AccountToken | null,
  role = Role.OPERATOR_ADMIN as Role,
  status = UserStatus.PENDING_VERIFICATION as UserStatus,
  acceptedTerms = false,
  consumed = undefined as AccountToken | null | undefined,
} = {}) {
  const tx = {};
  const accountTokens = {
    peek: vi.fn().mockResolvedValue(token),
    consume: vi
      .fn()
      .mockResolvedValue(consumed === undefined ? token : consumed),
  };
  const users = {
    findAccount: vi.fn().mockResolvedValue({
      id: 'user-1',
      email: 'meera@coastalrotors.in',
      phone: null,
      role,
      status,
    }),
    setPassword: vi.fn(),
    markVerified: vi.fn(),
  };
  const consents = {
    hasAccepted: vi.fn().mockResolvedValue(acceptedTerms),
    assertRegistrationPoliciesPublished: vi.fn().mockResolvedValue(undefined),
    recordRegistration: vi.fn(),
  };
  const transaction = vi.fn((run: (db: unknown) => unknown) => run(tx));
  const service = new RegistrationService(
    { $transaction: transaction } as unknown as PrismaService,
    users as unknown as UsersService,
    {} as CustomersService,
    consents as unknown as ConsentsService,
    {} as VerificationService,
    accountTokens as unknown as AccountTokensService,
    {} as NotificationsService,
    { revokeAllSessions: vi.fn() } as unknown as AuthService,
    { record: vi.fn() } as unknown as AuditService,
    { clearAll: vi.fn() } as unknown as LoginFailures,
  );
  return { service, tx, accountTokens, users, consents, transaction };
}

describe('RegistrationService.resetPassword: an operator administrator added by Flyviman', () => {
  it('refuses without the terms and leaves the link usable', async () => {
    const { service, accountTokens, transaction } = setup();
    await expect(
      service.resetPassword('token', PASSWORD),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: [{ field: 'acceptTerms', issue: 'must be true' }],
    });
    expect(accountTokens.consume).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('with the terms, uses the link and records both consents for the invitee with the password', async () => {
    const { service, tx, accountTokens, users, consents } = setup();
    await service.resetPassword('token', PASSWORD, true);
    expect(accountTokens.consume).toHaveBeenCalledWith('token');
    expect(users.setPassword).toHaveBeenCalledWith(
      'user-1',
      expect.any(String),
      tx,
    );
    expect(users.markVerified).toHaveBeenCalledWith('user-1', 'email', tx);
    expect(consents.recordRegistration).toHaveBeenCalledWith('user-1', tx);
  });

  it('refuses while a policy is not published and keeps the link, which works once it is', async () => {
    const { service, accountTokens, consents, transaction } = setup();
    consents.assertRegistrationPoliciesPublished.mockRejectedValueOnce(
      new AppException(
        'VALIDATION_ERROR',
        'This policy is not published yet.',
        HttpStatus.BAD_REQUEST,
      ),
    );
    await expect(
      service.resetPassword('token', PASSWORD, true),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(accountTokens.consume).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();

    // Published now: the same link goes through.
    await service.resetPassword('token', PASSWORD, true);
    expect(accountTokens.consume).toHaveBeenCalledWith('token');
    expect(consents.recordRegistration).toHaveBeenCalledWith('user-1', {});
  });

  it('records nothing again for an administrator who has already accepted the terms', async () => {
    const { service, consents } = setup({ acceptedTerms: true });
    await service.resetPassword('token', PASSWORD);
    expect(consents.recordRegistration).not.toHaveBeenCalled();
  });

  it('refuses a link another request used first, and records nothing', async () => {
    const { service, consents, transaction } = setup({ consumed: null });
    await expect(
      service.resetPassword('token', PASSWORD, true),
    ).rejects.toMatchObject({ code: 'AUTH_TOKEN_INVALID' });
    expect(transaction).not.toHaveBeenCalled();
    expect(consents.recordRegistration).not.toHaveBeenCalled();
  });
});

describe('RegistrationService.resetPassword: other links', () => {
  it('answers an unknown link as invalid, whatever acceptTerms says', async () => {
    for (const accept of [false, true]) {
      const { service, accountTokens } = setup({ token: null });
      await expect(
        service.resetPassword('token', PASSWORD, accept),
      ).rejects.toMatchObject({ code: 'AUTH_TOKEN_INVALID' });
      expect(accountTokens.consume).not.toHaveBeenCalled();
    }
  });

  it('accepts an operator staff invitation without the terms, as before', async () => {
    const { service, consents, accountTokens } = setup({
      role: Role.OPERATOR_STAFF,
    });
    await service.resetPassword('token', PASSWORD);
    expect(accountTokens.consume).toHaveBeenCalled();
    expect(consents.hasAccepted).not.toHaveBeenCalled();
    expect(consents.assertRegistrationPoliciesPublished).not.toHaveBeenCalled();
    expect(consents.recordRegistration).not.toHaveBeenCalled();
  });

  it('resets an active administrator password without asking for the terms', async () => {
    const { service, consents } = setup({
      token: { userId: 'user-1', purpose: 'password-reset' },
      status: UserStatus.ACTIVE,
    });
    await service.resetPassword('token', PASSWORD);
    expect(consents.recordRegistration).not.toHaveBeenCalled();
  });

  it('refuses an invitation once the account is no longer waiting, without using the link', async () => {
    const { service, accountTokens } = setup({ status: UserStatus.ACTIVE });
    await expect(
      service.resetPassword('token', PASSWORD, true),
    ).rejects.toMatchObject({ code: 'AUTH_TOKEN_INVALID' });
    expect(accountTokens.consume).not.toHaveBeenCalled();
  });
});
