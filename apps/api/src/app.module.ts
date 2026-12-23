import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { bullConnection } from './config/queue.config';
import { InfraModule } from './common/infra.module';
import { LlmModule } from './modules/llm/llm.module';
import { EmbeddingsModule } from './modules/embeddings/embeddings.module';
import { ResumesModule } from './modules/resumes/resumes.module';
import { AuthModule } from './modules/auth/auth.module';
import { HealthModule } from './modules/health/health.module';
import { SchedulerModule } from './modules/scheduler/scheduler.module';
import { IngestionModule } from './modules/ingestion/ingestion.module';
import { NormalizerModule } from './modules/normalizer/normalizer.module';
import { MatcherModule } from './modules/matcher/matcher.module';
import { ResumeModule } from './modules/resume/resume.module';
import { NotificationModule } from './modules/notification/notification.module';
import { SourcesModule } from './modules/sources/sources.module';
import { VacanciesModule } from './modules/vacancies/vacancies.module';
import { ProfilesModule } from './modules/profiles/profiles.module';
import { CoverLetterModule } from './modules/cover-letter/cover-letter.module';
import { ResumeEditModule } from './modules/resume-edit/resume-edit.module';
import { ManualModule } from './modules/manual/manual.module';
import { AtsModule } from './modules/ats/ats.module';
import { InterviewModule } from './modules/interview/interview.module';
import { DedupModule } from './modules/dedup/dedup.module';
import { AppConfigModule } from './modules/app-config/app-config.module';
import { UsageModule } from './modules/usage/usage.module';
import { OutreachModule } from './modules/outreach/outreach.module';

@Module({
  imports: [
    BullModule.forRoot(bullConnection),
    InfraModule,
    LlmModule,
    EmbeddingsModule,
    ResumesModule,
    AuthModule,
    NotificationModule,
    SchedulerModule,
    IngestionModule,
    NormalizerModule,
    MatcherModule,
    ResumeModule,
    SourcesModule,
    VacanciesModule,
    ProfilesModule,
    CoverLetterModule,
    ResumeEditModule,
    ManualModule,
    AtsModule,
    InterviewModule,
    DedupModule,
    AppConfigModule,
    UsageModule,
    OutreachModule,
    HealthModule,
  ],
})
export class AppModule {}
