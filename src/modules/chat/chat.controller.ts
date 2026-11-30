import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { ChatRateLimit } from '../../common/rate-limit/rate-limit.js';
import { Public } from '../auth/auth.decorators.js';
import { ChatService } from './chat.service.js';
import { ChatMessageDto, ChatReplyDto } from './dto/chat.dto.js';

@ApiTags('chat')
@Controller('chat')
export class ChatController {
  constructor(private readonly chat: ChatService) {}

  @Post('messages')
  @Public()
  @HttpCode(200)
  @ChatRateLimit()
  @ApiOperation({
    summary: 'Ask the homepage assistant a question',
    description:
      'A message of at most 500 characters and at most 6 earlier turns. Emails and long numbers are masked before the assistant sees them. The answer is plain text and up to four of our own links; it never states an amount or an outside address, and when the assistant is off, slow or answers badly, a fixed fallback is returned (still 200). Limited per caller (10 a minute by default; 429 `RATE_LIMITED`). Nothing is stored.',
  })
  @ApiOkResponse({ type: ChatReplyDto })
  messages(
    @Body() body: ChatMessageDto,
    @Req() request: Request & { id?: string },
  ): Promise<ChatReplyDto> {
    return this.chat.reply(body, request.id ?? 'unknown');
  }
}
