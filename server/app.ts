import express, { Request, Response, NextFunction } from 'express';
import path from 'path';

import { createAuth, expireLegacySessionCookie } from './auth/auth.ts';
import { registerAuthRoutes } from './auth/auth-routes.ts';
import { brandedAvatarSvg, setUploadsHeaders, uploadsDir } from './auth/avatar.ts';
import { registerGeminiRoutes } from './ai/gemini-routes.ts';
import { registerIntegrationsRoutes } from './ai/integrations-routes.ts';
import { registerBookingRoutes } from './bookings/booking-routes.ts';
import { registerChatRoutes } from './chat/chat-routes.ts';
import { registerContractRoutes } from './contracts/contract-routes.ts';
import { registerExternalBookingRoutes, type CourierOption } from './bookings/external-booking-routes.ts';
import { registerCityRequestRoutes } from './cities/city-request-routes.ts';
import { registerVendorLeadRoutes } from './leads/vendor-lead-routes.ts';
import { registerCourierApplicationRoutes } from './couriers/courier-application-routes.ts';
import { registerLegacyRoutes } from './legacy-routes.ts';
import { registerMoyasarAdminRoutes } from './payments/moyasar-admin-routes.ts';
import { applyMoyasarRuntime } from './payments/moyasar-store.ts';
import { registerPaymentRoutes } from './payments/payment-routes.ts';
import { registerPayoutRoutes } from './payouts/payout-routes.ts';
import { registerPushRoutes } from './push/push-routes.ts';
import { registerSeoRoutes } from './seo/seo-routes.ts';
import { registerSiteAppearanceRoutes } from './site/site-appearance-routes.ts';
import { registerCategoryRoutes } from './catalog/category-routes.ts';
import { registerSupportRoutes } from './support/support-routes.ts';
import { registerContentReportRoutes } from './support/content-reports.ts';
import { selfDeleteProblem } from './auth/self-delete.ts';
import { registerTrendingRoutes } from './catalog/trending-routes.ts';
import { registerVendorApplicationRoutes } from './vendors/vendor-application-routes.ts';
import { registerVendorRoutes } from './vendors/vendor-routes.ts';
import { registerVendorPayLinkRoutes } from './vendors/vendor-pay-link-routes.ts';
import { registerWhatsAppRoutes } from './whatsapp/whatsapp-routes.ts';
import { captureWhatsAppRawBody } from './whatsapp/whatsapp-webhook.ts';
import { SERVICES as CATALOG_SERVICES } from '../core/data/services.ts';
import { listApprovedCatalogServices, publicVendorAccounts, serviceSeoFrom } from './shared/approved-catalog.ts';
import { isKnownSpaPath } from '../core/utils/siteRoutes.ts';
import { fs } from './shared/data-fs.ts';

export type AppOptions = {
  /** `data/`, `dist/` and `public/` sit here. */
  rootDir: string;
  /** The SPA shell, where there is no `dist/index.html` to read (Cloudflare). */
  readIndexHtml?: () => string;
};

/**
 * Composition root. This file wires the application together and owns nothing
 * else — every route handler and every store lives in its domain folder under
 * `server/`. If you are about to add business logic here, it belongs in a
 * `server/<domain>/` module instead.
 */

