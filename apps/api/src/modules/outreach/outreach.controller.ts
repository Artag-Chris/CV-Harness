import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { OutreachService } from './outreach.service';
import { OutreachVacancyBridgeService } from './outreach-vacancy-bridge.service';
import { DISCOVERY_SOURCE_PRESETS } from './outreach-sources';
import {
  ApproveDraftSchema,
  DiscoverRequestSchema,
  MarkSentSchema,
  OUTREACH_APPROVAL_STATUSES,
  OUTREACH_COMPANY_STATUSES,
  OUTREACH_SEGMENTS,
  OutreachApprovalStatus,
  OutreachCompanyStatus,
  RecordEventSchema,
  RejectDraftSchema,
} from './outreach.types';

/**
 * Endpoints REST para Hidden Market Radar & Honest-Fit Cold Outreach.
 * Protegidos por el AuthGuard global (Bearer JWT).
 * Ningún correo sale automáticamente: todo borrador pasa por aprobación humana.
 */
@ApiTags('outreach')
@ApiBearerAuth()
@Controller('outreach')
export class OutreachController {
  constructor(
    private readonly outreach: OutreachService,
    private readonly vacancyBridge: OutreachVacancyBridgeService,
  ) {}

  @Post('sync-from-vacancies')
  syncFromVacancies(@Body() body?: { limit?: number; minMatchScore?: number }) {
    return this.vacancyBridge.syncBatch({
      limit:
        typeof body?.limit === 'number' && Number.isFinite(body.limit)
          ? body.limit
          : undefined,
      minMatchScore:
        typeof body?.minMatchScore === 'number' &&
        Number.isFinite(body.minMatchScore)
          ? body.minMatchScore
          : undefined,
    });
  }

  @Post('discover')
  discover(@Body() body: unknown) {
    const parsed = DiscoverRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    return this.outreach.discoverAndPrepare(
      parsed.data.targets,
      parsed.data.sourceQuery,
    );
  }

  @Get('sources')
  listSources(@Query('scope') scope?: string) {
    if (scope === 'global' || scope === 'local_colombia') {
      return DISCOVERY_SOURCE_PRESETS.filter((s) => s.scope === scope);
    }
    return DISCOVERY_SOURCE_PRESETS;
  }

  @Get('companies')
  listCompanies(
    @Query('status') status?: string,
    @Query('minScore') minScore?: string,
    @Query('segment') segment?: string,
    @Query('countryRegion') countryRegion?: string,
  ) {
    const validStatus =
      status && OUTREACH_COMPANY_STATUSES.includes(status as OutreachCompanyStatus)
        ? (status as OutreachCompanyStatus)
        : undefined;
    const validSegment =
      segment && (OUTREACH_SEGMENTS as readonly string[]).includes(segment)
        ? segment
        : undefined;
    const parsedMinScore =
      minScore !== undefined && minScore !== '' ? Number(minScore) : undefined;
    return this.outreach.listCompanies({
      status: validStatus,
      minScore: Number.isFinite(parsedMinScore) ? parsedMinScore : undefined,
      segment: validSegment,
      countryRegion: countryRegion?.trim() || undefined,
    });
  }

  @Post('companies/:id/find-email')
  findCompanyEmail(@Param('id') id: string) {
    return this.outreach.findAndSaveCompanyEmail(id);
  }

  @Patch('companies/:id/contact')
  updateContact(
    @Param('id') id: string,
    @Body()
    body: {
      contactEmail?: string | null;
      contactName?: string | null;
      contactRole?: string | null;
    },
  ) {
    const email = body?.contactEmail?.trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new BadRequestException('contactEmail inválido');
    }
    return this.outreach.updateCompanyContact(id, {
      contactEmail: body?.contactEmail,
      contactName: body?.contactName,
      contactRole: body?.contactRole,
    });
  }

  @Get('drafts')
  listDrafts(
    @Query('status') status?: string,
    @Query('segment') segment?: string,
  ) {
    if (
      status &&
      !OUTREACH_APPROVAL_STATUSES.includes(status as OutreachApprovalStatus)
    ) {
      throw new BadRequestException(
        `status inválido. Permitidos: ${OUTREACH_APPROVAL_STATUSES.join(', ')}`,
      );
    }
    const validSegment =
      segment && (OUTREACH_SEGMENTS as readonly string[]).includes(segment)
        ? segment
        : undefined;
    return this.outreach.listDrafts(
      status as OutreachApprovalStatus | undefined,
      { segment: validSegment },
    );
  }

  @Post('drafts/:id/approve')
  approve(@Param('id') id: string, @Body() body: unknown) {
    const parsed = ApproveDraftSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    return this.outreach.approveDraft(id, parsed.data);
  }

  @Post('drafts/:id/reject')
  reject(@Param('id') id: string, @Body() body: unknown) {
    const parsed = RejectDraftSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    return this.outreach.rejectDraft(id, parsed.data.notes);
  }

  @Post('drafts/:id/mark-sent')
  markSent(@Param('id') id: string, @Body() body: unknown) {
    const parsed = MarkSentSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    return this.outreach.markDraftSent(id, parsed.data);
  }

  @Post('drafts/:id/events')
  recordEvent(@Param('id') id: string, @Body() body: unknown) {
    const parsed = RecordEventSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    return this.outreach.recordEvent(
      id,
      parsed.data.eventType,
      parsed.data.notes,
    );
  }

  @Post('drafts/:id/follow-up')
  createFollowUp(@Param('id') id: string) {
    return this.outreach.createFollowUp(id);
  }

  @Get('stats')
  stats() {
    return this.outreach.getStats();
  }

  @Get('export/socials')
  async exportSocials(
    @Query('format') format: string | undefined,
    @Query('segment') segment: string | undefined,
    @Query('all') all: string | undefined,
    @Res() res: Response,
  ) {
    const validSegment =
      segment && (OUTREACH_SEGMENTS as readonly string[]).includes(segment)
        ? segment
        : undefined;
    const onlyWithSocials = all !== 'true';
    const data = await this.outreach.exportSocials({
      segment: validSegment,
      onlyWithSocials,
    });

    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="outreach-socials.csv"',
      );
      res.send(data.csv);
      return;
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="outreach-socials.json"',
    );
    res.json({
      exportedAt: new Date().toISOString(),
      count: data.rows.length,
      companies: data.rows,
    });
  }
}
