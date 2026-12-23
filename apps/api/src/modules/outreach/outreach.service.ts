import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { JsonLogger } from '../../common/json-logger.service';
import { PrismaService } from '../../common/prisma.service';
import { OutreachComposerService } from './outreach-composer.service';
import { OutreachDiscoveryService } from './outreach-discovery.service';
import { OutreachProfilerService } from './outreach-profiler.service';
import {
  SocialLinksMap,
  mergeSocialLinks,
  toSocialsCsv,
} from './outreach-socials';
import {
  DiscoveryTargetInput,
  EvidenceHook,
  HonestGap,
  MatchedStrength,
  OUTREACH_DAILY_SEND_LIMIT,
  OUTREACH_FOLLOWUP_MIN_BUSINESS_DAYS,
  OUTREACH_MAX_WORDS,
  OUTREACH_MIN_FIT_SCORE,
  OutreachApprovalStatus,
  OutreachCompanyStatus,
  OutreachEventType,
  OutreachLanguage,
  addBusinessDays,
  countWords,
} from './outreach.types';

/**
 * Orquestador del módulo Hidden Market Radar & Honest-Fit Cold Outreach.
 * Garantiza un gate obligatorio human-in-the-loop: ningún correo se envía
 * automáticamente; todo borrador nace en `pending_review`.
 */
