import { Controller, Get, HttpCode, HttpStatus, ServiceUnavailableException } from '@nestjs/common';
import { KeepaliveService } from './keepalive.service';

/**
 * GET /internal/keepalive — called by an external agent a couple of times a week to keep
 * free-tier resources from being paused. Intentionally public (no secret): it returns only
 * per-resource ok flags, and KeepaliveService's cooldown caps how often it touches the
 * resources, so repeated calls can't be used to burn quota or load the database.
 */
@Controller('internal/keepalive')
export class KeepaliveController {
  constructor(private readonly keepaliveService: KeepaliveService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  async keepalive() {
    const result = await this.keepaliveService.run();
    // 503 lets the calling agent detect and alert on a failed resource.
    if (!result.ok) throw new ServiceUnavailableException(result);
    return result;
  }
}
