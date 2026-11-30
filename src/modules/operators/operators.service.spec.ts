import type { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { Role } from '../../generated/prisma/enums.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import type { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import type { VerificationService } from '../auth/verification.service.js';
import type { DocumentsService } from '../documents/documents.service.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import type { AccountTokensService } from '../users/account-tokens.service.js';
import type { ConsentsService } from '../users/consents.service.js';
import type { UsersService } from '../users/users.service.js';
import {
  type AdminOperatorInput,
  identifierKey,
  MAX_ADMIN_INVITES_PER_HOUR,
  OperatorsService,
} from './operators.service.js';

const OPS = { id: 'ops-1', role: Role.OPS } as unknown as AuthUser;
const CLAIM = { id: 'key-1', ownerToken: 'owner-1' };
const INPUT: AdminOperatorInput = {
  legalName: 'Coastal Rotors Private Limited',
  tradingName: 'Coastal Rotors',
  registrationNumber: 'NSOP/2019/041',
  taxNumber: '32ABCDE1234F1Z5',
  contactName: 'Meera Nair',
  email: ' Meera@CoastalRotors.in ',
};

/**
 * The service over a mocked transaction. `log` records the order of the
 * steps that matter: the transaction's end, and the link and email after it.
 */
function setup({
  account = null as { id: string } | null,
  member = null as { operatorId: string } | null,
  taken = [] as { id: string }[],
  pending = null as { userId: string; user: { email: string | null } } | null,
} = {}) {
  const log: string[] = [];
  const operator = {
    id: 'operator-1',
    legalName: INPUT.legalName,
    tradingName: INPUT.tradingName,
  };
  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(0),
    $queryRaw: vi.fn().mockResolvedValue(taken),
    operator: {
      create: vi.fn().mockResolvedValue(operator),
      findUnique: vi.fn().mockResolvedValue(operator),
    },
    operatorMember: {
      create: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn().mockResolvedValue(member),
      findFirst: vi.fn().mockResolvedValue(pending),
    },
    idempotencyKey: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  };
  const prisma = {
    $transaction: async (run: (db: unknown) => unknown) => {
      const result = await run(tx);
      log.push('commit');
      return result;
    },
  };
  const users = {
    findAccountBy: vi.fn().mockResolvedValue(account),
    create: vi.fn().mockResolvedValue({ id: 'user-1' }),
    passwordLink: (token: string) =>
      `http://web.test/reset-password?token=${token}`,
  };
  const consents = { recordRegistration: vi.fn() };
  const audit = { record: vi.fn() };
  const tokens = {
    issue: vi.fn(() => {
      log.push('issue');
      return Promise.resolve('secret-token');
    }),
  };
  const notifications = {
    send: vi.fn(() => {
      log.push('send');
      return Promise.resolve();
    }),
  };
  // Just enough of Redis for the hourly invitation count.
  const counts = new Map<string, number>();
  const redis = {
    incr: vi.fn((key: string) => {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return Promise.resolve(counts.get(key));
    }),
    expire: vi.fn().mockResolvedValue(1),
  };
  const service = new OperatorsService(
    prisma as unknown as PrismaService,
    users as unknown as UsersService,
    consents as unknown as ConsentsService,
    {} as VerificationService,
    {} as DocumentsService,
    notifications as unknown as NotificationsService,
    audit as unknown as AuditService,
    tokens as unknown as AccountTokensService,
    redis as unknown as Redis,
  );
  return {
    service,
    tx,
    users,
    consents,
    audit,
    tokens,
    notifications,
    log,
    redis,
  };
}

describe('identifierKey', () => {
  it('compares GSTINs and registration numbers on letters and digits, ignoring case', () => {
    expect(identifierKey(' nsop/2019-041 ')).toBe('NSOP2019041');
    expect(identifierKey('32abcde1234f1z5')).toBe('32ABCDE1234F1Z5');
  });

  it('gives nothing to compare for an empty or missing value', () => {
    expect(identifierKey(undefined)).toBeNull();
    expect(identifierKey(' / - ')).toBeNull();
  });
});

