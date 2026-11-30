import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { indiaDateTime } from '../../common/india-date.js';
import { AppException } from '../../common/errors/app.exception.js';
import { Prisma } from '../../generated/prisma/client.js';
import {
  type AircraftCategory,
  NotificationChannel,
  OperatorStatus,
  PricingRuleScope,
  PricingRuleType,
  Role,
} from '../../generated/prisma/enums.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { OperatorsService } from '../operators/operators.service.js';
import { AircraftService } from '../aircraft/aircraft.service.js';
import { adminAccess } from '../operators/operator-access.js';
import type {
  AdminAircraftPricingChangeDto,
  AdminAircraftPricingDto,
  AdminOperatorPricingChangeDto,
  AdminOperatorPricingDto,
  AircraftPricingDto,
  AircraftPricingResponseDto,
  FixedRouteDto,
  MinHoursPer,
  OperatorPricingDto,
  OperatorPricingResponseDto,
} from './dto/operator-pricing.dto.js';
import type {
  SetShortNoticeDto,
  ShortNoticeViewDto,
} from './dto/short-notice.dto.js';
import { planRuleChanges } from './rule-changes.js';
import { resolveShortNotice, type RuleConfigs, type RuleRow } from './rules.js';
import { lockRuleKey } from './rule-lock.js';
import {
  checkShortNotice,
  isAirAmbulanceCategory,
  type ShortNoticeConfig,
} from './short-notice.js';

const OPERATOR_TYPES = [
  PricingRuleType.MIN_BILLABLE_HOURS,
  PricingRuleType.POSITIONING,
  PricingRuleType.LANDING,
  PricingRuleType.HANDLING,
  PricingRuleType.WAITING,
  PricingRuleType.OVERNIGHT,
  PricingRuleType.CREW,
  PricingRuleType.FUEL_SURCHARGE,
  PricingRuleType.PERMIT,
  PricingRuleType.NAVIGATION,
  PricingRuleType.OTHER,
] as const;

const AIRCRAFT_TYPES = [
  PricingRuleType.HOURLY_RATE,
  PricingRuleType.MIN_BILLABLE_HOURS,
  PricingRuleType.SECTOR_RATE,
  PricingRuleType.FIXED_ROUTE,
] as const;

/** Who wrote a rule: the signed-in caller, recorded on the rule and its audit row. */
type Actor = Pick<AuthUser, 'id' | 'role'>;

/** The roles whose rule changes count as Flyviman's, on the operator's behalf. */
const FLYVIMAN_ROLES = [Role.FINANCE_ADMIN, Role.SUPER_ADMIN];

/** Aircraft listed by the internal read; an operator's fleet is far smaller. */
const ADMIN_FLEET_LIMIT = 100;

const RULE_SELECT = {
  id: true,
  scope: true,
  scopeRef: true,
  type: true,
  config: true,
  priority: true,
  version: true,
} as const satisfies Prisma.PricingRuleSelect;

/**
 * Pricing inputs an operator administrator sets for their own organisation
 * and aircraft (M5 slice 2; pricing-engine.md, "Who edits what"), and that
 * a finance or super administrator may set on an approved operator's behalf,
 * with a reason (CR-3 F3). Only operator-owned rule types: commission,
 * markup, fees and tax are Flyviman's and are never written here. Every
 * change is a new rule version with an audit record (business rule 6).
 */
@Injectable()
export class OperatorPricingService {
  private readonly logger = new Logger(OperatorPricingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly operators: OperatorsService,
    private readonly audit: AuditService,
    private readonly aircraft: AircraftService,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService,
  ) {}

  async getOperator(user: AuthUser): Promise<OperatorPricingResponseDto> {
    return this.operatorView(await this.operatorOf(user));
  }

  /**
   * The internal read (M10): an operator's defaults and every aircraft's
   * rate, for finance and super administrators (security-rbac.md, "Submit
   * operator pricing inputs"). An unknown operator is 404. At most
   * `ADMIN_FLEET_LIMIT` aircraft, newest first.
   */
  async adminView(operatorId: string): Promise<AdminOperatorPricingDto> {
    const operator = await this.operators.getById(operatorId);
    const fleet = await this.aircraft.adminList({
      page: 1,
      pageSize: ADMIN_FLEET_LIMIT,
      operatorId,
    });
    const aircraft: AdminAircraftPricingDto[] = [];
    for (const row of fleet.items) {
      aircraft.push({
        ...(await this.aircraftView(row.id)),
        registration: row.registration,
        manufacturer: row.manufacturer,
        model: row.model,
        pricingModel: row.pricingModel,
      });
    }
    return {
      operatorId: operator.id,
      operatorName: operator.legalName,
      operator: await this.operatorView(operator.id),
      aircraft,
      aircraftTotal: fleet.total,
    };
  }