export function createApp({ rootDir, readIndexHtml }: AppOptions) {
  const app = express();
  const PORT = process.env.PORT || 3000;
  const DATA_DIR = path.join(rootDir, 'data');
  const isProduction = process.env.NODE_ENV === 'production';

  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    // Nothing embeds Usil in a frame; refusing it rules out clickjacking the checkout and admin screens.
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    if (isProduction) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    next();
  });

  // The old `.usil.app`-wide session cookie shared one sign-in between the store and consoles.
  app.use(expireLegacySessionCookie);

  // Product images travel as base64 data URLs, so the cap must clear 5MB × ~1.37 overhead.
  // The WhatsApp webhook also keeps its raw bytes: Meta signs those, not the parsed JSON.
  app.use(express.json({ limit: '16mb', verify: captureWhatsAppRawBody }));

  // ─── Startup ───
  applyMoyasarRuntime(DATA_DIR);
  fs.writeFileSync(
    path.join(uploadsDir(DATA_DIR), 'avatar-supervisor.svg'),
    brandedAvatarSvg('مشرف يوصل'),
    'utf-8',
  );
  const auth = createAuth(DATA_DIR);

  // ─── API ───
  registerAuthRoutes(app, auth, DATA_DIR);

  // Device tokens for push; the notices find their accounts by email or role.
  const pushStore = registerPushRoutes(app, auth, DATA_DIR, {
    userIdForEmail: (email) => auth.findUserByEmail(email)?.id || null,
    staffUserIds: () => [...auth.listUsersByRole('admin'), ...auth.listUsersByRole('accounts_manager')].map((user) => user.id),
  });

  const { ai: aiRouter } = registerIntegrationsRoutes(app, auth, DATA_DIR);
  registerMoyasarAdminRoutes(app, auth, DATA_DIR);
  registerWhatsAppRoutes(app, auth, DATA_DIR);
  registerGeminiRoutes(app, { ai: aiRouter, dataDir: DATA_DIR, listVendorUsers: () => auth.listVendorUsers() });

  const supportStore = registerSupportRoutes(app, auth, DATA_DIR);
  const reportContent = registerContentReportRoutes(app, auth, supportStore);
  registerCityRequestRoutes(app, auth, DATA_DIR);
  registerVendorLeadRoutes(app, auth, DATA_DIR);

  const vendorStore = registerVendorRoutes(app, auth, DATA_DIR);
  vendorStore.stripCatalogClonedListings(
    (Array.isArray(CATALOG_SERVICES) ? CATALOG_SERVICES : []).map((item: { id?: string }) => String(item.id || '')),
  );
  const vendorApplications = registerVendorApplicationRoutes(app, auth, DATA_DIR);

  // Chat threads are only opened with approved vendors, named as the storefront names them.
  const chatStore = registerChatRoutes(app, auth, DATA_DIR, {
    findVendor: (vendorId) => {
      const user = publicVendorAccounts(auth.listVendorUsers()).find((item) => item.id === vendorId);
      if (!user) return null;
      const projectName = String(vendorStore.getWorkspace(user.id).profile?.projectName || '').trim();
      return { id: user.id, name: projectName || user.name };
    },
    report: reportContent,
  });

  // A deleted account takes its listings, uploaded photos and chat threads with it.
  auth.onUserDeleted((user, by) => {
    // Someone deleting their own account also takes back what they applied with (ID, IBAN)
    // and wrote to support. Only a verified address proves those rows are theirs.
    // Before purgeVendor: it keeps any photo another file still mentions.
    if (by === 'self' && (user.emailVerified || user.role === 'vendor')) {
      vendorApplications.removeForEmail(user.email);
      supportStore.removeForEmail(user.email);
    }
    vendorStore.purgeVendor(user.id);
    chatStore.removeForUser(user.id);
    pushStore.removeForUser(user.id);
  });

  // Bookings must know which listings need vendor approval before checkout.
  const bookingStore = registerBookingRoutes(app, auth, DATA_DIR, {
    listListings: () => vendorStore.listAllListings(),
  });

  // Payments settle against platform bookings.
  const payLinks = registerVendorPayLinkRoutes(app, auth, DATA_DIR, { vendors: vendorStore, port: PORT });
  registerPaymentRoutes(app, { bookings: bookingStore, port: PORT, payLinks });
  // Vendor earnings (computed from paid orders) and their withdrawal requests.
  const payouts = registerPayoutRoutes(app, auth, DATA_DIR, { bookings: bookingStore, vendors: vendorStore, payLinks });

  // Deleting an account must not strand a customer's paid event or a vendor's money.
  auth.onBeforeSelfDelete((user) => (user.role === 'vendor' ? selfDeleteProblem(payouts.earningsFor(user.id)) : null));
  auth.onUserDeleted((user, by) => {
    if (by === 'self') bookingStore.releaseClient(user);
  });
  bookingStore.sweepForgottenClients();

  // Electronic contracts: the vendor issues, the client signs on a private /sign/<token> link.
  registerContractRoutes(app, auth, DATA_DIR, {
    legacyContracts: (vendorId) => vendorStore.getWorkspace(vendorId).contracts || [],
    vendorBrand: (vendorId) => {
      const brand = (vendorStore.getOffice(vendorId).brandSettings || {}) as Record<string, unknown>;
      const profile = vendorStore.getWorkspace(vendorId).profile;
      const pick = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
      return {
        name: pick(brand.brandName) || pick(profile?.projectName),
        logoUrl: pick(brand.logoUrl) || pick(profile?.logoUrl),
        crNumber: pick(brand.crNumber) || pick(profile?.commercialRegister),
        email: pick(brand.email) || pick(profile?.email),
      };
    },
  });

  // «مظهر الواجهة»: the owner restyles the home hero cards without a deploy.
  registerSiteAppearanceRoutes(app, auth, DATA_DIR);

  // «التصنيفات»: the owner adds and removes storefront categories without a deploy.
  registerCategoryRoutes(app, auth, DATA_DIR, {
    listListingCategories: () => vendorStore.listAllListings().map((listing) => String(listing.category)),
    onRename: (id, name) => vendorStore.renameCategory(id, name),
  });

  // «ترند هالأسبوع»: the public catalog ranked by this week's bookings and product views.
  registerTrendingRoutes(app, DATA_DIR, {
    listServices: () => listApprovedCatalogServices(vendorStore, () => auth.listVendorUsers()),
    listListings: () => vendorStore.listAllListings(),
    listBookings: () => bookingStore.list(),
  });

  const courierStore = registerCourierApplicationRoutes(app, auth, DATA_DIR);
  auth.onUserDeleted((user, by) => {
    if (by === 'self') courierStore.removeForUser(user.id);
  });
  registerExternalBookingRoutes(app, auth, DATA_DIR, {
    listCourierOptions: (): CourierOption[] => {
      const accounts = auth.listUsersByRole('courier').map((user) => ({
        id: user.id,
        name: user.name,
        source: 'account' as const,
      }));
      const accountIds = new Set(accounts.map((row) => row.id));
      const approved = courierStore
        .list()
        // An application already linked to a listed courier account is the same person.
        .filter((row) => row.status === 'approved' && !(row.applicantUserId && accountIds.has(row.applicantUserId)))
        .map((row) => ({
          id: row.id,
          name: `${row.firstName} ${row.familyName}`.trim(),
          source: 'application' as const,
        }));
      return [...accounts, ...approved];
    },
    // Same approved-vendor source and naming as chat.
    listVendorOptions: () =>
      publicVendorAccounts(auth.listVendorUsers()).map((user) => ({
        id: user.id,
        name: String(vendorStore.getWorkspace(user.id).profile?.projectName || '').trim() || user.name,
      })),
  });

  registerLegacyRoutes(app, { aiAvailable: () => Boolean(aiRouter.activeProvider()) });

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'healthy',
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      server: 'SCCC Cloud ECS Instance',
      database: 'Persistent Store Active',
      totalBookings: bookingStore.count(),
    });
  });

  // ─── SEO + the SPA shell ───
  // Registered after the API so no crawler route can shadow an endpoint. The SPA
  // itself is built in the web project and copied here by `npm run sync:web`.
  const { sendSpa } = registerSeoRoutes(app, auth, DATA_DIR, {
    indexHtmlPath: path.join(rootDir, 'dist', 'index.html'),
    readIndexHtml,
    // Same approved-vendor-only source as GET /api/catalog/listings.
    getServiceEntries: () => {
      const live = listApprovedCatalogServices(vendorStore, () => auth.listVendorUsers()).map((item) => ({
        id: item.id,
        title: item.title,
      }));
      if (live.length > 0) return live;
      return Array.isArray(CATALOG_SERVICES)
        ? CATALOG_SERVICES.map((item: { id?: string | number; title?: string; name?: string }) => ({
            id: item.id,
            title: item.title || item.name,
          }))
        : [];
    },
    getServiceSeo: (id) =>
      serviceSeoFrom(
        listApprovedCatalogServices(vendorStore, () => auth.listVendorUsers()).find((item) => String(item.id) === id),
      ),
    getVendorSeo: (id) => vendorStore.publicVendorSeo(id),
  });

  // ─── Frontend Static Files ───
  // The SPA shell is only ever served SEO-rendered from `/`; a raw /index.html
  // (express.static below, or Workers Assets) would skip the SEO and analytics injection.
  app.get('/index.html', (req: Request, res: Response) => {
    const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    res.redirect(301, `/${query}`);
  });

  app.use((req, res, next) => {
    if (req.path === '/' || req.path.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });
  // Served from the data store rather than express.static, so the same route works
  // where `data/` is not a directory on disk (Cloudflare keeps it in SQLite).
  app.get('/uploads/:name', (req: Request, res: Response) => {
    const name = req.params.name;
    const file = path.join(uploadsDir(DATA_DIR), path.basename(name));
    let found = false;
    try {
      found = path.basename(name) === name && fs.statSync(file).isFile();
    } catch {
      /* missing */
    }
    if (!found) return res.status(404).json({ success: false, error: 'Not found' });
    setUploadsHeaders(res, file);
    res.type(path.extname(file) || 'application/octet-stream');
    res.send(fs.readFileSync(file));
  });
  app.use('/uploads', (_req: Request, res: Response) => {
    res.status(404).json({ success: false, error: 'Not found' });
  });
  // The server bundle used to be built into dist/ and was downloadable with its source map.
  // It now lives in build/; this keeps a stale copy in an old dist/ from ever being served.
  app.use(/^\/server\.cjs(\.map)?$/, (_req: Request, res: Response) => {
    res.status(404).json({ success: false, error: 'Not found' });
  });
  app.use(
    express.static(path.join(rootDir, 'dist'), {
      etag: false,
      lastModified: false,
      index: false,
      setHeaders: (res, filePath) => {
        // Vite content-hashes everything under assets/, so a changed file always gets a new name.
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    }),
  );
  app.use(express.static(path.join(rootDir, 'public')));

  // Retired AI studio / smart bundles — old links land on the store.
  app.get(['/ai-studio', '/ai-packages'], (_req: Request, res: Response) => res.redirect(301, '/'));

  app.get(
    [
      '/',
      '/privacy',
      '/terms',
      '/refund',
      '/cancellation',
      '/support',
      '/about',
      '/hospitality',
      '/courier',
      '/offline',
      '/payment/success',
      '/payment/cancelled',
    ],
    sendSpa,
  );

  app.get('*', (req: Request, res: Response) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ success: false, error: 'Not found' });
    }
    if (!isKnownSpaPath(req.path)) {
      res.status(404);
    }
    sendSpa(req, res);
  });

  /**
   * Last-resort error handler.
   *
   * Express's body parser reports a malformed body as 400 (`entity.parse.failed`)
   * and an oversized one as 413 (`entity.too.large`). Those are the caller's
   * problem, not ours, so the status and a usable message are passed through —
   * collapsing them into a 500 "unexpected error" told clients nothing and made
   * an over-limit image upload look like a server fault.
   */
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const fault = err as { statusCode?: number; status?: number; type?: string };
    const status = Number(fault?.statusCode || fault?.status) || 500;
    const isClientFault = status >= 400 && status < 500;

    // Only a genuine server fault is worth a stack trace in the logs.
    if (!isClientFault) console.error(err);
    if (res.headersSent) return;

    if (fault?.type === 'entity.too.large') {
      return res.status(413).json({ success: false, error: 'حجم الطلب كبير. صغّر الصور ثم أعد المحاولة.' });
    }
    if (fault?.type === 'entity.parse.failed') {
      return res.status(400).json({ success: false, error: 'صيغة الطلب غير صحيحة.' });
    }
    if (isClientFault) {
      return res.status(status).json({ success: false, error: 'الطلب غير صالح.' });
    }
    res.status(500).json({ success: false, error: 'حدث خطأ غير متوقع. حاول مرة أخرى.' });
  });

  return app;
}
