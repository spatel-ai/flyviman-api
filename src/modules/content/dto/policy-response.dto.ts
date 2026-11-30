import { ApiProperty } from '@nestjs/swagger';

export class PolicyResponseDto {
  @ApiProperty({ example: 'terms' })
  slug: string;

  @ApiProperty()
  title: string;

  @ApiProperty({
    description: 'Plain text with blank lines between paragraphs.',
  })
  body: string;

  @ApiProperty({ example: '2026-11-01' })
  version: string;

  @ApiProperty({ format: 'date-time' })
  publishedAt: string;
}

export class PublicContentItemResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ description: 'A banner headline, or the question of a FAQ.' })
  title: string;

  @ApiProperty({
    description: 'Plain text, never HTML. A banner message, or the answer.',
  })
  body: string;
}

export class PublicOfferResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  title: string;

  @ApiProperty({ description: 'One line of plain text.' })
  body: string;

  @ApiProperty({ example: 'Search charters' })
  ctaLabel: string;

  @ApiProperty({
    example: '/search?category=CHARTER',
    description: 'A path on this site, never an external link.',
  })
  ctaPath: string;

  @ApiProperty({
    example: '/api/v1/content/offer-images/6f0c...',
    description: 'Path of the offer picture (public, cacheable).',
  })
  imageUrl: string;

  @ApiProperty({ nullable: true, type: String, example: 'WINTER10' })
  promoCode: string | null;

  @ApiProperty({
    format: 'date-time',
    nullable: true,
    type: String,
    description: 'When the promotion ends, if the offer shows a code.',
  })
  promoEndsAt: string | null;

  @ApiProperty({
    format: 'date-time',
    nullable: true,
    type: String,
    description: 'When the offer itself ends, if it has an end date.',
  })
  endsAt: string | null;

  @ApiProperty()
  order: number;
}