  private async operatorView(
    operatorId: string,
  ): Promise<OperatorPricingResponseDto> {
    return toOperatorDto(
      await this.inForce(PricingRuleScope.OPERATOR, operatorId, OPERATOR_TYPES),
      await this.lastChangedByFlyviman(
        PricingRuleScope.OPERATOR,
        operatorId,
        OPERATOR_TYPES,
      ),
    );
  }

  async setOperator(
    user: AuthUser,
    dto: OperatorPricingDto,
  ): Promise<OperatorPricingResponseDto> {
    const operatorId = await this.approvedOperatorOf(user);
    await this.writeOperator(user, operatorId, dto);
    return this.operatorView(operatorId);
  }

  /**
   * A finance or super administrator sets an approved operator's defaults
   * on its behalf (CR-3 F3). Unknown operator 404; not approved 409 (owner,
   * 2026-11-30). The operator's administrators are told when anything
   * changed, with the reason and no amounts.
   */
  async adminSetOperator(
    actor: Actor,
    operatorId: string,
    dto: AdminOperatorPricingChangeDto,
  ): Promise<OperatorPricingResponseDto> {
    await this.approvedOperator(operatorId);
    const { reason, ...input } = dto;
    if (await this.writeOperator(actor, operatorId, input, reason)) {
      await this.notifyRatesChanged(operatorId, reason, {
        what: 'your pricing defaults',
        href: '/operator/pricing',
      });
    }
    return this.operatorView(operatorId);
  }

  /**
   * Writes the operator-wide defaults as new rule versions; true when any
   * rule changed. The caller has checked who may write for `operatorId`.
   */
  private async writeOperator(
    actor: Actor,
    operatorId: string,
    dto: OperatorPricingDto,
    reason?: string,
  ): Promise<boolean> {
    const desired = new Map<string, unknown>([
      [
        PricingRuleType.POSITIONING,
        dto.positioningRateFactor == null
          ? null
          : {
              rateFactor: dto.positioningRateFactor,
              freeWithinKm: dto.freeWithinKm ?? 0,
            },
      ],
      [
        PricingRuleType.LANDING,
        dto.landingFallbackMinor == null
          ? null
          : { amountMinor: dto.landingFallbackMinor },
      ],
      [
        PricingRuleType.HANDLING,
        dto.handlingFallbackMinor == null
          ? null
          : { amountMinor: dto.handlingFallbackMinor },
      ],
    ]);
    // Optional charges: left out keeps what is in force; null clears.
    const amounts = [
      [PricingRuleType.OVERNIGHT, dto.overnightMinor],
      [PricingRuleType.CREW, dto.crewNightMinor],
      [PricingRuleType.FUEL_SURCHARGE, dto.fuelSurchargePerFlightMinor],
      [PricingRuleType.PERMIT, dto.permitPerFlightMinor],
      [PricingRuleType.NAVIGATION, dto.navigationPerFlightMinor],
    ] as const;
    for (const [type, amountMinor] of amounts) {
      if (amountMinor !== undefined) {
        desired.set(type, amountMinor == null ? null : { amountMinor });
      }
    }
    return this.save(
      actor,
      PricingRuleScope.OPERATOR,
      operatorId,
      OPERATOR_TYPES,
      (current) => {
        // Read under the lock, so a field left out keeps the value in force
        // even when another save lands first.
        desired.set(
          PricingRuleType.MIN_BILLABLE_HOURS,
          minHoursConfig(
            dto.minBillableHours,
            dto.minBillableHoursPer,
            storedConfig(current, 'MIN_BILLABLE_HOURS'),
          ),
        );
        const waiting = waitingConfig(dto, storedConfig(current, 'WAITING'));
        if (waiting !== undefined)
          desired.set(PricingRuleType.WAITING, waiting);
        const other = otherConfig(dto, storedConfig(current, 'OTHER'));
        if (other !== undefined) desired.set(PricingRuleType.OTHER, other);
        return desired;
      },
      reason,
    );
  }

  async getAircraft(
    user: AuthUser,
    aircraftId: string,
  ): Promise<AircraftPricingResponseDto> {
    await this.aircraftOf(await this.operatorOf(user), aircraftId);
    return this.aircraftView(aircraftId);
  }

