import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { PaymentsService } from './payments.service';

const INTERVAL_MS = 60_000;

/**
 * Runs PaymentsService.expireStaleOrders every minute so abandoned checkouts
 * stop holding stock. The app runs as a single PM2 instance; if that changes,
 * move this to a single worker or guard it with a DB lock.
 */
@Injectable()
export class OrderExpiryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrderExpiryService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly payments: PaymentsService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    if (this.config.isTest) return;
    this.timer = setInterval(() => void this.run(), INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const { confirmed, cancelled } = await this.payments.expireStaleOrders();
      if (confirmed || cancelled) {
        this.logger.log(`Pending-order sweep: ${confirmed} confirmed, ${cancelled} expired`);
      }
    } catch (err) {
      this.logger.error('Pending-order sweep failed', err instanceof Error ? err.stack : String(err));
    } finally {
      this.running = false;
    }
  }
}
