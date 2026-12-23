import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { queueName, QUEUES } from '../../config/queue.config';
import { OutreachComposerService } from './outreach-composer.service';
import { OutreachController } from './outreach.controller';
import { OutreachDiscoveryService } from './outreach-discovery.service';
import { OutreachProfilerService } from './outreach-profiler.service';
import { OutreachSyncScheduler } from './outreach-sync.scheduler';
import { OutreachSyncWorker } from './outreach-sync.worker';
import { OutreachVacancyBridgeService } from './outreach-vacancy-bridge.service';
import { OutreachService } from './outreach.service';

@Module({
  imports: [BullModule.registerQueue({ name: queueName(QUEUES.OUTREACH_SYNC) })],
  controllers: [OutreachController],
  providers: [
    OutreachDiscoveryService,
    OutreachProfilerService,
    OutreachComposerService,
    OutreachService,
    OutreachVacancyBridgeService,
    OutreachSyncWorker,
    OutreachSyncScheduler,
  ],
  exports: [
    OutreachDiscoveryService,
    OutreachProfilerService,
    OutreachComposerService,
    OutreachService,
    OutreachVacancyBridgeService,
  ],
})
export class OutreachModule {}
