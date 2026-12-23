import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { OutreachService } from './outreach.service';
import {
  ApproveDraftSchema,
  DiscoverRequestSchema,
  MarkSentSchema,
  OUTREACH_APPROVAL_STATUSES,
  OUTREACH_COMPANY_STATUSES,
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
  constructor(private readonly outreach: OutreachService) {}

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

  @Get('companies')
  listCompanies(
    @Query('status') status?: string,
    @Query('minScore') minScore?: string,
  ) {
    const validStatus =
      status && OUTREACH_COMPANY_STATUSES.includes(status as OutreachCompanyStatus)
        ? (status as OutreachCompanyStatus)
        : undefined;
    const parsedMinScore =
      minScore !== undefined && minScore !== '' ? Number(minScore) : undefined;
    return this.outreach.listCompanies({
      status: validStatus,
      minScore: Number.isFinite(parsedMinScore) ? parsedMinScore : undefined,
    });
  }

  @Get('drafts')
  listDrafts(@Query('status') status?: string) {
    if (
      status &&
      !OUTREACH_APPROVAL_STATUSES.includes(status as OutreachApprovalStatus)
    ) {
      throw new BadRequestException(
        `status inválido. Permitidos: ${OUTREACH_APPROVAL_STATUSES.join(', ')}`,
      );
    }
    return this.outreach.listDrafts(status as OutreachApprovalStatus | undefined);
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
}
