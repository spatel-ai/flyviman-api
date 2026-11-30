import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter.js';
import { DevIdempotencyController } from './common/idempotency/dev-idempotency.controller.js';
import { IdempotencyPurge } from './common/idempotency/idempotency-purge.js';
import { IdempotencyInterceptor } from './common/idempotency/idempotency.interceptor.js';
import {
  IdempotencyStore,
  PrismaIdempotencyStore,
} from './common/idempotency/idempotency.store.js';
import { NoStoreInterceptor } from './common/interceptors/no-store.interceptor.js';
import { ResponseEnvelopeInterceptor } from './common/interceptors/response-envelope.interceptor.js';
import { loggerOptions } from './common/logging/logger.options.js';
import { RateLimitConfig } from './common/rate-limit/rate-limit.js';
import { RedisModule } from './redis/redis.module.js';
import { validateEnv } from './config/env.validation.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { UsersModule } from './modules/users/users.module.js';
import { CustomersModule } from './modules/customers/customers.module.js';
import { OperatorsModule } from './modules/operators/operators.module.js';
import { AircraftModule } from './modules/aircraft/aircraft.module.js';
import { AvailabilityModule } from './modules/availability/availability.module.js';
import { LocationsModule } from './modules/locations/locations.module.js';
import { EmptyLegsModule } from './modules/empty-legs/empty-legs.module.js';
import { SearchModule } from './modules/search/search.module.js';
import { MatchingModule } from './modules/matching/matching.module.js';
import { PricingModule } from './modules/pricing/pricing.module.js';
import { QuotesModule } from './modules/quotes/quotes.module.js';
import { BookingsModule } from './modules/bookings/bookings.module.js';
import { PaymentsModule } from './modules/payments/payments.module.js';
import { AirAmbulanceModule } from './modules/air-ambulance/air-ambulance.module.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { DocumentsModule } from './modules/documents/documents.module.js';
import { ContentModule } from './modules/content/content.module.js';
import { ConfigurationModule } from './modules/configuration/configuration.module.js';
import { ChatModule } from './modules/chat/chat.module.js';
import { EnquiriesModule } from './modules/enquiries/enquiries.module.js';
import { ReportsModule } from './modules/reports/reports.module.js';
import { AuditModule } from './modules/audit/audit.module.js';
import { ComplianceModule } from './modules/compliance/compliance.module.js';
import { PrivacyModule } from './modules/privacy/privacy.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: loggerOptions,
    }),
    ThrottlerModule.forRootAsync({ useClass: RateLimitConfig }),
    // Background work: the notification outbox, daily compliance jobs and
    // the idempotency key purge.
    ScheduleModule.forRoot(),
    PrismaModule,
    RedisModule,
    HealthModule,
    AuthModule,
    UsersModule,
    CustomersModule,
    OperatorsModule,
    AircraftModule,
    AvailabilityModule,
    ComplianceModule,
    LocationsModule,
    EmptyLegsModule,
    SearchModule,
    MatchingModule,
    PricingModule,
    QuotesModule,
    BookingsModule,
    PaymentsModule,
    AirAmbulanceModule,
    NotificationsModule,
    DocumentsModule,
    ContentModule,
    ConfigurationModule,
    ChatModule,
    EnquiriesModule,
    ReportsModule,
    AuditModule,
    PrivacyModule,
  ],
  controllers: [DevIdempotencyController],
  providers: [
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    // Interceptors wrap in this order: the envelope is outermost.
    { provide: APP_INTERCEPTOR, useClass: ResponseEnvelopeInterceptor },
    { provide: APP_INTERCEPTOR, useClass: NoStoreInterceptor },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
    { provide: IdempotencyStore, useClass: PrismaIdempotencyStore },
    IdempotencyPurge,
  ],
})
export class AppModule {}
