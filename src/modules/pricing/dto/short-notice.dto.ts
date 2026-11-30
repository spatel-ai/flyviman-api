import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import {
  SHORT_NOTICE_MAX_DAYS,
  SHORT_NOTICE_MAX_FACTOR,
  SHORT_NOTICE_MAX_STEPS,
  SHORT_NOTICE_MIN_FACTOR,
} from '../short-notice.js';
import { Reason } from './operator-pricing.dto.js';

/** One step of a short-notice curve (CR-4). */
export class ShortNoticeStepDto {
  @ApiProperty({
    minimum: 0,
    maximum: SHORT_NOTICE_MAX_DAYS,
    description:
      'From this many days before departure, inclusive: calendar days from today in India to the India date of the departure instant; 0 is the day itself. Distinct within a curve.',
    example: 4,
  })
  @IsInt()
  @Min(0)
  @Max(SHORT_NOTICE_MAX_DAYS)
  minDays: number;

  @ApiProperty({
    minimum: SHORT_NOTICE_MIN_FACTOR,
    maximum: SHORT_NOTICE_MAX_FACTOR,
    description:
      'The multiplier on the operator subtotal, two decimals at most.',
    example: 1.4,
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(SHORT_NOTICE_MIN_FACTOR)
  @Max(SHORT_NOTICE_MAX_FACTOR)
  factor: number;
}

const STEPS_DESCRIPTION =
  'At most 12 steps, at least one when on; when off, the steps are kept (any number up to 12, or none) so switching back on restores the curve. The factor is the one of the step with the highest `minDays` at most the days left; a departure further out than every step pays 1.0. Returned from the furthest out.';

const STEPS_DOC = {
  type: [ShortNoticeStepDto] as [typeof ShortNoticeStepDto],
  maxItems: SHORT_NOTICE_MAX_STEPS,
  description: STEPS_DESCRIPTION,
};

/** A short-notice curve: on or off, and its steps. */
export class ShortNoticeCurveDto {
  @ApiProperty({
    description: 'Off: no short-notice adjustment where this curve applies.',
  })
  @IsBoolean()
  enabled: boolean;

  @ApiProperty(STEPS_DOC)
  @IsArray()
  @ArrayMaxSize(SHORT_NOTICE_MAX_STEPS)
  @ValidateNested({ each: true })
  @Type(() => ShortNoticeStepDto)
  steps: ShortNoticeStepDto[];
}

const SOURCES = ['AIRCRAFT', 'OPERATOR', 'CATEGORY', 'PLATFORM'] as const;
export type ShortNoticeSource = (typeof SOURCES)[number];

/** The curve the engine applies, and whose it is. */
export class ShortNoticeEffectiveDto extends ShortNoticeCurveDto {
  @ApiProperty({
    enum: SOURCES,
    enumName: 'ShortNoticeSource',
    description:
      'Whose curve applies: the most specific set, unless a Flyviman master switch (platform or category) is off, which then applies.',
  })
  source: ShortNoticeSource;
}

/**
 * A fleet's or an aircraft's short-notice pricing (CR-4): its own curve,
 * the one in force, Flyviman's master switch and the platform default.
 */
export class ShortNoticeViewDto {
  @ApiProperty({
    type: ShortNoticeCurveDto,
    nullable: true,
    description:
      'The curve set at this level (the fleet, or this aircraft); null when it inherits.',
  })
  own: ShortNoticeCurveDto | null;

  @ApiProperty({
    type: ShortNoticeEffectiveDto,
    description:
      'The curve the engine applies. For the fleet view, without an aircraft or category: the fleet curve or the platform default. For an aircraft: aircraft, fleet, category, then platform. An air ambulance aircraft never pays a short-notice adjustment: off.',
  })
  effective: ShortNoticeEffectiveDto;

  @ApiProperty({
    description:
      'False when Flyviman has switched short-notice pricing off (platform, or this aircraft’s category); no curve below applies then. The fleet view reflects the platform switch only.',
  })
  masterEnabled: boolean;

  @ApiProperty({
    type: ShortNoticeCurveDto,
    description:
      'Flyviman’s platform curve, the starting point for a new curve.',
  })
  platformDefault: ShortNoticeCurveDto;
}

/**
 * A finance or super administrator's change to an operator's or an
 * aircraft's curve (Flyviman's only, owner 2026-11-30): sets it (`enabled`
 * and `steps`), or removes it to inherit the next level (`inherit: true`
 * without `enabled` or `steps`), always with a reason.
 */
export class AdminSetShortNoticeDto {
  @ApiPropertyOptional({
    enum: [true],
    description:
      'True removes this level’s curve, so the next level’s applies. Not combined with `enabled` or `steps`.',
  })
  @IsOptional()
  @IsIn([true])
  inherit?: true;

  @ApiPropertyOptional({
    description: 'Required unless `inherit`. Off: no adjustment here.',
  })
  @ValidateIf((dto: AdminSetShortNoticeDto) => dto.inherit !== true)
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({
    ...STEPS_DOC,
    description: `Required unless \`inherit\`. ${STEPS_DESCRIPTION}`,
  })
  @ValidateIf((dto: AdminSetShortNoticeDto) => dto.inherit !== true)
  @IsArray()
  @ArrayMaxSize(SHORT_NOTICE_MAX_STEPS)
  @ValidateNested({ each: true })
  @Type(() => ShortNoticeStepDto)
  steps?: ShortNoticeStepDto[];

  @Reason()
  reason!: string;
}
