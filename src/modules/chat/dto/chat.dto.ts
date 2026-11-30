import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class ChatTurnDto {
  @ApiProperty({ enum: ['user', 'assistant'] })
  @IsIn(['user', 'assistant'])
  role: 'user' | 'assistant';

  @ApiProperty({ minLength: 1, maxLength: 500 })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  text: string;
}

export class ChatMessageDto {
  @ApiProperty({
    minLength: 1,
    maxLength: 500,
    example: 'How do empty legs work?',
  })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  message: string;

  @ApiProperty({
    type: [ChatTurnDto],
    maxItems: 6,
    description: 'The earlier turns of this conversation, oldest first.',
  })
  @IsArray()
  @ArrayMaxSize(6)
  @ValidateNested({ each: true })
  @Type(() => ChatTurnDto)
  history: ChatTurnDto[];
}

export class ChatActionDto {
  @ApiProperty({
    enum: ['SEARCH', 'ENQUIRY', 'WHATSAPP', 'CANCELLATION_TERMS'],
  })
  kind: 'SEARCH' | 'ENQUIRY' | 'WHATSAPP' | 'CANCELLATION_TERMS';

  @ApiProperty({ example: 'Search flights' })
  label: string;

  @ApiProperty({ example: '/search', description: 'A path on this site.' })
  path: string;
}

export class ChatReplyDto {
  @ApiProperty({
    description:
      'Plain text. Never an amount or a link; a reply that had one is replaced by a fixed answer.',
  })
  text: string;

  @ApiProperty({ type: [ChatActionDto] })
  actions: ChatActionDto[];
}
