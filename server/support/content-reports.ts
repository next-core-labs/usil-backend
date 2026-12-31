import type { Express, Request, Response } from 'express';
import { clientIp, createSlidingWindowLimiter } from '../shared/booking-guards.ts';
import { pushStaffReport } from '../push/push-notices.ts';
import type { SupportStore } from './support-store.ts';

/**
 * «إبلاغ» on a listing or a conversation. Reports land in the owner console's
 * support inbox, which already has a status and a reply path, and push the
 * staff at once: the stores expect reported content to be handled within a day.
 */
export const REPORT_REASONS = {
  offensive: 'محتوى مسيء أو غير لائق',
  harassment: 'مضايقة أو تهديد',
  scam: 'احتيال أو معلومات مضللة',
  illegal: 'خدمة ممنوعة أو مخالفة',
  other: 'سبب آخر',
} as const;
export type ReportReason = keyof typeof REPORT_REASONS;

export const REPORT_REASON_REQUIRED = 'اختر سبب البلاغ.';
const REPORT_LIMIT = 10;
const REPORT_WINDOW_MS = 60 * 60 * 1000;
const REPORT_RATE_LIMITED = 'وصلتنا بلاغاتك. انتظر قليلاً قبل إرسال المزيد.';
const MAX_DETAILS = 600;

export function parseReportReason(raw: unknown): ReportReason | null {
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(REPORT_REASONS, raw) ? (raw as ReportReason) : null;
}

export type ContentReport = {
  subject: string;
  reason: ReportReason;
  details?: string;
  /** The reported messages, newest last. */
  excerpt?: string[];
  reporter: { name?: string; email?: string; phone?: string };
};

type AuthApi = { userFromRequest: (req: Request) => { name: string; email: string; phone: string } | null };

export function registerContentReportRoutes(app: Express, auth: AuthApi, support: Pick<SupportStore, 'add'>) {
  const limiter = createSlidingWindowLimiter(REPORT_LIMIT, REPORT_WINDOW_MS);

  function report(input: ContentReport): void {
    const lines = [
      `بلاغ عن: ${input.subject}`,
      `السبب: ${REPORT_REASONS[input.reason]}`,
      input.details?.trim() ? `التفاصيل: ${input.details.trim().slice(0, MAX_DETAILS)}` : '',
      input.excerpt?.length ? `آخر الرسائل:\n${input.excerpt.map((body) => `- ${body.slice(0, 200)}`).join('\n')}` : '',
    ];
    support.add({
      name: input.reporter.name || 'زائر',
      email: input.reporter.email || '',
      phone: input.reporter.phone || '',
      message: lines.filter(Boolean).join('\n').slice(0, 2000),
    });
    pushStaffReport(input.subject);
  }

  /** Open to visitors: `{ listingId, title, reason, details? }`. */
  app.post('/api/reports', (req: Request, res: Response) => {
    const listingId = String(req.body?.listingId || '').trim().slice(0, 80);
    const reason = parseReportReason(req.body?.reason);
    if (!listingId) return res.status(400).json({ success: false, error: 'الخدمة غير محددة.' });
    if (!reason) return res.status(400).json({ success: false, error: REPORT_REASON_REQUIRED });
    if (!limiter.allow(`report:${clientIp(req)}`)) {
      return res.status(429).json({ success: false, error: REPORT_RATE_LIMITED });
    }
    const title = String(req.body?.title || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    report({
      subject: `خدمة «${title || listingId}» (${listingId})`,
      reason,
      details: String(req.body?.details || ''),
      reporter: auth.userFromRequest(req) || {},
    });
    res.status(201).json({ success: true });
  });

  return report;
}
