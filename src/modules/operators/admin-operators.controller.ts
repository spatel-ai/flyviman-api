import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Paginated } from '../../common/dto/paginated.js';
import {
  Idempotent,
  IdempotencyClaimParam,
} from '../../common/idempotency/idempotency.interceptor.js';
import type { IdempotencyClaim } from '../../common/idempotency/idempotency.store.js';
import { Role } from '../../generated/prisma/enums.js';
import type { AuthUser } from '../auth/auth-user.js';
import { CurrentUser, Roles } from '../auth/auth.decorators.js';
import {
  AdminOperatorDetailDto,
  AdminOperatorSummaryDto,
  CreateOperatorDto,
  ListOperatorsDto,
  OperatorDocumentResponseDto,
  ReasonDto,
  VerifyDocumentDto,
} from './dto/operator.dto.js';
import {
  toDocumentDto,
  toProfileDto,
  toSummaryDto,
} from './operator.mappers.js';
import type { OperatorAction } from './operator-transitions.js';
import { OperatorRecord, OperatorsService } from './operators.service.js';

@ApiTags('admin: operators')
@ApiCookieAuth()
@Controller('admin')
export class AdminOperatorsController {
  constructor(private readonly operators: OperatorsService) {}

  @Get('operators')
  @Roles(Role.OPS, Role.FINANCE_ADMIN, Role.SUPER_ADMIN)
  @ApiOperation({
    summary: 'List operators',
    description: 'Longest-waiting applications first.',
  })
  @ApiOkResponse({ type: [AdminOperatorSummaryDto] })
  async list(
    @Query() query: ListOperatorsDto,
  ): Promise<Paginated<AdminOperatorSummaryDto>> {
    const result = await this.operators.list(query);
    return new Paginated(
      result.items.map(toSummaryDto),
      result.page,
      result.pageSize,
      result.total,
    );
  }

  @Post('operators')
  @Roles(Role.OPS, Role.SUPER_ADMIN)
  @Idempotent()
  @ApiOperation({
    summary: 'Add an operator and invite its administrator',
    description:
      'Creates the operator in `DRAFT`, its administrator (`OPERATOR_ADMIN`, `PENDING_VERIFICATION`, no password) and the membership in one transaction, audited as `operator.create_by_admin` with the caller as actor, then emails the administrator a single-use link valid 72 hours (`/reset-password?token=…&terms=1`). Accepting it sets the password and records the terms and privacy consents for the administrator (`POST /auth/password/reset` with `acceptTerms: true`). The administrator then completes the profile and documents, and the operator is reviewed as after a self-registration. 409 `USER_ALREADY_EXISTS` when the email has an account (with `details` `operatorId` when that account belongs to an operator); 409 `OPERATOR_ALREADY_EXISTS` when another operator has the GSTIN or registration number, compared ignoring case, spaces and punctuation (`details`: the field, and `operatorId`). A repeat with the same `Idempotency-Key` and body returns the first answer.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'A UUID, new for each operator added and reused on retry.',
    schema: { type: 'string', format: 'uuid' },
  })
  @ApiCreatedResponse({ type: AdminOperatorDetailDto })
  async create(
    @CurrentUser() actor: AuthUser,
    @Body() body: CreateOperatorDto,
    @IdempotencyClaimParam() claim: IdempotencyClaim,
  ): Promise<AdminOperatorDetailDto> {
    return this.detailDto(
      await this.operators.createByAdmin(actor, body, claim),
    );
  }

  @Post('operators/:id/resend-invite')
  @Roles(Role.OPS, Role.SUPER_ADMIN)
  @Idempotent()
  @HttpCode(200)
  @ApiOperation({
    summary: "Send the administrator's invitation again",
    description:
      'A new link, valid 72 hours; the one sent before stops working. Only while `invitePending` (409 `OPERATOR_INVITE_NOT_PENDING` once the administrator has accepted, or their account is suspended). At most 5 invitation emails per operator per hour, the first one included (429 `RATE_LIMITED`). Audited as `operator.reinvite`. A repeat with the same `Idempotency-Key` returns the first answer and sends nothing.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'A UUID, new for each resend and reused on retry.',
    schema: { type: 'string', format: 'uuid' },
  })
  @ApiOkResponse({ type: AdminOperatorDetailDto })
  async resendInvite(
    @CurrentUser() actor: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @IdempotencyClaimParam() claim: IdempotencyClaim,
  ): Promise<AdminOperatorDetailDto> {
    return this.detailDto(await this.operators.resendInvite(actor, id, claim));
  }

