import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AssistantProvider,
  AssistantUnavailableError,
} from '../../integrations/assistant/assistant.provider.js';
import { FALLBACK_ACTIONS, FALLBACK_TEXT, gate, mask } from './chat-gate.js';
import type { ChatMessageDto, ChatReplyDto } from './dto/chat.dto.js';

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  private readonly provider: string;

  constructor(
    private readonly assistant: AssistantProvider,
    config: ConfigService,
  ) {
    this.provider = config.get<string>('ASSISTANT_PROVIDER') ?? 'off';
  }

  /**
   * Answers one message. Never fails because the assistant did: the visitor
   * gets the fixed fallback. Logs the request ID, provider, latency and
   * outcome only; never what was asked or answered.
   */
  async reply(body: ChatMessageDto, requestId: string): Promise<ChatReplyDto> {
    const started = Date.now();
    const messages = [
      ...body.history.map((turn) => ({
        role: turn.role,
        text: mask(turn.text),
      })),
      { role: 'user' as const, text: mask(body.message) },
    ];
    let outcome = 'OK';
    let result: ChatReplyDto = {
      text: FALLBACK_TEXT,
      actions: FALLBACK_ACTIONS,
    };
    try {
      const reply = await this.assistant.reply(messages);
      const gated = gate(reply);
      if (gated.replaced) outcome = 'REPLACED';
      result = { text: gated.text, actions: gated.actions };
    } catch (error) {
      outcome =
        error instanceof AssistantUnavailableError ? error.reason : 'FAILED';
    }
    this.logger.log(
      JSON.stringify({
        event: 'chat.reply',
        requestId,
        provider: this.provider,
        latencyMs: Date.now() - started,
        outcome,
      }),
    );
    return result;
  }
}
