import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AircraftService } from '../aircraft/aircraft.service.js';
import type { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import type { OperatorsService } from '../operators/operators.service.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import { AdminAircraftPricingChangeDto } from './dto/operator-pricing.dto.js';
import { OperatorPricingService } from './operator-pricing.service.js';

/** Flyviman edits an operator's rates on its behalf (CR-3 F3). */

const OPERATOR_ID = '11111111-1111-4111-8111-111111111111';
const AIRCRAFT_ID = '22222222-2222-4222-8222-222222222222';
const FINANCE = { id: 'finance-1', role: 'FINANCE_ADMIN' } as AuthUser;
const OPERATOR_ADMIN = { id: 'op-admin-1', role: 'OPERATOR_ADMIN' } as AuthUser;
const REASON = 'Rates agreed with the operator by email';

const RATE = {
  id: 'rule-1',
  scope: 'AIRCRAFT',
  scopeRef: AIRCRAFT_ID,
  type: 'HOURLY_RATE',
  config: {
    amountMinor: 18_000_000,
    currency: 'INR',
    taxInclusive: false,
    commissionInclusive: false,
  },
  priority: 0,
  version: 1,
};

const AIRCRAFT_BODY = {
  hourlyRateMinor: 20_000_000,
  taxInclusive: false,
  commissionInclusive: false,
  minBillableHours: null,
};

function setup(
  options: {
    status?: string;
    /** Rules in force for the scope (read under the lock and after). */
    inForce?: unknown[];
    foreignAircraft?: boolean;
  } = {},
) {
  const inForce = options.inForce ?? [RATE];
  const tx = {
    $executeRaw: vi.fn(),
    pricingRule: {
      findMany: vi.fn().mockResolvedValue(inForce),
      update: vi.fn(),
      create: vi.fn().mockResolvedValue({ id: 'rule-2' }),
    },
  };
  const prisma = {
    $transaction: vi.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
    pricingRule: { findMany: vi.fn().mockResolvedValue(inForce) },
    location: { findMany: vi.fn().mockResolvedValue([]) },
    auditLog: { findFirst: vi.fn().mockResolvedValue(null) },
  };
  const operators = {
    getById: vi.fn().mockResolvedValue({
      id: OPERATOR_ID,
      status: options.status ?? 'APPROVED',
    }),
    accessFor: vi.fn().mockResolvedValue({
      operator: { id: OPERATOR_ID, status: options.status ?? 'APPROVED' },
    }),
    unknownAircraft: vi
      .fn()
      .mockImplementation((_operatorId: string, ids: string[]) =>
        Promise.resolve(options.foreignAircraft ? ids : []),
      ),
    administrators: vi
      .fn()
      .mockResolvedValue([{ id: 'op-admin-1', email: 'ops@operator.test' }]),
  };
  const audit = { record: vi.fn() };
  const aircraft = {
    registrations: vi
      .fn()
      .mockResolvedValue(new Map([[AIRCRAFT_ID, 'VT-ABC']])),
  };
  const notifications = { send: vi.fn() };
  const config = {
    getOrThrow: vi.fn().mockReturnValue('https://flyviman.test'),
  };
  const service = new OperatorPricingService(
    prisma as unknown as PrismaService,
    operators as unknown as OperatorsService,
    audit as unknown as AuditService,
    aircraft as unknown as AircraftService,
    notifications as unknown as NotificationsService,
    config as unknown as ConfigService,
  );
  return { tx, prisma, operators, audit, notifications, service };
}

describe('OperatorPricingService, changes made by Flyviman', () => {
  it('writes the new version with the reason and the administrator as actor, then tells the operator without amounts', async () => {
    const { tx, audit, notifications, service } = setup();
    await service.adminSetAircraft(FINANCE, OPERATOR_ID, AIRCRAFT_ID, {
      ...AIRCRAFT_BODY,
      reason: REASON,
    });

    expect(tx.pricingRule.create.mock.calls[0][0].data).toMatchObject({
      type: 'HOURLY_RATE',
      scope: 'AIRCRAFT',
      scopeRef: AIRCRAFT_ID,
      version: 2,
      createdById: 'finance-1',
    });
    expect(audit.record).toHaveBeenCalledOnce();
    expect(audit.record.mock.calls[0][0]).toMatchObject({
      action: 'pricing_rule.change',
      entityType: 'PricingRule',
      reason: REASON,
      actor: { id: 'finance-1', role: 'FINANCE_ADMIN' },
      before: { version: 1, config: { amountMinor: 18_000_000 } },
      after: { version: 2, config: { amountMinor: 20_000_000 } },
    });

    const sent = notifications.send.mock.calls.map(([input]) => input);
    expect(sent.map((input) => input.channel)).toEqual(['IN_APP', 'EMAIL']);
    for (const input of sent) {
      expect(input).toMatchObject({
        userId: 'op-admin-1',
        templateKey: 'operator.rates_changed',
      });
      expect(input.variables).toEqual({
        what: 'the rates of VT-ABC',
        date: expect.stringMatching(
          /^\d{1,2} \w{3} \d{4}, \d{1,2}:\d{2} [ap]m IST$/,
        ),
        reason: REASON,
        href: `/operator/aircraft/${AIRCRAFT_ID}`,
        link: `https://flyviman.test/operator/aircraft/${AIRCRAFT_ID}`,
      });
    }
  });

  it('keeps the saved change when telling the operator fails, and logs only a code', async () => {
    const { tx, notifications, service } = setup();
    notifications.send.mockRejectedValue(new Error(`mail to x@y.z: ${REASON}`));
    const logged = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    await expect(
      service.adminSetAircraft(FINANCE, OPERATOR_ID, AIRCRAFT_ID, {
        ...AIRCRAFT_BODY,
        reason: REASON,
      }),
    ).resolves.toBeDefined();
    expect(tx.pricingRule.create).toHaveBeenCalled();
    expect(logged).toHaveBeenCalledOnce();
    const line = String(logged.mock.calls[0][0]);
    expect(line).toContain('RATES_CHANGED_NOTICE_FAILED');
    expect(line).not.toContain('x@y.z');
    expect(line).not.toContain(REASON);
    logged.mockRestore();
  });

  it('writes nothing and tells no one when the values sent are those in force', async () => {
    const { tx, audit, notifications, service } = setup();
    await service.adminSetAircraft(FINANCE, OPERATOR_ID, AIRCRAFT_ID, {
      ...AIRCRAFT_BODY,
      hourlyRateMinor: 18_000_000,
      reason: REASON,
    });
    expect(tx.pricingRule.create).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
    expect(notifications.send).not.toHaveBeenCalled();
  });

  it('refuses an operator that is not approved with 409, before writing anything', async () => {
    for (const status of ['DRAFT', 'SUBMITTED', 'SUSPENDED', 'REJECTED']) {
      const { tx, notifications, service } = setup({ status });
      await expect(
        service.adminSetOperator(FINANCE, OPERATOR_ID, {
          minBillableHours: 2,
          positioningRateFactor: null,
          freeWithinKm: null,
          landingFallbackMinor: null,
          handlingFallbackMinor: null,
          reason: REASON,
        }),
      ).rejects.toMatchObject({ code: 'OPERATOR_NOT_APPROVED', status: 409 });
      await expect(
        service.adminSetAircraft(FINANCE, OPERATOR_ID, AIRCRAFT_ID, {
          ...AIRCRAFT_BODY,
          reason: REASON,
        }),
      ).rejects.toMatchObject({ code: 'OPERATOR_NOT_APPROVED' });
      expect(tx.pricingRule.create).not.toHaveBeenCalled();
      expect(notifications.send).not.toHaveBeenCalled();
    }
  });

  it("answers 404 for another operator's aircraft, on read and write", async () => {
    const { tx, service } = setup({ foreignAircraft: true });
    await expect(
      service.adminGetAircraft(OPERATOR_ID, AIRCRAFT_ID),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(
      service.adminSetAircraft(FINANCE, OPERATOR_ID, AIRCRAFT_ID, {
        ...AIRCRAFT_BODY,
        reason: REASON,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(tx.pricingRule.create).not.toHaveBeenCalled();
  });

  it("sets the operator's defaults through the same write, telling it where to look", async () => {
    const { tx, notifications, service } = setup({ inForce: [] });
    await service.adminSetOperator(FINANCE, OPERATOR_ID, {
      minBillableHours: 2,
      positioningRateFactor: null,
      freeWithinKm: null,
      landingFallbackMinor: null,
      handlingFallbackMinor: null,
      reason: REASON,
    });
    expect(tx.pricingRule.create.mock.calls[0][0].data).toMatchObject({
      type: 'MIN_BILLABLE_HOURS',
      scope: 'OPERATOR',
      scopeRef: OPERATOR_ID,
      config: { hours: 2 },
    });
    expect(notifications.send.mock.calls[0][0].variables).toMatchObject({
      what: 'your pricing defaults',
      href: '/operator/pricing',
    });
  });
});

describe('OperatorPricingService, the operator’s own changes', () => {
  it('records no reason and tells no one', async () => {
    const { audit, notifications, service } = setup();
    await service.setAircraft(OPERATOR_ADMIN, AIRCRAFT_ID, AIRCRAFT_BODY);
    expect(audit.record).toHaveBeenCalledOnce();
    expect(audit.record.mock.calls[0][0]).toMatchObject({
      reason: undefined,
      actor: { id: 'op-admin-1', role: 'OPERATOR_ADMIN' },
    });
    expect(notifications.send).not.toHaveBeenCalled();
  });
});

describe('lastChangedByFlyvimanAt', () => {
  it("is the newest change a finance or super administrator made to the scope's rules", async () => {
    const { prisma, service } = setup();
    prisma.auditLog.findFirst.mockResolvedValue({
      createdAt: new Date('2026-11-29T10:00:00.000Z'),
    });
    const view = await service.adminGetAircraft(OPERATOR_ID, AIRCRAFT_ID);
    expect(view.lastChangedByFlyvimanAt).toBe('2026-11-29T10:00:00.000Z');
    expect(prisma.auditLog.findFirst.mock.calls[0][0].where).toMatchObject({
      entityType: 'PricingRule',
      entityId: { in: ['rule-1'] },
      action: 'pricing_rule.change',
      actorRole: { in: ['FINANCE_ADMIN', 'SUPER_ADMIN'] },
    });
  });

  it('is null when Flyviman never changed them', async () => {
    const { service } = setup();
    expect(
      (await service.adminGetAircraft(OPERATOR_ID, AIRCRAFT_ID))
        .lastChangedByFlyvimanAt,
    ).toBeNull();
  });
});

describe('the reason Flyviman gives', () => {
  const problems = async (reason: unknown) =>
    (
      await validate(
        plainToInstance(AdminAircraftPricingChangeDto, {
          ...AIRCRAFT_BODY,
          reason,
        }),
      )
    )
      .filter((error) => error.property === 'reason')
      .flatMap((error) => Object.keys(error.constraints ?? {}));

  it('is required, trimmed to 10 to 500 characters of plain text', async () => {
    expect(await problems(undefined)).not.toEqual([]);
    expect(await problems('   too short   ')).toContain('minLength');
    expect(await problems('x'.repeat(501))).toContain('maxLength');
    expect(await problems('Agreed‮with the operator')).toContain('isPlainText');
    expect(await problems(REASON)).toEqual([]);
  });
});