  /** One aircraft's rate, for finance and super administrators; another operator's aircraft is 404. */
  async adminGetAircraft(
    operatorId: string,
    aircraftId: string,
  ): Promise<AircraftPricingResponseDto> {
    await this.operators.getById(operatorId);
    await this.aircraftOf(operatorId, aircraftId);
    return this.aircraftView(aircraftId);
  }

  private async aircraftView(
    aircraftId: string,
  ): Promise<AircraftPricingResponseDto> {
    const rules = await this.inForce(
      PricingRuleScope.AIRCRAFT,
      aircraftId,
      AIRCRAFT_TYPES,
    );
    const routes = configOf(rules, 'FIXED_ROUTE')?.routes ?? [];
    const names = new Map(
      (
        await this.prisma.location.findMany({
          where: {
            id: {
              in: routes.flatMap((route) => [
                route.originId,
                route.destinationId,
              ]),
            },
          },
          select: { id: true, name: true },
        })
      ).map((location) => [location.id, location.name]),
    );
    return toAircraftDto(
      aircraftId,
      rules,
      names,
      await this.lastChangedByFlyviman(
        PricingRuleScope.AIRCRAFT,
        aircraftId,
        AIRCRAFT_TYPES,
      ),
    );
  }

  async setAircraft(
    user: AuthUser,
    aircraftId: string,
    dto: AircraftPricingDto,
  ): Promise<AircraftPricingResponseDto> {
    const operatorId = await this.approvedOperatorOf(user);
    await this.aircraftOf(operatorId, aircraftId);
    await this.writeAircraft(user, aircraftId, dto);
    return this.aircraftView(aircraftId);
  }

  /**
   * A finance or super administrator sets one aircraft's rate on an
   * approved operator's behalf (CR-3 F3): unknown operator 404, not
   * approved 409, another operator's aircraft 404. The operator's
   * administrators are told when anything changed.
   */
  async adminSetAircraft(
    actor: Actor,
    operatorId: string,
    aircraftId: string,
    dto: AdminAircraftPricingChangeDto,
  ): Promise<AircraftPricingResponseDto> {
    await this.approvedOperator(operatorId);
    await this.aircraftOf(operatorId, aircraftId);
    const { reason, ...input } = dto;
    if (await this.writeAircraft(actor, aircraftId, input, reason)) {
      const registration = (
        await this.aircraft.registrations([aircraftId])
      ).get(aircraftId);
      await this.notifyRatesChanged(operatorId, reason, {
        what: registration
          ? `the rates of ${registration}`
          : 'an aircraft’s rates',
        href: `/operator/aircraft/${aircraftId}`,
      });
    }
    return this.aircraftView(aircraftId);
  }

  /**
   * Writes one aircraft's rates as new rule versions; true when any rule
   * changed. The caller has checked who may write for `aircraftId`.
   */
  private async writeAircraft(
    actor: Actor,
    aircraftId: string,
    dto: AircraftPricingDto,
    reason?: string,
  ): Promise<boolean> {
    if (dto.fixedRoutes) await this.checkFixedRoutes(dto.fixedRoutes);
    const flags = {
      taxInclusive: dto.taxInclusive,
      commissionInclusive: dto.commissionInclusive,
    };
    return this.save(
      actor,
      PricingRuleScope.AIRCRAFT,
      aircraftId,
      AIRCRAFT_TYPES,
      (current) => {
        // The flags belong to all the aircraft's rates: a rate left out is
        // kept, under the flags sent.
        const desired = new Map<string, unknown>([
          [
            PricingRuleType.HOURLY_RATE,
            dto.hourlyRateMinor == null
              ? null
              : {
                  amountMinor: dto.hourlyRateMinor,
                  currency: 'INR',
                  ...flags,
                },
          ],
          [
            PricingRuleType.MIN_BILLABLE_HOURS,
            minHoursConfig(
              dto.minBillableHours,
              dto.minBillableHoursPer,
              storedConfig(current, 'MIN_BILLABLE_HOURS'),
            ),
          ],
        ]);
        const sector =
          dto.sectorRateMinor === undefined
            ? storedConfig(current, 'SECTOR_RATE')?.amountMinor
            : dto.sectorRateMinor;
        if (sector !== undefined) {
          desired.set(
            PricingRuleType.SECTOR_RATE,
            sector === null
              ? null
              : { amountMinor: sector, currency: 'INR', ...flags },
          );
        }
        const routes =
          dto.fixedRoutes === undefined
            ? storedConfig(current, 'FIXED_ROUTE')?.routes
            : dto.fixedRoutes;
        if (routes !== undefined) {
          desired.set(
            PricingRuleType.FIXED_ROUTE,
            routes === null || routes.length === 0
              ? null
              : {
                  currency: 'INR',
                  ...flags,
                  routes: routes.map(
                    ({ originId, destinationId, amountMinor }) => ({
                      originId,
                      destinationId,
                      amountMinor,
                    }),
                  ),
                },
          );
        }
        return desired;
      },
      reason,
    );
  }