@Injectable()
export class OutreachService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly discovery: OutreachDiscoveryService,
    private readonly profiler: OutreachProfilerService,
    private readonly composer: OutreachComposerService,
    private readonly logger: JsonLogger,
  ) {}

  /** Descubre, perfila y genera borradores en `pending_review` para score >= 70. */
  async discoverAndPrepare(
    targets: DiscoveryTargetInput[],
    sourceQuery?: string,
  ) {
    const { candidates, skipped } = await this.discovery.discover(
      targets,
      sourceQuery,
    );
    const processed: Array<{
      companyId: string;
      domain: string;
      fitScore: number;
      status: string;
      draftId: string | null;
      approvalStatus: string | null;
    }> = [];

    for (const candidate of candidates) {
      const profiled = await this.profiler.profileCompany(candidate);

      const existing = await this.prisma.outreachCompany.findUnique({
        where: { domain: candidate.domain },
        select: { socialLinks: true, contactEmail: true },
      });
      const mergedSocials = mergeSocialLinks(
        existing?.socialLinks as SocialLinksMap | undefined,
        candidate.socialLinks,
      );
      let resolvedContactEmail =
        candidate.contactEmail ?? existing?.contactEmail ?? null;

      if (!resolvedContactEmail && profiled.fitScore >= OUTREACH_MIN_FIT_SCORE) {
        const emailResult = await this.discovery.findCompanyEmail(
          candidate.companyName,
          candidate.domain,
          candidate.websiteUrl,
          candidate.language === 'es' || candidate.segment === 'local_colombia',
        );
        if (emailResult.email) {
          resolvedContactEmail = emailResult.email;
        }
      }

      const company = await this.prisma.outreachCompany.upsert({
        where: { domain: candidate.domain },
        update: {
          companyName: candidate.companyName,
          websiteUrl: candidate.websiteUrl,
          countryRegion: candidate.countryRegion,
          language: candidate.language,
          segment: candidate.segment,
          detectedStack: candidate.detectedStack as unknown as Prisma.InputJsonValue,
          evidenceHooks: profiled.evidenceHooks as unknown as Prisma.InputJsonValue,
          socialLinks: mergedSocials as unknown as Prisma.InputJsonValue,
          contactEmail: resolvedContactEmail,
          contactName: candidate.contactName,
          contactRole: candidate.contactRole,
          fitScore: profiled.fitScore,
          matchedStrengths: profiled.matchedStrengths as unknown as Prisma.InputJsonValue,
          honestGaps: profiled.honestGaps as unknown as Prisma.InputJsonValue,
          sourceQuery: candidate.sourceQuery,
          status: profiled.status,
        },
        create: {
          domain: candidate.domain,
          companyName: candidate.companyName,
          websiteUrl: candidate.websiteUrl,
          countryRegion: candidate.countryRegion,
          language: candidate.language,
          segment: candidate.segment,
          detectedStack: candidate.detectedStack as unknown as Prisma.InputJsonValue,
          evidenceHooks: profiled.evidenceHooks as unknown as Prisma.InputJsonValue,
          socialLinks: mergedSocials as unknown as Prisma.InputJsonValue,
          contactEmail: resolvedContactEmail,
          contactName: candidate.contactName,
          contactRole: candidate.contactRole,
          fitScore: profiled.fitScore,
          matchedStrengths: profiled.matchedStrengths as unknown as Prisma.InputJsonValue,
          honestGaps: profiled.honestGaps as unknown as Prisma.InputJsonValue,
          sourceQuery: candidate.sourceQuery,
          status: profiled.status,
        },
      });

      let draftId: string | null = null;
      let approvalStatus: string | null = null;

      if (profiled.fitScore >= OUTREACH_MIN_FIT_SCORE) {
        const composed = await this.composer.compose({
          companyName: company.companyName,
          contactName: company.contactName,
          language: company.language as OutreachLanguage,
          profiled,
          sequenceStep: 1,
        });

        const draft = await this.prisma.outreachDraft.create({
          data: {
            companyId: company.id,
            sequenceStep: 1,
            language: composed.language,
            subject: composed.subject,
            bodyText: composed.bodyText,
            recommendedCvVariant: composed.recommendedCvVariant,
            artagCaseStudyUrl: composed.artagCaseStudyUrl,
            // Gate human-in-the-loop: siempre nace pendiente de revisión.
            approvalStatus: 'pending_review',
          },
        });
        draftId = draft.id;
        approvalStatus = draft.approvalStatus;
      }

      processed.push({
        companyId: company.id,
        domain: company.domain,
        fitScore: company.fitScore,
        status: company.status,
        draftId,
        approvalStatus,
      });
    }

    this.logger.log(
      {
        msg: 'lote outreach procesado',
        discovered: processed.length,
        qualified: processed.filter((p) => p.draftId !== null).length,
        skipped: skipped.length,
      },
      OutreachService.name,
    );

    return {
      processed,
      skipped,
      minFitScore: OUTREACH_MIN_FIT_SCORE,
    };
  }

  async listCompanies(filters?: {
    status?: OutreachCompanyStatus;
    minScore?: number;
    segment?: string;
    countryRegion?: string;
  }) {
    return this.prisma.outreachCompany.findMany({
      where: {
        ...(filters?.status ? { status: filters.status } : {}),
        ...(filters?.segment ? { segment: filters.segment } : {}),
        ...(filters?.countryRegion
          ? {
              countryRegion: {
                contains: filters.countryRegion,
                mode: 'insensitive',
              },
            }
          : {}),
        ...(typeof filters?.minScore === 'number'
          ? { fitScore: { gte: filters.minScore } }
          : {}),
      },
      orderBy: [{ fitScore: 'desc' }, { createdAt: 'desc' }],
    });
  }

  async listDrafts(
    status?: OutreachApprovalStatus,
    filters?: { segment?: string },
  ) {
    return this.prisma.outreachDraft.findMany({
      where: {
        ...(status ? { approvalStatus: status } : {}),
        ...(filters?.segment ? { company: { segment: filters.segment } } : {}),
      },
      include: {
        company: {
          select: {
            id: true,
            domain: true,
            companyName: true,
            segment: true,
            language: true,
            fitScore: true,
            contactEmail: true,
            contactName: true,
            contactRole: true,
            honestGaps: true,
            evidenceHooks: true,
          },
        },
        events: {
          orderBy: { occurredAt: 'desc' },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Gate obligatorio human-in-the-loop: SOLO se aprueban borradores en
   * estado `pending_review`. Opcionalmente acepta edición rápida de asunto/cuerpo.
   */
  async approveDraft(
    draftId: string,
    edits?: { subject?: string; bodyText?: string },
  ) {
    const draft = await this.prisma.outreachDraft.findUnique({
      where: { id: draftId },
    });
    if (!draft) {
      throw new NotFoundException(`Borrador de outreach ${draftId} no existe`);
    }
    if (draft.approvalStatus !== 'pending_review') {
      throw new ConflictException(
        `Solo se pueden aprobar borradores en estado pending_review (actual: ${draft.approvalStatus})`,
      );
    }

    const nextSubject = edits?.subject?.trim() || draft.subject;
    const nextBody = edits?.bodyText?.trim() || draft.bodyText;
    if (countWords(nextBody) >= OUTREACH_MAX_WORDS) {
      throw new BadRequestException(
        `El borrador debe tener menos de ${OUTREACH_MAX_WORDS} palabras (actual: ${countWords(nextBody)})`,
      );
    }

    const updated = await this.prisma.outreachDraft.update({
      where: { id: draftId },
      data: {
        subject: nextSubject,
        bodyText: nextBody,
        approvalStatus: 'approved',
        approvedAt: new Date(),
      },
    });

    this.logger.log(
      { msg: 'borrador outreach aprobado', draftId, companyId: draft.companyId },
      OutreachService.name,
    );
    return updated;
  }

  /** Rechaza un borrador que está en `pending_review`. */
  async rejectDraft(draftId: string, notes?: string) {
    const draft = await this.prisma.outreachDraft.findUnique({
      where: { id: draftId },
    });
    if (!draft) {
      throw new NotFoundException(`Borrador de outreach ${draftId} no existe`);
    }
    if (draft.approvalStatus !== 'pending_review') {
      throw new ConflictException(
        `Solo se pueden rechazar borradores en estado pending_review (actual: ${draft.approvalStatus})`,
      );
    }

    const updated = await this.prisma.outreachDraft.update({
      where: { id: draftId },
      data: { approvalStatus: 'rejected' },
    });

    if (notes?.trim()) {
      await this.prisma.outreachEvent.create({
        data: {
          draftId,
          eventType: 'no_fit',
          notes: notes.trim(),
        },
      });
    }

    return updated;
  }

  /**
   * Registra el envío manual de un borrador ya aprobado.
   * No permite saltar de `pending_review` a `sent` y aplica el límite diario.
   */
  async markDraftSent(
    draftId: string,
    input?: { externalMessageId?: string; notes?: string },
    now: Date = new Date(),
  ) {
    const draft = await this.prisma.outreachDraft.findUnique({
      where: { id: draftId },
    });
    if (!draft) {
      throw new NotFoundException(`Borrador de outreach ${draftId} no existe`);
    }
    if (draft.approvalStatus !== 'approved') {
      throw new ConflictException(
        `El borrador debe estar approved antes de marcarse como sent (actual: ${draft.approvalStatus})`,
      );
    }

    const sentToday = await this.countSentToday(now);
    if (sentToday >= OUTREACH_DAILY_SEND_LIMIT) {
      throw new BadRequestException(
        `Se alcanzó el límite diario seguro de envíos (${OUTREACH_DAILY_SEND_LIMIT}/día)`,
      );
    }

    const updated = await this.prisma.outreachDraft.update({
      where: { id: draftId },
      data: {
        approvalStatus: 'sent',
        sentAt: now,
        externalMessageId: input?.externalMessageId?.trim() || null,
      },
    });

    await this.prisma.outreachEvent.create({
      data: {
        draftId,
        eventType: 'sent',
        notes: input?.notes?.trim() || null,
        occurredAt: now,
      },
    });

    await this.prisma.outreachCompany.update({
      where: { id: draft.companyId },
      data: { status: 'in_outreach' },
    });

    return updated;
  }

  /** Registra un evento posterior al envío (respuesta positiva, later, no_fit, bounce). */
  async recordEvent(
    draftId: string,
    eventType: OutreachEventType,
    notes?: string,
  ) {
    const draft = await this.prisma.outreachDraft.findUnique({
      where: { id: draftId },
    });
    if (!draft) {
      throw new NotFoundException(`Borrador de outreach ${draftId} no existe`);
    }

    const event = await this.prisma.outreachEvent.create({
      data: {
        draftId,
        eventType,
        notes: notes?.trim() || null,
      },
    });

    if (eventType === 'replied_positive' || eventType === 'replied_later') {
      await this.prisma.outreachCompany.update({
        where: { id: draft.companyId },
        data: { status: 'replied' },
      });
    } else if (eventType === 'no_fit') {
      await this.prisma.outreachCompany.update({
        where: { id: draft.companyId },
        data: { status: 'archived' },
      });
    }

    return event;
  }

  /**
   * Genera un único follow-up suave (sequenceStep = 2) tras 5 días hábiles
   * sin respuesta. Siempre nace en `pending_review`.
   */
  async createFollowUp(draftId: string, now: Date = new Date()) {
    const draft = await this.prisma.outreachDraft.findUnique({
      where: { id: draftId },
      include: {
        company: {
          include: {
            drafts: { select: { id: true, sequenceStep: true } },
          },
        },
        events: true,
      },
    });
    if (!draft) {
      throw new NotFoundException(`Borrador de outreach ${draftId} no existe`);
    }
    if (draft.sequenceStep !== 1 || draft.approvalStatus !== 'sent' || !draft.sentAt) {
      throw new ConflictException(
        'Solo se puede generar follow-up a partir de un borrador inicial (paso 1) ya enviado',
      );
    }
    if (draft.company.drafts.some((d) => d.sequenceStep >= 2)) {
      throw new ConflictException('Ya existe un follow-up para esta empresa');
    }
    if (
      draft.events.some((e) =>
        ['replied_positive', 'replied_later', 'no_fit', 'bounce'].includes(
          e.eventType,
        ),
      )
    ) {
      throw new ConflictException('No se genera follow-up si ya hubo respuesta o rebote');
    }

    const eligibleAt = addBusinessDays(
      draft.sentAt,
      OUTREACH_FOLLOWUP_MIN_BUSINESS_DAYS,
    );
    if (now < eligibleAt) {
      throw new BadRequestException(
        `El follow-up está disponible a partir de ${eligibleAt.toISOString()} (${OUTREACH_FOLLOWUP_MIN_BUSINESS_DAYS} días hábiles después del envío)`,
      );
    }

    const composed = await this.composer.compose({
      companyName: draft.company.companyName,
      contactName: draft.company.contactName,
      language: draft.language as OutreachLanguage,
      sequenceStep: 2,
      profiled: {
        fitScore: draft.company.fitScore,
        matchedStrengths: (draft.company.matchedStrengths ?? []) as unknown as MatchedStrength[],
        honestGaps: (draft.company.honestGaps ?? []) as unknown as HonestGap[],
        evidenceHooks: (draft.company.evidenceHooks ?? []) as unknown as EvidenceHook[],
        recommendedCaseStudies: [],
        recommendedCvVariant: draft.recommendedCvVariant ?? 'ai_systems_backend',
        qualified: true,
        status: 'qualified',
        source: 'rules',
      },
    });

    return this.prisma.outreachDraft.create({
      data: {
        companyId: draft.companyId,
        sequenceStep: 2,
        language: composed.language,
        subject: composed.subject,
        bodyText: composed.bodyText,
        recommendedCvVariant: draft.recommendedCvVariant,
        artagCaseStudyUrl: composed.artagCaseStudyUrl,
        approvalStatus: 'pending_review',
      },
    });
  }

  /** Métricas de embudo y tasa de respuesta por segmento e idioma. */
  async getStats(now: Date = new Date()) {
    const [companies, drafts, sentToday] = await Promise.all([
      this.prisma.outreachCompany.findMany({
        select: { id: true, segment: true, language: true, status: true },
      }),
      this.prisma.outreachDraft.findMany({
        select: {
          id: true,
          approvalStatus: true,
          language: true,
          company: { select: { segment: true } },
          events: { select: { eventType: true } },
        },
      }),
      this.countSentToday(now),
    ]);

    const draftsByStatus: Record<string, number> = {
      pending_review: 0,
      approved: 0,
      rejected: 0,
      sent: 0,
    };
    const bySegment: Record<string, { sent: number; replied: number; replyRate: number }> = {};
    const byLanguage: Record<string, { sent: number; replied: number; replyRate: number }> = {};

    for (const draft of drafts) {
      draftsByStatus[draft.approvalStatus] =
        (draftsByStatus[draft.approvalStatus] ?? 0) + 1;

      if (draft.approvalStatus === 'sent') {
        const seg = draft.company.segment;
        const lang = draft.language;
        bySegment[seg] ??= { sent: 0, replied: 0, replyRate: 0 };
        byLanguage[lang] ??= { sent: 0, replied: 0, replyRate: 0 };
        bySegment[seg].sent += 1;
        byLanguage[lang].sent += 1;

        const hasReply = draft.events.some(
          (e) =>
            e.eventType === 'replied_positive' || e.eventType === 'replied_later',
        );
        if (hasReply) {
          bySegment[seg].replied += 1;
          byLanguage[lang].replied += 1;
        }
      }
    }

    for (const bucket of Object.values(bySegment)) {
      bucket.replyRate =
        bucket.sent > 0 ? Math.round((bucket.replied / bucket.sent) * 1000) / 10 : 0;
    }
    for (const bucket of Object.values(byLanguage)) {
      bucket.replyRate =
        bucket.sent > 0 ? Math.round((bucket.replied / bucket.sent) * 1000) / 10 : 0;
    }

    return {
      totalCompanies: companies.length,
      qualifiedCompanies: companies.filter((c) => c.status !== 'disqualified').length,
      draftsByStatus,
      dailySendLimit: OUTREACH_DAILY_SEND_LIMIT,
      sentToday,
      remainingToday: Math.max(0, OUTREACH_DAILY_SEND_LIMIT - sentToday),
      bySegment,
      byLanguage,
    };
  }

  async findAndSaveCompanyEmail(companyId: string) {
    const company = await this.prisma.outreachCompany.findUnique({
      where: { id: companyId },
    });
    if (!company) {
      throw new NotFoundException(`Empresa de outreach ${companyId} no existe`);
    }

    const found = await this.discovery.findCompanyEmail(
      company.companyName,
      company.domain,
      company.websiteUrl,
      company.language === 'es' || company.segment === 'local_colombia',
    );

    if (found.email) {
      await this.prisma.outreachCompany.update({
        where: { id: companyId },
        data: { contactEmail: found.email },
      });
    }

    return {
      companyId,
      domain: company.domain,
      contactEmail: found.email ?? company.contactEmail,
      source: found.source,
    };
  }

  async updateCompanyContact(
    companyId: string,
    input: {
      contactEmail?: string | null;
      contactName?: string | null;
      contactRole?: string | null;
    },
  ) {
    const company = await this.prisma.outreachCompany.findUnique({
      where: { id: companyId },
    });
    if (!company) {
      throw new NotFoundException(`Empresa de outreach ${companyId} no existe`);
    }
    return this.prisma.outreachCompany.update({
      where: { id: companyId },
      data: {
        ...(input.contactEmail !== undefined
          ? { contactEmail: input.contactEmail?.trim() || null }
          : {}),
        ...(input.contactName !== undefined
          ? { contactName: input.contactName?.trim() || null }
          : {}),
        ...(input.contactRole !== undefined
          ? { contactRole: input.contactRole?.trim() || null }
          : {}),
      },
    });
  }

  async exportSocials(filters?: {
    segment?: string;
    onlyWithSocials?: boolean;
  }) {
    const companies = await this.prisma.outreachCompany.findMany({
      where: filters?.segment ? { segment: filters.segment } : undefined,
      select: {
        id: true,
        domain: true,
        companyName: true,
        websiteUrl: true,
        countryRegion: true,
        language: true,
        segment: true,
        fitScore: true,
        status: true,
        socialLinks: true,
      },
      orderBy: [{ fitScore: 'desc' }, { createdAt: 'desc' }],
    });

    const mapped = companies
      .map((c) => ({
        ...c,
        socialLinks: mergeSocialLinks(c.socialLinks as SocialLinksMap | undefined),
      }))
      .filter((c) =>
        filters?.onlyWithSocials === false
          ? true
          : Object.keys(c.socialLinks).length > 0,
      );

    return {
      rows: mapped,
      csv: toSocialsCsv(mapped),
    };
  }

  private async countSentToday(now: Date): Promise<number> {
    const startOfDay = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const endOfDay = new Date(startOfDay.getTime() + 24 * 60 * 60 * 1000);
    return this.prisma.outreachDraft.count({
      where: {
        approvalStatus: 'sent',
        sentAt: { gte: startOfDay, lt: endOfDay },
      },
    });
  }
}
