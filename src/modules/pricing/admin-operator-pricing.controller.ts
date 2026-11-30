import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
} from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Role } from '../../generated/prisma/enums.js';
import { CurrentUser, Roles } from '../auth/auth.decorators.js';
import type { AuthUser } from '../auth/auth-user.js';
import {
  AdminAircraftPricingChangeDto,
  AdminOperatorPricingChangeDto,
  AdminOperatorPricingDto,
  AircraftPricingResponseDto,
  OperatorPricingResponseDto,
} from './dto/operator-pricing.dto.js';
import {
  AdminSetShortNoticeDto,
  ShortNoticeViewDto,
} from './dto/short-notice.dto.js';
import { OperatorPricingService } from './operator-pricing.service.js';

/**
 * An operator's pricing inputs for Flyviman staff (M10): the internal read,
 * and changes made on an approved operator's behalf with a reason (CR-3
 * F3). Each change is versioned, audited with the reason, and told to the
 * operator's administrators.
 */
@ApiTags('admin: pricing')
@ApiCookieAuth()
// Operators' rates are commercial: finance and super admin only (owner,
// 2026-11-20).
@Roles(Role.FINANCE_ADMIN, Role.SUPER_ADMIN)
@Controller('admin/operators')
export class AdminOperatorPricingController {
  constructor(private readonly pricing: OperatorPricingService) {}

  @Get(':id/pricing')
  @ApiOperation({
    summary: "An operator's rates and charges",
    description:
      'The operator-wide defaults and each aircraft’s rate in force now. Finance and super administrators only (403 for operations). 404 for an unknown operator.',
  })
  @ApiOkResponse({ type: AdminOperatorPricingDto })
  get(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<AdminOperatorPricingDto> {
    return this.pricing.adminView(id);
  }

  @Put(':id/pricing')
  @ApiOperation({
    summary:
      "Set an operator's pricing defaults on its behalf (new rule versions, audited)",
    description:
      'The same fields as `PUT /operator/pricing`, plus a reason (10 to 500 characters) kept in the audit record. 404 for an unknown operator; 409 `OPERATOR_NOT_APPROVED` unless the operator is approved. When anything changed, the operator’s administrators are told when and why, without amounts.',
  })
  @ApiOkResponse({ type: OperatorPricingResponseDto })
  setOperator(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdminOperatorPricingChangeDto,
  ): Promise<OperatorPricingResponseDto> {
    return this.pricing.adminSetOperator(user, id, dto);
  }

  @Get(':id/aircraft/:aircraftId/pricing')
  @ApiOperation({
    summary: "One of an operator's aircraft's rates",
    description:
      '404 for an unknown operator, or an aircraft that is not this operator’s.',
  })
  @ApiOkResponse({ type: AircraftPricingResponseDto })
  getAircraft(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('aircraftId', ParseUUIDPipe) aircraftId: string,
  ): Promise<AircraftPricingResponseDto> {
    return this.pricing.adminGetAircraft(id, aircraftId);
  }

  @Put(':id/aircraft/:aircraftId/pricing')
  @ApiOperation({
    summary:
      "Set one aircraft's rates on the operator's behalf (new rule versions, audited)",
    description:
      'The same fields as `PUT /operator/aircraft/:id/pricing`, plus a reason (10 to 500 characters) kept in the audit record. 404 for an unknown operator or an aircraft that is not its; 409 `OPERATOR_NOT_APPROVED` unless the operator is approved. When anything changed, the operator’s administrators are told when and why, without amounts.',
  })
  @ApiOkResponse({ type: AircraftPricingResponseDto })
  setAircraft(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('aircraftId', ParseUUIDPipe) aircraftId: string,
    @Body() dto: AdminAircraftPricingChangeDto,
  ): Promise<AircraftPricingResponseDto> {
    return this.pricing.adminSetAircraft(user, id, aircraftId, dto);
  }

  @Get(':id/pricing/short-notice')
  @ApiOperation({
    summary: "An operator's fleet short-notice pricing (CR-4)",
    description:
      'The operator’s own fleet curve (null when it inherits), the curve in force without an aircraft (the fleet curve or the platform default), the platform master switch and the platform default. Flyviman’s only: operators never see it (owner, 2026-11-30); 403 for operations (D-179); 404 for an unknown operator.',
  })
  @ApiOkResponse({ type: ShortNoticeViewDto })
  getShortNotice(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ShortNoticeViewDto> {
    return this.pricing.adminGetShortNotice(id);
  }

  @Put(':id/pricing/short-notice')
  @ApiOperation({
    summary:
      "Set or remove an operator's fleet short-notice curve (new rule version, audited)",
    description:
      '`{ enabled, steps, reason }` sets the fleet curve (`enabled: false` switches it off for the fleet and keeps the steps); `{ inherit: true, reason }` removes it, so the platform default applies. A platform or category master switch that is off still wins. The reason (10 to 500 characters) is kept in the audit record. 404 for an unknown operator; 409 `OPERATOR_NOT_APPROVED` unless the operator is approved. The operator is not told.',
  })
  @ApiOkResponse({ type: ShortNoticeViewDto })
  setShortNotice(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdminSetShortNoticeDto,
  ): Promise<ShortNoticeViewDto> {
    return this.pricing.adminSetShortNotice(user, id, dto);
  }

  @Get(':id/aircraft/:aircraftId/pricing/short-notice')
  @ApiOperation({
    summary: "One of an operator's aircraft's short-notice pricing (CR-4)",
    description:
      '404 for an unknown operator, or an aircraft that is not this operator’s.',
  })
  @ApiOkResponse({ type: ShortNoticeViewDto })
  getAircraftShortNotice(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('aircraftId', ParseUUIDPipe) aircraftId: string,
  ): Promise<ShortNoticeViewDto> {
    return this.pricing.adminGetAircraftShortNotice(id, aircraftId);
  }

  @Put(':id/aircraft/:aircraftId/pricing/short-notice')
  @ApiOperation({
    summary:
      "Set or remove one aircraft's short-notice curve (new rule version, audited)",
    description:
      '`{ enabled, steps, reason }` sets the aircraft’s curve (`enabled: false` switches it off for this aircraft); `{ inherit: true, reason }` removes it, so the fleet curve, the category curve or the platform default applies. 400 for an air ambulance aircraft, which is never priced for short notice (rule 7). 404 for an unknown operator or an aircraft that is not its; 409 `OPERATOR_NOT_APPROVED` unless the operator is approved. The operator is not told.',
  })
  @ApiOkResponse({ type: ShortNoticeViewDto })
  setAircraftShortNotice(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('aircraftId', ParseUUIDPipe) aircraftId: string,
    @Body() dto: AdminSetShortNoticeDto,
  ): Promise<ShortNoticeViewDto> {
    return this.pricing.adminSetAircraftShortNotice(user, id, aircraftId, dto);
  }
}
