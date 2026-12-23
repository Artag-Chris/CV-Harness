import { Module } from '@nestjs/common';
import { OutreachComposerService } from './outreach-composer.service';
import { OutreachController } from './outreach.controller';
import { OutreachDiscoveryService } from './outreach-discovery.service';
import { OutreachProfilerService } from './outreach-profiler.service';
import { OutreachService } from './outreach.service';

@Module({
  controllers: [OutreachController],
  providers: [
    OutreachDiscoveryService,
    OutreachProfilerService,
    OutreachComposerService,
    OutreachService,
  ],
  exports: [
    OutreachDiscoveryService,
    OutreachProfilerService,
    OutreachComposerService,
    OutreachService,
  ],
})
export class OutreachModule {}
