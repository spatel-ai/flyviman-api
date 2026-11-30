import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { OptionalNotNull } from '../../../common/dto/optional.js';
import { IsPlainText } from '../../../common/validation/text.js';
import { OFFER_ARTWORKS } from '../offer-artwork.js';
import { NotificationChannel } from '../../../generated/prisma/enums.js';

export class ContentItemResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'summer-sale-1a2b3c' })
  slug: string;

  @ApiProperty()
  title: string;

  @ApiProperty()
  body: string;

  @ApiProperty({ nullable: true, type: String, example: 'IN' })
  region: string | null;

  @ApiProperty()
  sortOrder: number;

  @ApiProperty({
    format: 'date-time',
    nullable: true,
    type: String,
    description: 'Null while unpublished (a draft).',
  })
  publishedAt: string | null;

  @ApiProperty({ format: 'date-time' })
  updatedAt: string;

  @ApiProperty({
    format: 'uuid',
    nullable: true,
    type: String,
    description: 'Offers only: the uploaded picture.',
  })
  imageFileId: string | null;

  @ApiProperty({
    nullable: true,
    type: String,
    enum: OFFER_ARTWORKS,
    description:
      'Offers only: a built-in illustration, shown when there is no picture.',
  })
  artwork: string | null;

  @ApiProperty({ nullable: true, type: String, description: 'Offers only.' })
  ctaLabel: string | null;

  @ApiProperty({ nullable: true, type: String, description: 'Offers only.' })
  ctaPath: string | null;

  @ApiProperty({
    nullable: true,
    type: String,
    description: 'Offers only: the code of the promotion advertised.',
  })
  promoCode: string | null;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  startsAt: string | null;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  endsAt: string | null;
}

export class CreateContentItemDto {
  @ApiProperty({ maxLength: 200 })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  @IsPlainText()
  title: string;

  @ApiProperty({ maxLength: 5000 })
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  @IsPlainText()
  body: string;

  @ApiPropertyOptional({ maxLength: 8, example: 'IN' })
  @IsOptional()
  @IsString()
  @MaxLength(8)
  region?: string;

