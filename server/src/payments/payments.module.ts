import { Module } from '@nestjs/common';
import { PaymentsController } from './payments.controller';
import { WebhooksController } from './webhooks.controller';
import { PaymentsService } from './payments.service';
import { OrderExpiryService } from './order-expiry.service';
import { FlutterwaveModule } from './flutterwave.module';
import { OrdersModule } from '../orders/orders.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [OrdersModule, NotificationsModule, FlutterwaveModule],
  controllers: [PaymentsController, WebhooksController],
  providers: [PaymentsService, OrderExpiryService],
})
export class PaymentsModule {}
