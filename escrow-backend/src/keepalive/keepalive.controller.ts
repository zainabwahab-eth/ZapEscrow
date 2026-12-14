import {
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';
import { KeepaliveService } from './keepalive.service';

/**
 * GET /internal/keepalive — called by an external agent a couple of times a week to keep
 * free-tier resources from being paused. Publicly reachable but requires the
 * x-keepalive-secret header, and returns only per-resource ok flags (no data, no error text).
 */
@Controller('internal/keepalive')
export class KeepaliveController {
  constructor(
    private readonly keepaliveService: KeepaliveService,
    private readonly config: ConfigService,
  ) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  async keepalive(@Headers('x-keepalive-secret') secret: string | undefined) {
    this.verifySecret(secret);

    const checks = await this.keepaliveService.run();
    const ok = Object.values(checks).every((c) => c.ok);
    const body = { ok, checks, timestamp: new Date().toISOString() };

    // 503 lets the calling agent detect and alert on a failed resource.
    if (!ok) throw new ServiceUnavailableException(body);
    return body;
  }

  private verifySecret(provided: string | undefined) {
    const expected = this.config.get<string>('KEEPALIVE_SECRET');
    // Fail closed: if the secret isn't configured, the endpoint is disabled.
    if (!expected || !provided) throw new UnauthorizedException();

    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new UnauthorizedException();
  }
}