  // --- Short-notice pricing (CR-4) ----------------------------------------

  // Short-notice curves are Flyviman's (owner, 2026-11-30): finance and
  // super administrators set an operator's fleet curve and its aircraft's
  // curves. Operators neither see nor change them, so a change is not told
  // to them and never moves `lastChangedByFlyvimanAt` of their rates.

  /** An operator's fleet curve, for finance and super administrators. */
  async adminGetShortNotice(operatorId: string): Promise<ShortNoticeViewDto> {
    await this.operators.getById(operatorId);
    return this.shortNoticeView(operatorId, null);
  }

  /**
   * Sets an approved operator's fleet curve, with a reason: unknown 404,
   * not approved 409.
   */
  async adminSetShortNotice(
    actor: Actor,
    operatorId: string,
    dto: SetShortNoticeDto & { reason: string },
  ): Promise<ShortNoticeViewDto> {
    await this.approvedOperator(operatorId);
    const { reason, ...input } = dto;
    await this.writeShortNotice(
      actor,
      PricingRuleScope.OPERATOR,
      operatorId,
      input,
      reason,
    );
    return this.shortNoticeView(operatorId, null);
  }

  async adminGetAircraftShortNotice(
    operatorId: string,
    aircraftId: string,
  ): Promise<ShortNoticeViewDto> {
    await this.operators.getById(operatorId);
    const aircraft = await this.aircraft.inReach(
      adminAccess(operatorId),
      aircraftId,
    );
    return this.shortNoticeView(operatorId, aircraft);
  }

  async adminSetAircraftShortNotice(
    actor: Actor,
    operatorId: string,
    aircraftId: string,
    dto: SetShortNoticeDto & { reason: string },
  ): Promise<ShortNoticeViewDto> {
    await this.approvedOperator(operatorId);
    const aircraft = await this.aircraft.inReach(
      adminAccess(operatorId),
      aircraftId,
    );
    // Air ambulance is never priced for short notice (rule 7): a curve on
    // one would be shown and never applied.
    if (isAirAmbulanceCategory(aircraft.category)) {
      throw new AppException(
        'VALIDATION_ERROR',
        'An air ambulance aircraft has no short-notice pricing.',
        HttpStatus.BAD_REQUEST,
        [{ field: 'aircraftId', issue: 'is an air ambulance aircraft' }],
      );
    }
    const { reason, ...input } = dto;
    await this.writeShortNotice(
      actor,
      PricingRuleScope.AIRCRAFT,
      aircraftId,
      input,
      reason,
    );
    return this.shortNoticeView(operatorId, aircraft);
  }

  /** Sets or removes one level's curve as a new rule version; true when it changed. */
  private async writeShortNotice(
    actor: Actor,
    scope: PricingRuleScope,
    scopeRef: string,
    dto: SetShortNoticeDto,
    reason?: string,
  ): Promise<boolean> {
    const config = shortNoticeConfig(dto);
    return this.save(
      actor,
      scope,
      scopeRef,
      [PricingRuleType.SHORT_NOTICE],
      () => new Map([[PricingRuleType.SHORT_NOTICE, config]]),
      reason,
    );
  }

