import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { JsonLogger } from '../../common/json-logger.service';
import { queueName, QUEUES } from '../../config/queue.config';
import { OutreachVacancyBridgeService } from './outreach-vacancy-bridge.service';

@Processor(queueName(QUEUES.OUTREACH_SYNC))
export class OutreachSyncWorker extends WorkerHost {
  constructor(
    private readonly bridge: OutreachVacancyBridgeService,
    private readonly logger: JsonLogger,
  ) {
    super();
  }

  async process(job: Job<{ type?: string; limit?: number }>): Promise<void> {
    try {
      await this.bridge.syncBatch({ limit: job.data?.limit });
    } catch (err) {
      this.logger.error(
        {
          msg: 'error en outreach-sync worker',
          jobId: job.id,
          err: err instanceof Error ? err.message : String(err),
        },
        OutreachSyncWorker.name,
      );
      throw err;
    }
  }
}
