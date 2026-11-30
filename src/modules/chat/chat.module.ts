import { Module } from '@nestjs/common';
import { AssistantModule } from '../../integrations/assistant/assistant.module.js';
import { ChatController } from './chat.controller.js';
import { ChatService } from './chat.service.js';

@Module({
  imports: [AssistantModule],
  controllers: [ChatController],
  providers: [ChatService],
})
export class ChatModule {}
