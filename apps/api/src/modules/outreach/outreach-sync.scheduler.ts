import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { Queue } from 'bullmq';
import { JsonLogger } from '../../common/json-logger.service';
import { env } from '../../config/env';
import { queueName, QUEUES } from '../../config/queue.config';

/**
 * Registra el ciclo automático Vacancy → Outreach cada
 * OUTREACH_VACANCY_SYNC_INTERVAL_MINUTES minutos para mantener el motor
 * alimentado en lotes pequeños sin intervención manual diaria.
 */
@Injectable()
export class OutreachSyncScheduler implements OnModuleInit {
  constructor(
    @InjectQueue(queueName(QUEUES.OUTREACH_SYNC))
    private readonly queue: Queue,
    private readonly logger: JsonLogger,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!env.OUTREACH_VACANCY_SYNC_ENABLED) {
      this.logger.log(
        { msg: 'outreach vacancy sync deshabilitado (OUTREACH_VACANCY_SYNC_ENABLED=false)' },
        OutreachSyncScheduler.name,
      );
      return;
    }

    const everyMs = env.OUTREACH_VACANCY_SYNC_INTERVAL_MINUTES * 60_000;
    await this.queue.upsertJobScheduler(
      'outreach-vacancy-sync',
      { every: everyMs },
      { data: { type: 'cycle' } },
    );
    this.logger.log(
      {
        msg: 'outreach-vacancy-sync registrado',
        everyMs,
        batchSize: env.OUTREACH_VACANCY_SYNC_BATCH,
        minMatchScore: env.OUTREACH_VACANCY_SYNC_MIN_SCORE,
      },
      OutreachSyncScheduler.name,
    );
  }
}
