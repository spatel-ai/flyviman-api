import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AssistantProvider } from './assistant.provider.js';
import { HttpAssistantProvider } from './http-assistant.provider.js';
import { MockAssistantProvider } from './mock-assistant.provider.js';
import { OffAssistantProvider } from './off-assistant.provider.js';

/**
 * Binds AssistantProvider by ASSISTANT_PROVIDER: `mock`, `http` or `off`.
 * Configuration is checked at start-up (`env.validation.ts`); the mock is
 * refused in production here, as the messaging mock is.
 */
@Module({
  providers: [
    {
      provide: AssistantProvider,
      inject: [ConfigService],
      useFactory: (config: ConfigService): AssistantProvider => {
        const provider = config.get<string>('ASSISTANT_PROVIDER') ?? 'off';
        if (provider === 'http') {
          return new HttpAssistantProvider(
            config.getOrThrow<string>('ASSISTANT_URL'),
            config.getOrThrow<string>('ASSISTANT_TOKEN'),
          );
        }
        if (provider === 'mock') {
          if (config.get<string>('NODE_ENV') === 'production') {
            throw new Error(
              'ASSISTANT_PROVIDER=mock must not be used in production. Use http, or off for a fixed fallback reply. See src/integrations/README.md.',
            );
          }
          return new MockAssistantProvider(
            config.get<boolean>('ENABLE_DEV_TOOLS') === true,
          );
        }
        return new OffAssistantProvider();
      },
    },
  ],
  exports: [AssistantProvider],
})
export class AssistantModule {}