  /**
   * The fleet's (no aircraft) or one aircraft's short-notice pricing,
   * resolved exactly as the engine resolves it. The fleet view has no
   * category, so only the platform master switch and default apply there.
   */
  private async shortNoticeView(
    operatorId: string,
    aircraft: { id: string; category: AircraftCategory } | null,
  ): Promise<ShortNoticeViewDto> {
    const now = new Date();
    const rules = await this.prisma.pricingRule.findMany({
      where: {
        type: PricingRuleType.SHORT_NOTICE,
        isActive: true,
        validFrom: { lte: now },
        AND: [
          { OR: [{ validTo: null }, { validTo: { gt: now } }] },
          {
            OR: [
              { scope: PricingRuleScope.PLATFORM },
              ...(aircraft
                ? [
                    {
                      scope: PricingRuleScope.CATEGORY,
                      scopeRef: aircraft.category,
                    },
                    {
                      scope: PricingRuleScope.AIRCRAFT,
                      scopeRef: aircraft.id,
                    },
                  ]
                : []),
              { scope: PricingRuleScope.OPERATOR, scopeRef: operatorId },
            ],
          },
        ],
      },
      orderBy: [{ scope: 'asc' }, { version: 'desc' }],
      select: RULE_SELECT,
    });
    const { rule, masterEnabled } = resolveShortNotice(rules, {
      aircraftId: aircraft?.id ?? '',
      operatorId,
      // No category for the fleet: no category rule applies.
      category: (aircraft?.category ?? '') as AircraftCategory,
    });
    const ownScope = aircraft
      ? PricingRuleScope.AIRCRAFT
      : PricingRuleScope.OPERATOR;
    const own = rules.find((row) => row.scope === ownScope);
    const platform = rules.find(
      (row) => row.scope === PricingRuleScope.PLATFORM,
    );
    const off = { enabled: false, steps: [] };
    // Air ambulance pays no short-notice adjustment (rule 7): nothing is in
    // force for it, whatever the platform default says.
    const exempt = isAirAmbulanceCategory(aircraft?.category ?? null);
    return {
      own: own ? storedCurve(own.config) : null,
      effective: exempt
        ? {
            ...off,
            source: (rule?.scope ??
              'PLATFORM') as ShortNoticeViewDto['effective']['source'],
          }
        : rule
          ? {
              ...storedCurve(rule.config),
              source: rule.scope as ShortNoticeViewDto['effective']['source'],
            }
          : { ...off, source: 'PLATFORM' },
      masterEnabled,
      platformDefault: platform ? storedCurve(platform.config) : off,
    };
  }

  // --- Internals ----------------------------------------------------------

  /** Each route between two different active locations, listed once. */
  private async checkFixedRoutes(routes: FixedRouteDto[]): Promise<void> {
    const ids = [
      ...new Set(routes.flatMap((r) => [r.originId, r.destinationId])),
    ];
    const active = new Set(
      (
        await this.prisma.location.findMany({
          where: { id: { in: ids }, isActive: true },
          select: { id: true },
        })
      ).map((location) => location.id),
    );
    const problems = fixedRouteProblems(routes, active);
    if (problems.length > 0) {
      throw new AppException(
        'VALIDATION_ERROR',
        'The fixed routes are not valid.',
        HttpStatus.BAD_REQUEST,
        problems,
      );
    }
  }

  private async operatorOf(user: AuthUser): Promise<string> {
    const { operator } = await this.operators.accessFor(user);
    return operator.id;
  }

  /**
   * Changing rates needs an approved operator (security-rbac.md); reading
   * stays open, so a suspended operator still sees what it had set.
   */
  private async approvedOperatorOf(user: AuthUser): Promise<string> {
    const { operator } = await this.operators.accessFor(user);
    if (operator.status !== OperatorStatus.APPROVED) {
      throw new AppException(
        'OPERATOR_NOT_APPROVED',
        'Only an approved operator can change pricing.',
        HttpStatus.CONFLICT,
      );
    }
    return operator.id;
  }

  /**
   * Flyviman changes rates only for an approved operator (owner,
   * 2026-11-30): unknown 404, any other status 409.
   */
  private async approvedOperator(operatorId: string): Promise<void> {
    const operator = await this.operators.getById(operatorId);
    if (operator.status !== OperatorStatus.APPROVED) {
      throw new AppException(
        'OPERATOR_NOT_APPROVED',
        'Rates can be changed only for an approved operator.',
        HttpStatus.CONFLICT,
      );
    }
  }

  /** The aircraft must be the operator's; otherwise it is not found. */
  private async aircraftOf(
    operatorId: string,
    aircraftId: string,
  ): Promise<void> {
    const unknown = await this.operators.unknownAircraft(operatorId, [
      aircraftId,
    ]);
    if (unknown.length > 0) {
      throw new AppException(
        'NOT_FOUND',
        'Aircraft not found.',
        HttpStatus.NOT_FOUND,
      );
    }
  }

