import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';

export type CheckResult = { ok: boolean; ms: number };

const REDIS_KEEPALIVE_KEY = 'keepalive:last';
const REDIS_KEEPALIVE_TTL_SECONDS = 60 * 60 * 24 * 30;
const CHECK_TIMEOUT_MS = 10_000;

/**
 * Touches each free-tier resource (Supabase Postgres, Supabase Storage, Upstash Redis)
 * with a cheap real operation, so providers that pause or archive idle resources
 * see activity. Errors are logged server-side only; callers just get ok/false.
 */
@Injectable()
export class KeepaliveService {
  private readonly logger = new Logger(KeepaliveService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
  ) {}

  async run(): Promise<Record<'database' | 'redis' | 'storage', CheckResult>> {
    const [database, redis, storage] = await Promise.all([
      this.check('database', () => this.pingDatabase()),
      this.check('redis', () => this.pingRedis()),
      this.check('storage', () => this.storage.ping()),
    ]);
    return { database, redis, storage };
  }

  private async pingDatabase() {
    // A real table read rather than SELECT 1, so it registers as genuine usage.
    await this.prisma.seller.count();
  }

  private async pingRedis() {
    // Short-lived connection: no reason to hold an idle socket open between twice-weekly calls.
    const client = new Redis(this.config.get<string>('REDIS_URL', 'redis://localhost:6379'), {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: CHECK_TIMEOUT_MS,
    });
    try {
      await client.connect();
      await client.set(REDIS_KEEPALIVE_KEY, new Date().toISOString(), 'EX', REDIS_KEEPALIVE_TTL_SECONDS);
      await client.get(REDIS_KEEPALIVE_KEY);
    } finally {
      client.disconnect();
    }
  }

  private async check(name: string, fn: () => Promise<void>): Promise<CheckResult> {
    const start = Date.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        fn(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timed out')), CHECK_TIMEOUT_MS);
        }),
      ]);
      return { ok: true, ms: Date.now() - start };
    } catch (err) {
      this.logger.error(`Keepalive ${name} check failed: ${(err as Error).message}`);
      return { ok: false, ms: Date.now() - start };
    } finally {
      clearTimeout(timer);
    }
  }
}
