import { Module } from '@nestjs/common';
import { KeepaliveController } from './keepalive.controller';
import { KeepaliveService } from './keepalive.service';
import { StorageModule } from '../storage/storage.module';

@Module({
  imports: [StorageModule],
  controllers: [KeepaliveController],
  providers: [KeepaliveService],
})
export class KeepaliveModule {}