  /**
   * When a finance or super administrator last changed a rule of this scope
   * (an operator's defaults or one aircraft's rates), from the audit trail:
   * every write, a cleared value included, records `pricing_rule.change`
   * against the rule closed or created.
   */
  private async lastChangedByFlyviman(
    scope: PricingRuleScope,
    scopeRef: string,
    types: readonly PricingRuleType[],
  ): Promise<string | null> {
    // Only the types the operator sees: Flyviman's short-notice curves at
    // this scope are not the operator's (owner, 2026-11-30).
    const rules = await this.prisma.pricingRule.findMany({
      where: { scope, scopeRef, type: { in: [...types] } },
      select: { id: true },
    });
    if (rules.length === 0) return null;
    const last = await this.prisma.auditLog.findFirst({
      where: {
        entityType: 'PricingRule',
        entityId: { in: rules.map((rule) => rule.id) },
        action: 'pricing_rule.change',
        actorRole: { in: FLYVIMAN_ROLES },
      },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    return last?.createdAt.toISOString() ?? null;
  }

  /**
   * Tells the operator's administrators that Flyviman changed its rates:
   * when, why and where to see them, never the amounts. Sent after the
   * change has committed, so a failure is logged as a code, never thrown:
   * the saved change stands.
   */
  private async notifyRatesChanged(
    operatorId: string,
    reason: string,
    subject: { what: string; href: string },
  ): Promise<void> {
    try {
      const origin = this.config.getOrThrow<string>('WEB_ORIGIN');
      const variables = {
        what: subject.what,
        date: indiaDateTime(new Date()),
        reason,
        href: subject.href,
        link: `${origin}${subject.href}`,
      };
      for (const administrator of await this.operators.administrators(
        operatorId,
      )) {
        await this.notifications.send({
          userId: administrator.id,
          channel: NotificationChannel.IN_APP,
          templateKey: 'operator.rates_changed',
          variables,
        });
        if (administrator.email) {
          await this.notifications.send({
            userId: administrator.id,
            channel: NotificationChannel.EMAIL,
            templateKey: 'operator.rates_changed',
            to: administrator.email,
            variables,
          });
        }
      }
    } catch (error) {
      this.logger.error(
        `RATES_CHANGED_NOTICE_FAILED: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
    }
  }

  private async inForce(
    scope: PricingRuleScope,
    scopeRef: string,
    types: readonly PricingRuleType[],
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<Map<string, RuleRow>> {
    const now = new Date();
    const rows = await db.pricingRule.findMany({
      where: {
        scope,
        scopeRef,
        type: { in: [...types] },
        isActive: true,
        validFrom: { lte: now },
        OR: [{ validTo: null }, { validTo: { gt: now } }],
      },
      orderBy: { version: 'desc' },
      select: RULE_SELECT,
    });
    const byType = new Map<string, RuleRow>();
    for (const row of rows)
      if (!byType.has(row.type)) byType.set(row.type, row);
    return byType;
  }

  /**
   * Writes the planned changes under the rule locks, each a new version with
   * an audit record carrying the actor and, for Flyviman's changes, the
   * reason. True when anything changed.
   */
  private async save(
    actor: Actor,
    scope: PricingRuleScope,
    scopeRef: string,
    types: readonly PricingRuleType[],
    /** The settings wanted, given what is in force under the locks. */
    plan: (current: Map<string, RuleRow>) => Map<string, unknown>,
    reason?: string,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      // One lock per rule key, in a fixed order so two saves never wait on
      // each other in a cycle; the in-force read then sees any save that
      // finished first (security review M2).
      for (const type of [...types].sort()) {
        await lockRuleKey(tx, type, scope, scopeRef);
      }
      const now = new Date();
      const current = await this.inForce(scope, scopeRef, types, tx);
      const changes = planRuleChanges(current, plan(current));
      for (const change of changes) {
        if (change.close) {
          await tx.pricingRule.update({
            where: { id: change.close.id },
            data: { isActive: false, validTo: now },
          });
        }
        const created = change.create
          ? await tx.pricingRule.create({
              data: {
                scope,
                scopeRef,
                type: change.type as PricingRuleType,
                config: change.create.config as Prisma.InputJsonValue,
                version: change.create.version,
                validFrom: now,
                createdById: actor.id,
              },
              select: { id: true },
            })
          : null;
        await this.audit.record(
          {
            action: 'pricing_rule.change',
            entityType: 'PricingRule',
            entityId: created?.id ?? change.close!.id,
            before: change.close
              ? ({
                  type: change.type,
                  scope,
                  scopeRef,
                  version: change.close.version,
                  config: change.close.config,
                } as Prisma.InputJsonValue)
              : undefined,
            after: change.create
              ? ({
                  type: change.type,
                  scope,
                  scopeRef,
                  version: change.create.version,
                  config: change.create.config,
                } as Prisma.InputJsonValue)
              : undefined,
            reason,
            actor: { id: actor.id, role: actor.role },
          },
          tx,
        );
      }
      return changes.length > 0;
    });
  }
}

/**
 * The waiting rule wanted: undefined to leave it, null to clear it. Each of
 * `waitingHourlyMinor` and `waitingFreeHours` left out keeps its stored
 * value; `waitingHourlyMinor: null` clears the rule; `waitingFreeHours:
 * null` is 0. Free hours without a rate on record or sent set nothing.
 */
export function waitingConfig(
  dto: Pick<OperatorPricingDto, 'waitingHourlyMinor' | 'waitingFreeHours'>,
  stored: RuleConfigs['WAITING'] | undefined,
): RuleConfigs['WAITING'] | null | undefined {
  if (dto.waitingHourlyMinor === null) return null;
  if (
    dto.waitingHourlyMinor === undefined &&
    dto.waitingFreeHours === undefined
  ) {
    return undefined;
  }
  const amountMinor = dto.waitingHourlyMinor ?? stored?.amountMinor;
  if (amountMinor === undefined) return undefined;
  const freeHours =
    dto.waitingFreeHours === undefined
      ? (stored?.freeHours ?? 0)
      : (dto.waitingFreeHours ?? 0);
  return { amountMinor, freeHours };
}

/**
 * The minimum billable hours wanted: null clears; `per` left out keeps the
 * stored one; `LEG` (or null) is stored as no `per`, so a rule saved
 * unchanged stays equal and writes nothing.
 */
export function minHoursConfig(
  hours: number | null,
  per: MinHoursPer | null | undefined,
  stored: RuleConfigs['MIN_BILLABLE_HOURS'] | undefined,
): RuleConfigs['MIN_BILLABLE_HOURS'] | null {
  if (hours == null) return null;
  const wanted = per === undefined ? stored?.per : per;
  return wanted === 'DAY' ? { hours, per: 'DAY' } : { hours };
}

/**
 * The other charge wanted: undefined to leave it, null to clear it. Each of
 * `otherChargeMinor` and `otherChargeLabel` left out keeps its stored
 * value; a new charge needs a label. A label alone, with no charge on
 * record, sets nothing.
 */
export function otherConfig(
  dto: Pick<OperatorPricingDto, 'otherChargeMinor' | 'otherChargeLabel'>,
  stored: RuleConfigs['OTHER'] | undefined,
): RuleConfigs['OTHER'] | null | undefined {
  if (dto.otherChargeMinor === null) return null;
  if (
    dto.otherChargeMinor === undefined &&
    dto.otherChargeLabel === undefined
  ) {
    return undefined;
  }
  const amountMinor = dto.otherChargeMinor ?? stored?.amountMinor;
  if (amountMinor === undefined) return undefined;
  const label = dto.otherChargeLabel ?? stored?.label;
  if (label === undefined) {
    throw new AppException(
      'VALIDATION_ERROR',
      'The other charge needs a name.',
      HttpStatus.BAD_REQUEST,
      [
        {
          field: 'otherChargeLabel',
          issue: 'is required with otherChargeMinor',
        },
      ],
    );
  }
  return { label, amountMinor };
}

/** Problems with a list of fixed routes, given the active location ids. */
export function fixedRouteProblems(
  routes: FixedRouteDto[],
  active: ReadonlySet<string>,
): { field: string; issue: string }[] {
  const problems: { field: string; issue: string }[] = [];
  const seen = new Set<string>();
  routes.forEach((route, index) => {
    const at = `fixedRoutes[${index}]`;
    for (const key of ['originId', 'destinationId'] as const) {
      if (!active.has(route[key])) {
        problems.push({
          field: `${at}.${key}`,
          issue: 'must be an active location',
        });
      }
    }
    if (route.originId === route.destinationId) {
      problems.push({
        field: `${at}.destinationId`,
        issue: 'must differ from the origin',
      });
    }
    const pair = [route.originId, route.destinationId].sort().join(':');
    if (seen.has(pair)) {
      problems.push({
        field: at,
        issue: 'lists a route already listed (either direction)',
      });
    }
    seen.add(pair);
  });
  return problems;
}

/**
 * The curve a PUT asks for: null to inherit (`{ inherit: true }` alone),
 * else checked and normalised (`checkShortNotice`). 400 otherwise.
 */
export function shortNoticeConfig(
  dto: SetShortNoticeDto,
): RuleConfigs['SHORT_NOTICE'] | null {
  if (dto.inherit === true) {
    if (dto.enabled !== undefined || dto.steps !== undefined) {
      throw new AppException(
        'VALIDATION_ERROR',
        'The short-notice pricing is not valid.',
        HttpStatus.BAD_REQUEST,
        [{ field: 'inherit', issue: 'is not combined with enabled or steps' }],
      );
    }
    return null;
  }
  const check = checkShortNotice(
    { enabled: dto.enabled, steps: dto.steps },
    '',
  );
  if (!check.ok) {
    throw new AppException(
      'VALIDATION_ERROR',
      'The short-notice pricing is not valid.',
      HttpStatus.BAD_REQUEST,
      check.errors.map((error) => ({
        field: error.field,
        issue: error.message,
      })),
    );
  }
  return check.config;
}

/** A stored curve as the API shows it; anything malformed shows as off. */
function storedCurve(config: unknown): ShortNoticeConfig {
  const check = checkShortNotice(config);
  return check.ok ? check.config : { enabled: false, steps: [] };
}

function storedConfig<K extends keyof RuleConfigs>(
  rules: Map<string, RuleRow>,
  type: K,
): RuleConfigs[K] | undefined {
  return rules.get(type)?.config as RuleConfigs[K] | undefined;
}

function configOf<K extends keyof RuleConfigs>(
  rules: Map<string, RuleRow>,
  type: K,
): RuleConfigs[K] | null {
  return (rules.get(type)?.config as RuleConfigs[K] | undefined) ?? null;
}

function toOperatorDto(
  rules: Map<string, RuleRow>,
  lastChangedByFlyvimanAt: string | null,
): OperatorPricingResponseDto {
  const positioning = configOf(rules, 'POSITIONING');
  const waiting = configOf(rules, 'WAITING');
  const minimum = configOf(rules, 'MIN_BILLABLE_HOURS');
  const other = configOf(rules, 'OTHER');
  return {
    currency: 'INR',
    minBillableHours: minimum?.hours ?? null,
    positioningRateFactor: positioning?.rateFactor ?? null,
    freeWithinKm: positioning ? (positioning.freeWithinKm ?? 0) : null,
    landingFallbackMinor: configOf(rules, 'LANDING')?.amountMinor ?? null,
    handlingFallbackMinor: configOf(rules, 'HANDLING')?.amountMinor ?? null,
    waitingHourlyMinor: waiting?.amountMinor ?? null,
    waitingFreeHours: waiting?.freeHours ?? null,
    overnightMinor: configOf(rules, 'OVERNIGHT')?.amountMinor ?? null,
    crewNightMinor: configOf(rules, 'CREW')?.amountMinor ?? null,
    minBillableHoursPer: minimum ? (minimum.per ?? 'LEG') : null,
    fuelSurchargePerFlightMinor:
      configOf(rules, 'FUEL_SURCHARGE')?.amountMinor ?? null,
    permitPerFlightMinor: configOf(rules, 'PERMIT')?.amountMinor ?? null,
    navigationPerFlightMinor:
      configOf(rules, 'NAVIGATION')?.amountMinor ?? null,
    otherChargeMinor: other?.amountMinor ?? null,
    otherChargeLabel: other?.label ?? null,
    lastChangedByFlyvimanAt,
  };
}

function toAircraftDto(
  aircraftId: string,
  rules: Map<string, RuleRow>,
  names: Map<string, string>,
  lastChangedByFlyvimanAt: string | null,
): AircraftPricingResponseDto {
  const rate = configOf(rules, 'HOURLY_RATE');
  const sector = configOf(rules, 'SECTOR_RATE');
  const fixed = configOf(rules, 'FIXED_ROUTE');
  const minimum = configOf(rules, 'MIN_BILLABLE_HOURS');
  // Saved together, so any rate in force carries the aircraft's flags.
  const flags = rate ?? sector ?? fixed;
  return {
    aircraftId,
    currency: 'INR',
    hourlyRateMinor: rate?.amountMinor ?? null,
    taxInclusive: flags?.taxInclusive ?? false,
    commissionInclusive: flags?.commissionInclusive ?? false,
    minBillableHours: minimum?.hours ?? null,
    minBillableHoursPer: minimum ? (minimum.per ?? 'LEG') : null,
    sectorRateMinor: sector?.amountMinor ?? null,
    fixedRoutes: (fixed?.routes ?? []).map((route) => ({
      ...route,
      originName: names.get(route.originId) ?? '',
      destinationName: names.get(route.destinationId) ?? '',
    })),
    lastChangedByFlyvimanAt,
  };
}
