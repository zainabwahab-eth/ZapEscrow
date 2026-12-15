import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';

export type CheckResult = { ok: boolean; ms: number };

export type KeepaliveResult = {
  ok: boolean;
  checks: Record<'database' | 'redis' | 'storage', CheckResult>;
  checkedAt: string;
  cached: boolean;
};

const REDIS_KEEPALIVE_KEY = 'keepalive:last';
const REDIS_KEEPALIVE_TTL_SECONDS = 60 * 60 * 24 * 30;
const CHECK_TIMEOUT_MS = 10_000;
// The endpoint is public, so real checks run at most this often; other calls get the last result.
const SUCCESS_COOLDOWN_MS = 10 * 60 * 1000;
// Shorter after a failure so a retry a few minutes later actually re-checks.
const FAILURE_COOLDOWN_MS = 60 * 1000;

/**
 * Touches each free-tier resource (Supabase Postgres, Supabase Storage, Upstash Redis)
 * with a cheap real operation, so providers that pause or archive idle resources
 * see activity. Errors are logged server-side only; callers just get ok/false.
 *
 * The cooldown is per instance (in memory); with Cloud Run's small instance count that
 * still bounds abuse to a handful of real checks per window.
 */
@Injectable()
export class KeepaliveService {
  private readonly logger = new Logger(KeepaliveService.name);
  private last: { result: KeepaliveResult; at: number } | null = null;
  private inFlight: Promise<KeepaliveResult> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
  ) {}

  async run(): Promise<KeepaliveResult> {
    if (this.last) {
      const cooldown = this.last.result.ok ? SUCCESS_COOLDOWN_MS : FAILURE_COOLDOWN_MS;
      if (Date.now() - this.last.at < cooldown) {
        return { ...this.last.result, cached: true };
      }
    }

    // Concurrent callers share one run instead of each hitting the resources.
    if (!this.inFlight) {
      this.inFlight = this.runChecks().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  private async runChecks(): Promise<KeepaliveResult> {
    const [database, redis, storage] = await Promise.all([
      this.check('database', () => this.pingDatabase()),
      this.check('redis', () => this.pingRedis()),
      this.check('storage', () => this.storage.ping()),
    ]);
    const checks = { database, redis, storage };
    const result: KeepaliveResult = {
      ok: Object.values(checks).every((c) => c.ok),
      checks,
      checkedAt: new Date().toISOString(),
      cached: false,
    };
    this.last = { result, at: Date.now() };
    return result;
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