  @ApiPropertyOptional({ minimum: 0, maximum: 10000 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  sortOrder?: number;

  @ApiPropertyOptional({
    description: 'Publish now. Default false: saved as a draft.',
  })
  @IsOptional()
  @IsBoolean()
  published?: boolean;
}

export class UpdateContentItemDto {
  @ApiPropertyOptional({ maxLength: 200 })
  @OptionalNotNull()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  @IsPlainText()
  title?: string;

  @ApiPropertyOptional({ maxLength: 5000 })
  @OptionalNotNull()
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  @IsPlainText()
  body?: string;

  @ApiPropertyOptional({ nullable: true, type: String, maxLength: 8 })
  @IsOptional()
  @IsString()
  @MaxLength(8)
  region?: string | null;

  @ApiPropertyOptional({ minimum: 0, maximum: 10000 })
  @OptionalNotNull()
  @IsInt()
  @Min(0)
  @Max(10000)
  sortOrder?: number;

  @ApiPropertyOptional({
    description: 'true publishes (or keeps it published); false unpublishes.',
  })
  @OptionalNotNull()
  @IsBoolean()
  published?: boolean;
}

export class AdminPolicyResponseDto {
  @ApiProperty({ example: 'terms' })
  slug: string;

  @ApiProperty()
  title: string;

  @ApiProperty()
  body: string;

  @ApiProperty({ example: '2026-11-19', nullable: true, type: String })
  version: string | null;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  publishedAt: string | null;

  @ApiProperty({
    description: 'Versions published so far, the current one included.',
  })
  versionCount: number;
}

export class PublishPolicyDto {
  @ApiProperty({ maxLength: 200 })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  @IsPlainText()
  title: string;

  @ApiProperty({
    maxLength: 50000,
    description: 'Plain text with blank lines between paragraphs.',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(50000)
  @IsPlainText()
  body: string;

  @ApiProperty({
    minimum: 0,
    maximum: 1000000,
    description:
      'The `versionCount` the editor loaded (0 for a policy with no version). Required. When another version has been published since, 409 `CONTENT_VERSION_CONFLICT` and nothing is written.',
  })
  @IsInt()
  @Min(0)
  @Max(1000000)
  baseVersion: number;
}

export class NotificationTemplateResponseDto {
  @ApiProperty({ example: 'customer.welcome' })
  key: string;

  @ApiProperty({ enum: NotificationChannel, enumName: 'NotificationChannel' })
  channel: NotificationChannel;

  @ApiProperty({ nullable: true, type: String })
  subject: string | null;

  @ApiProperty()
  body: string;

  @ApiProperty()
  isActive: boolean;

  @ApiProperty({
    type: [String],
    description:
      'Placeholders the built-in wording uses. A change must keep every one and may add none.',
  })
  placeholders: string[];

  @ApiProperty({
    description: 'False while no row is stored and the built-in text applies.',
  })
  stored: boolean;

  @ApiProperty({
    minimum: 0,
    description:
      'Raised by each change; 0 while the built-in text applies. Send it back as `baseVersion`.',
  })
  version: number;
}

export class UpdateNotificationTemplateDto {
  @ApiProperty({ enum: NotificationChannel, enumName: 'NotificationChannel' })
  @IsEnum(NotificationChannel)
  channel: NotificationChannel;

  @ApiPropertyOptional({ nullable: true, type: String, maxLength: 200 })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  subject?: string | null;

  @ApiProperty({ maxLength: 5000 })
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  body: string;

  @ApiProperty()
  @IsBoolean()
  isActive: boolean;

  @ApiProperty({
    minimum: 0,
    maximum: 1000000,
    description:
      'The `version` the editor loaded (0 while the built-in text applies). Required. When the template has been changed since, 409 `CONTENT_VERSION_CONFLICT` and nothing is written.',
  })
  @IsInt()
  @Min(0)
  @Max(1000000)
  baseVersion: number;
}

const OFFER_FIELDS =
  'A published offer needs a picture or an artwork, a button label and a button path; `body` is one line, up to 200 characters.';

export class CreateOfferDto extends CreateContentItemDto {
  @ApiPropertyOptional({ format: 'uuid', description: OFFER_FIELDS })
  @IsOptional()
  @IsUUID()
  imageFileId?: string;

  @ApiPropertyOptional({ enum: OFFER_ARTWORKS })
  @IsOptional()
  @IsIn(OFFER_ARTWORKS)
  artwork?: string;

  @ApiPropertyOptional({ maxLength: 40, example: 'Search charters' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  @IsPlainText()
  ctaLabel?: string;

  @ApiPropertyOptional({
    maxLength: 200,
    example: '/search?category=CHARTER',
    description: 'A path on this site: starts with `/`, known section.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  ctaPath?: string;

  @ApiPropertyOptional({
    maxLength: 40,
    example: 'WINTER10',
    description:
      'Super administrator only (403 otherwise): the code of a promotion running now, shown on the offer; 400 if unknown or not running.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,40}$/)
  promoCode?: string;

  @ApiPropertyOptional({ format: 'date-time' })
  @IsOptional()
  @IsDateString()
  startsAt?: string;

  @ApiPropertyOptional({ format: 'date-time' })
  @IsOptional()
  @IsDateString()
  endsAt?: string;
}

export class UpdateOfferDto extends UpdateContentItemDto {
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid' })
  @IsOptional()
  @IsUUID()
  imageFileId?: string | null;

  @ApiPropertyOptional({ nullable: true, type: String, enum: OFFER_ARTWORKS })
  @IsOptional()
  @IsIn(OFFER_ARTWORKS)
  artwork?: string | null;

  @ApiPropertyOptional({ nullable: true, type: String, maxLength: 40 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  @IsPlainText()
  ctaLabel?: string | null;

  @ApiPropertyOptional({ nullable: true, type: String, maxLength: 200 })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  ctaPath?: string | null;

  @ApiPropertyOptional({ nullable: true, type: String, maxLength: 40 })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,40}$/)
  promoCode?: string | null;

  @ApiPropertyOptional({ nullable: true, type: String, format: 'date-time' })
  @IsOptional()
  @IsDateString()
  startsAt?: string | null;

  @ApiPropertyOptional({ nullable: true, type: String, format: 'date-time' })
  @IsOptional()
  @IsDateString()
  endsAt?: string | null;
}