describe('OperatorsService.createByAdmin', () => {
  it('creates a waiting administrator, a DRAFT operator and the membership in one audited transaction', async () => {
    const { service, tx, users, audit } = setup();
    await service.createByAdmin(OPS, INPUT, CLAIM);

    // Duplicate checks run under the lock, before anything is written.
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(users.create).toHaveBeenCalledWith(
      { email: 'meera@coastalrotors.in', role: Role.OPERATOR_ADMIN },
      tx,
    );
    // No password and not verified: the account waits for the invitation.
    expect(users.create.mock.calls[0][0]).not.toHaveProperty('verified');
    expect(users.create.mock.calls[0][0]).not.toHaveProperty('passwordHash');
    expect(tx.operator.create).toHaveBeenCalledWith({
      data: {
        legalName: INPUT.legalName,
        tradingName: INPUT.tradingName,
        registrationNumber: INPUT.registrationNumber,
        taxNumber: INPUT.taxNumber,
        contactName: INPUT.contactName,
        contactEmail: 'meera@coastalrotors.in',
        contactPhone: null,
      },
    });
    expect(tx.operatorMember.create).toHaveBeenCalledWith({
      data: { operatorId: 'operator-1', userId: 'user-1' },
    });
    expect(audit.record).toHaveBeenCalledWith(
      {
        action: 'operator.create_by_admin',
        entityType: 'Operator',
        entityId: 'operator-1',
        actor: { id: 'ops-1', role: Role.OPS },
        after: { status: 'DRAFT', administratorId: 'user-1' },
      },
      tx,
    );
    // The idempotency key commits with the change.
    expect(tx.idempotencyKey.updateMany).toHaveBeenCalledWith({
      where: { ...CLAIM, status: 'IN_PROGRESS' },
      data: { status: 'COMMITTED' },
    });
  });

  it('records no consent: the administrator accepts the terms, not the staff member', async () => {
    const { service, consents } = setup();
    await service.createByAdmin(OPS, INPUT, CLAIM);
    expect(consents.recordRegistration).not.toHaveBeenCalled();
  });

  it('emails the invitation after the commit, as a secret, with a link that asks for the terms', async () => {
    const { service, tokens, notifications, log } = setup();
    await service.createByAdmin(OPS, INPUT, CLAIM);

    expect(log).toEqual(['commit', 'issue', 'send']);
    expect(tokens.issue).toHaveBeenCalledWith('user-1', 'invitation');
    expect(notifications.send).toHaveBeenCalledWith({
      userId: 'user-1',
      channel: 'EMAIL',
      templateKey: 'operator.admin_invitation',
      to: 'meera@coastalrotors.in',
      secret: true,
      variables: {
        operatorName: 'Coastal Rotors',
        link: 'http://web.test/reset-password?token=secret-token&terms=1',
        hours: 72,
      },
    });
  });

  it('refuses an email that has an account, naming its operator, and writes and sends nothing', async () => {
    const { service, tx, tokens, notifications } = setup({
      account: { id: 'someone' },
      member: { operatorId: 'operator-9' },
    });
    await expect(
      service.createByAdmin(OPS, INPUT, CLAIM),
    ).rejects.toMatchObject({
      code: 'USER_ALREADY_EXISTS',
      details: [
        { field: 'email', issue: 'is already in use' },
        { field: 'operatorId', issue: 'operator-9' },
      ],
    });
    expect(tx.operator.create).not.toHaveBeenCalled();
    expect(tokens.issue).not.toHaveBeenCalled();
    expect(notifications.send).not.toHaveBeenCalled();
  });

  it('refuses a GSTIN another operator has, compared normalised in SQL, and names that operator', async () => {
    const { service, tx, notifications } = setup({
      taken: [{ id: 'operator-7' }],
    });
    await expect(
      service.createByAdmin(
        OPS,
        { ...INPUT, taxNumber: '32abcde1234f1z5' },
        CLAIM,
      ),
    ).rejects.toMatchObject({
      code: 'OPERATOR_ALREADY_EXISTS',
      details: [
        { field: 'taxNumber', issue: 'is already registered' },
        { field: 'operatorId', issue: 'operator-7' },
      ],
    });
    const [sql, key] = tx.$queryRaw.mock.calls[0] as [string[], string];
    expect(sql.join('?')).toContain('"taxNumber"');
    expect(key).toBe('32ABCDE1234F1Z5');
    expect(tx.operator.create).not.toHaveBeenCalled();
    expect(notifications.send).not.toHaveBeenCalled();
  });

  it('answers 409 when a concurrent request took the email first', async () => {
    const { service, tx, notifications } = setup();
    tx.operatorMember.create.mockRejectedValueOnce({ code: 'P2002' });
    await expect(
      service.createByAdmin(OPS, INPUT, CLAIM),
    ).rejects.toMatchObject({ code: 'USER_ALREADY_EXISTS' });
    expect(notifications.send).not.toHaveBeenCalled();
  });
});