  @Get('operators/:id')
  @Roles(Role.OPS, Role.FINANCE_ADMIN, Role.SUPER_ADMIN)
  @ApiOperation({ summary: 'One operator with its compliance documents' })
  @ApiOkResponse({ type: AdminOperatorDetailDto })
  async detail(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<AdminOperatorDetailDto> {
    return this.detailDto(await this.operators.getById(id));
  }

  @Post('operators/:id/approve')
  @Roles(Role.OPS, Role.SUPER_ADMIN)
  @HttpCode(200)
  @ApiOperation({
    summary: 'Approve an operator',
    description: 'The required documents must be verified first. Audited.',
  })
  @ApiOkResponse({ type: AdminOperatorDetailDto })
  approve(
    @CurrentUser() actor: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<AdminOperatorDetailDto> {
    return this.act(actor, id, 'approve');
  }

  @Post('operators/:id/reject')
  @Roles(Role.OPS, Role.SUPER_ADMIN)
  @HttpCode(200)
  @ApiOperation({
    summary: 'Reject an application',
    description: 'Needs a reason, which the operator sees. Audited.',
  })
  @ApiOkResponse({ type: AdminOperatorDetailDto })
  reject(
    @CurrentUser() actor: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ReasonDto,
  ): Promise<AdminOperatorDetailDto> {
    return this.act(actor, id, 'reject', body.reason);
  }

  @Post('operators/:id/suspend')
  @Roles(Role.OPS, Role.SUPER_ADMIN)
  @HttpCode(200)
  @ApiOperation({
    summary: 'Suspend an approved operator',
    description: 'Needs a reason, which the operator sees. Audited.',
  })
  @ApiOkResponse({ type: AdminOperatorDetailDto })
  suspend(
    @CurrentUser() actor: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ReasonDto,
  ): Promise<AdminOperatorDetailDto> {
    return this.act(actor, id, 'suspend', body.reason);
  }

  @Post('operators/:id/reinstate')
  @Roles(Role.OPS, Role.SUPER_ADMIN)
  @HttpCode(200)
  @ApiOperation({ summary: 'Reinstate a suspended operator' })
  @ApiOkResponse({ type: AdminOperatorDetailDto })
  reinstate(
    @CurrentUser() actor: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<AdminOperatorDetailDto> {
    return this.act(actor, id, 'reinstate');
  }

  @Post('documents/:id/verify')
  @Roles(Role.OPS, Role.SUPER_ADMIN)
  @HttpCode(200)
  @ApiOperation({
    summary: 'Verify or reject a compliance document',
    description: 'A rejection needs a reason. Audited.',
  })
  @ApiOkResponse({ type: OperatorDocumentResponseDto })
  async verifyDocument(
    @CurrentUser() actor: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: VerifyDocumentDto,
  ): Promise<OperatorDocumentResponseDto> {
    return toDocumentDto(
      await this.operators.verifyDocument(
        id,
        actor,
        body.decision,
        body.reason,
      ),
    );
  }

  private async act(
    actor: AuthUser,
    id: string,
    action: OperatorAction,
    reason?: string,
  ): Promise<AdminOperatorDetailDto> {
    return this.detailDto(
      await this.operators.transition(actor, id, action, reason),
    );
  }

  private async detailDto(
    operator: OperatorRecord,
  ): Promise<AdminOperatorDetailDto> {
    const [missing, documents, invitePending] = await Promise.all([
      this.operators.missing(operator),
      this.operators.listDocuments(operator.id),
      this.operators.invitePending(operator.id),
    ]);
    return Object.assign(toProfileDto(operator, missing), {
      reviewedById: operator.reviewedById,
      createdAt: operator.createdAt.toISOString(),
      invitePending,
      documents: documents.map(toDocumentDto),
    });
  }
}
