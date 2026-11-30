import { HttpStatus } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { AppException } from '../../common/errors/app.exception.js';

/**
 * Counts one invitation email under `key` for the current clock hour, and
 * refuses (429 `RATE_LIMITED`) once more than `max` were sent in it.
 * Operator staff invitations (D-068) and the administrator invitations of
 * operators added by Flyviman (CR-3 F2) each keep their own count per
 * operator.
 */
export async function countInvitation(
  redis: Redis,
  key: string,
  max: number,
): Promise<void> {
  const hour = Math.floor(Date.now() / 3_600_000);
  const slot = `${key}:${hour}`;
  const count = await redis.incr(slot);
  if (count === 1) await redis.expire(slot, 3600);
  if (count > max) {
    throw new AppException(
      'RATE_LIMITED',
      'Too many invitations in the last hour. Try again later.',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