describe('OperatorsService.resendInvite', () => {
  it('sends a new link to the waiting administrator, audited, after the commit', async () => {
    const { service, tx, audit, tokens, notifications, log } = setup({
      pending: { userId: 'user-1', user: { email: 'meera@coastalrotors.in' } },
    });
    await service.resendInvite(OPS, 'operator-1', CLAIM);

    expect(tx.operatorMember.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          operatorId: 'operator-1',
          user: { role: 'OPERATOR_ADMIN', status: 'PENDING_VERIFICATION' },
        },
      }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'operator.reinvite',
        entityId: 'operator-1',
        actor: { id: 'ops-1', role: Role.OPS },
      }),
      tx,
    );
    expect(tx.idempotencyKey.updateMany).toHaveBeenCalled();
    expect(log).toEqual(['commit', 'issue', 'send']);
    expect(tokens.issue).toHaveBeenCalledWith('user-1', 'invitation');
    expect(notifications.send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'meera@coastalrotors.in',
        templateKey: 'operator.admin_invitation',
        secret: true,
      }),
    );
  });

  it('refuses once nobody is waiting, and issues no link', async () => {
    const { service, audit, tokens } = setup({ pending: null });
    await expect(
      service.resendInvite(OPS, 'operator-1', CLAIM),
    ).rejects.toMatchObject({ code: 'OPERATOR_INVITE_NOT_PENDING' });
    expect(audit.record).not.toHaveBeenCalled();
    expect(tokens.issue).not.toHaveBeenCalled();
  });

  it(`refuses beyond ${MAX_ADMIN_INVITES_PER_HOUR} emails an hour for one operator, the first included, before changing anything`, async () => {
    const { service, redis, audit, tokens, tx } = setup({
      pending: { userId: 'user-1', user: { email: 'meera@coastalrotors.in' } },
    });
    await service.createByAdmin(OPS, INPUT, CLAIM);
    for (let i = 1; i < MAX_ADMIN_INVITES_PER_HOUR; i += 1) {
      await service.resendInvite(OPS, 'operator-1', CLAIM);
    }
    expect(tokens.issue).toHaveBeenCalledTimes(MAX_ADMIN_INVITES_PER_HOUR);
    audit.record.mockClear();
    tx.idempotencyKey.updateMany.mockClear();

    await expect(
      service.resendInvite(OPS, 'operator-1', CLAIM),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });
    expect(tokens.issue).toHaveBeenCalledTimes(MAX_ADMIN_INVITES_PER_HOUR);
    expect(audit.record).not.toHaveBeenCalled();
    expect(tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    // One count per operator, kept for the hour.
    const keys = new Set(redis.incr.mock.calls.map(([key]) => key));
    expect([...keys]).toEqual([
      expect.stringMatching(/^operator-admin-invites:operator-1:\d+$/),
    ]);
    expect(redis.expire).toHaveBeenCalledWith([...keys][0], 3600);
  });

  it('answers 404 for an unknown operator', async () => {
    const { service, tx } = setup();
    tx.operator.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.resendInvite(OPS, 'operator-x', CLAIM),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
