import {
  AssistantProvider,
  AssistantUnavailableError,
  type AssistantReply,
} from './assistant.provider.js';

/** ASSISTANT_PROVIDER=off: every message gets the chat's fixed fallback. */
export class OffAssistantProvider extends AssistantProvider {
  reply(): Promise<AssistantReply> {
    return Promise.reject(new AssistantUnavailableError('OFF'));
  }
}
