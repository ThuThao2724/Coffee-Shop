import { All, BadRequestException, Controller, ForbiddenException, Get, Logger, Req, Res, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { SERVICE_ROUTES } from './interfaces/service-route.interface';
import { Request, Response } from 'express';
import { createProxyMiddleware, RequestHandler } from 'http-proxy-middleware';
import { LoginRateLimiter } from './login-rate-limiter';

type StaffRole = 'ADMIN' | 'MANAGER' | 'WAITER' | 'BARISTA' | 'STAFF' | 'CUSTOMER';

/**
 * The services behind the gateway enable CORS for every origin (`*`). Only the gateway's own CORS
 * policy (ALLOWED_ORIGINS) may answer the browser, so their CORS headers are dropped; otherwise an
 * origin the gateway refuses still gets `access-control-allow-origin: *` from upstream.
 */
export function stripUpstreamCorsHeaders(headers: Record<string, unknown>) {
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase().startsWith('access-control-')) {
      delete headers[name];
    }
  }
}

@Controller()
export class ProxyController {
  private logger = new Logger('ProxyController');
  private proxies = new Map<string, RequestHandler>();
  private inventoryCompatProxy: RequestHandler;
  private readonly staffRoles = new Set<StaffRole>(['ADMIN', 'MANAGER', 'WAITER', 'BARISTA', 'STAFF', 'CUSTOMER']);
  private readonly activeStaffRoles = new Set<StaffRole>(['ADMIN', 'MANAGER', 'WAITER', 'BARISTA', 'STAFF']);
  private readonly jwtSecretKey: Buffer;
  private readonly loginLimiter = new LoginRateLimiter();

  constructor(
    private readonly configService: ConfigService,
    private readonly jwtService: JwtService,
  ) {
    this.jwtSecretKey = this.buildJwtSecretKey(this.configService.get<string>('JWT_SECRET') || '');
    const inventoryTarget = this.configService.get<string>('INVENTORY_SERVICE_URL') || 'http://inventory-service:3005';
    this.inventoryCompatProxy = createProxyMiddleware({
      target: inventoryTarget,
      changeOrigin: true,
      pathRewrite: (path) => (path.startsWith('/api/v1/') ? path : path.replace(/^\/api/, '/api/v1')),
      onProxyRes: (proxyRes) => stripUpstreamCorsHeaders(proxyRes.headers),
    });

    // Tạo proxy middleware cho mỗi service route
    for (const route of SERVICE_ROUTES) {
      const target = this.resolveRouteTarget(route.path);
      const pathRewrite =
        route.path === '/api/v1/payments'
          ? (path: string) => {
              if (/^\/api\/v1\/payments\/webhook(?:\/|$)/i.test(path)) {
                return path.replace(/^\/api\/v1\/payments\/webhook/i, '/api/payment/webhook/sepay');
              }
              return path;
            }
          : route.path === '/api/invoices'
            ? (path: string) => (path.startsWith('/api/v1/') ? path : path.replace(/^\/api/, '/api/v1'))
          : undefined;
      const proxy = createProxyMiddleware({
        target,
        changeOrigin: true,
        proxyTimeout: route.path === '/api/ai' ? 45000 : undefined,
        timeout: route.path === '/api/ai' ? 45000 : undefined,
        // Keep /api/v1/payments for normal payment APIs, but bridge webhook to compat endpoint.
        pathRewrite,
        // Login requests have their body read by the gateway (for rate limiting): re-send it upstream.
        onProxyReq: (proxyReq, req: any) => {
          const raw: Buffer | undefined = req.__bufferedBody;
          if (raw) {
            proxyReq.setHeader('Content-Length', raw.length);
            proxyReq.write(raw);
          }
        },
        onProxyRes: (proxyRes, req: any) => {
          stripUpstreamCorsHeaders(proxyRes.headers);
          const attempt = req.__loginAttempt as { ip: string; account: string } | undefined;
          if (!attempt) return;
          const status = Number(proxyRes.statusCode || 0);
          if (status === 401 || status === 403) {
            this.loginLimiter.recordFailure(attempt.ip, attempt.account);
          } else if (status >= 200 && status < 300) {
            this.loginLimiter.recordSuccess(attempt.ip, attempt.account);
          }
        },
        onError: (err, req, res: any) => {
          this.logger.error(`Proxy error → ${target}: ${err.message}`);
          if (!res.headersSent) {
            res.status(502).json({ message: 'Service unavailable' });
          }
        },
      });
      this.logger.log(`Proxy route configured: ${route.path} -> ${target}`);
      this.proxies.set(route.path, proxy);
    }
  }

  @Get()
  healthCheck() {
    return {
      message: 'API Gateway is running',
      status: 'ok',
    };
  }

  @All('api/*path')
  async handleProxy(@Req() req: Request, @Res() res: Response) {
    this.canonicalizeRequestUrl(req);
    this.stripClientActorHeaders(req);
    this.attachBearerFromQueryForRealtime(req);
    await this.enforceActiveStaffAccount(req);
    const path = this.decisionPath(req);
    const isBranchOrdersPath = /^\/api\/branches\/[^/]+\/orders(\/|$)/.test(path);
    const isBranchCartValidatePath = /^\/api\/branches\/[^/]+\/cart\/validate(\/|$)/.test(path);
    const isBranchInvoicesPath = /^\/api\/branches\/[^/]+\/invoices(\/|$)/.test(path);
    const isBranchChatPath = /^\/api\/branches\/[^/]+\/chat\/sessions(\/|$)/.test(path);
    const isChatSessionPath = /^\/api\/chat\/sessions\/[^/]+(\/|$)/.test(path);
    const isNotificationsPath = /^\/api\/notifications(\/|$)/.test(path);
    const isOrderInvoiceRegeneratePath = /^\/api\/orders\/[^/]+\/invoice\/regenerate(\/|$)/.test(path);
    const isPublicInvoicePath = /^\/api\/public\/invoices\/[^/]+(\/|$)/.test(path);
    const isPublicOrderInvoiceLinkPath = /^\/api\/public\/orders\/[^/]+\/invoice-link(\/|$)/.test(path);
    const inventoryCompatPath = this.isInventoryCompatPath(path);
    const route = inventoryCompatPath
      ? ({ path: '__inventory_compat__' } as any)
      : isBranchInvoicesPath || isOrderInvoiceRegeneratePath || isPublicInvoicePath || isPublicOrderInvoiceLinkPath
        ? ({ path: '/api/invoices' } as any)
      : isBranchChatPath || isChatSessionPath
        ? ({ path: '/api/chats' } as any)
      : isNotificationsPath
        ? ({ path: '/api/chats' } as any)
      : isBranchOrdersPath || isBranchCartValidatePath
        ? ({ path: '/api/orders' } as any)
      : SERVICE_ROUTES.find((r) => path.startsWith(r.path));
    if (!route) {
      return res.status(404).json({ message: 'Route not found' });
    }
    if (await this.isLoginRateLimited(req, res)) {
      return;
    }
    this.authorizeRequest(req);
    this.attachActorContextHeaders(req);
    await this.enforceTableBranchScope(req);
    await this.validateQrOrderMenuRequest(req);

    const proxy = inventoryCompatPath ? this.inventoryCompatProxy : this.proxies.get(route.path);
    if (!proxy) {
      return res.status(500).json({ message: 'Proxy not configured' });
    }

    proxy(req, res, (err?: any) => {
      if (err) {
        this.logger.error(`Proxy middleware error: ${err.message}`);
        if (!res.headersSent) {
          res.status(502).json({ message: 'Service unavailable' });
        }
      }
    });
  }

  /**
   * Non-admin staff may only modify tables of their own branch. table-service itself does not
   * check branch ownership, so PATCH/DELETE on /api/tables/:id are scoped here.
   */
  private async enforceTableBranchScope(req: Request) {
    const method = req.method.toUpperCase();
    if (method !== 'PATCH' && method !== 'DELETE') return;
    const match = /^\/api\/tables\/([^/]+)(?:\/|$)/i.exec(req.path);
    if (!match) return;

    const payload = this.parseTokenPayload(req);
    const roles = this.extractRolesFromPayload(payload);
    if (roles.includes('ADMIN')) return;

    const actorBranchId = String(payload?.branchId || '').trim();
    if (!actorBranchId) {
      throw new ForbiddenException('MISSING_BRANCH_SCOPE');
    }

    const tableServiceUrl = this.configService.get<string>('TABLE_SERVICE_URL') || 'http://table-service:3003';
    let response: globalThis.Response;
    try {
      response = await fetch(`${tableServiceUrl}/api/tables/${encodeURIComponent(match[1])}`);
    } catch {
      throw new ForbiddenException('Khong the ket noi table-service de xac thuc chi nhanh cua ban');
    }
    if (response.status === 404) {
      return; // let table-service answer 404 itself
    }
    if (!response.ok) {
      throw new ForbiddenException('Khong the xac thuc chi nhanh cua ban');
    }
    const table = (await response.json().catch(() => null)) as { branchId?: string | null } | null;
    const tableBranchId = String(table?.branchId || '').trim();
    if (tableBranchId && tableBranchId !== actorBranchId) {
      throw new ForbiddenException('FORBIDDEN_BRANCH_SCOPE');
    }
  }

  private async enforceActiveStaffAccount(req: Request) {
    const authHeader = String(req.headers.authorization || '').trim();
    if (!authHeader.startsWith('Bearer ')) {
      return;
    }

    const payload = this.parseTokenPayload(req);
    const roles = this.extractRolesFromPayload(payload);
    const isStaffToken = roles.some((role) => this.activeStaffRoles.has(role));
    if (!isStaffToken) {
      return;
    }

    const userServiceUrl = this.configService.get<string>('USER_SERVICE_URL') || 'http://user-service:3000';
    let response: globalThis.Response;
    try {
      response = await fetch(`${userServiceUrl}/api/users/session/validate`, {
        method: 'GET',
        headers: {
          Authorization: authHeader,
        },
      });
    } catch (error) {
      this.logger.error(`Cannot validate staff session: ${(error as Error).message}`);
      throw new UnauthorizedException('Cannot validate account status');
    }

    if (response.status === 401 || response.status === 403 || response.status === 404) {
      throw new UnauthorizedException('Account is disabled or session has been revoked');
    }

    if (!response.ok) {
      this.logger.error(`Staff session validation failed with status ${response.status}`);
      throw new UnauthorizedException('Cannot validate account status');
    }
  }

  private authorizeRequest(req: Request) {
    const path = this.decisionPath(req);
    const method = req.method.toUpperCase();
    const isBranchChatPath = /^\/api\/branches\/[^/]+\/chat\/sessions(\/|$)/.test(path);
    const isChatSessionPath = /^\/api\/chat\/sessions\/[^/]+(\/|$)/.test(path);
    const isBranchInvoicesPath = /^\/api\/branches\/[^/]+\/invoices(\/|$)/.test(path);
    const isInvoiceDetailPath = /^\/api\/invoices\/[^/]+(\/|$)/.test(path);
    const isOrderInvoiceRegeneratePath = /^\/api\/orders\/[^/]+\/invoice\/regenerate(\/|$)/.test(path);
    const isPublicInvoicePath = /^\/api\/public\/invoices\/[^/]+(\/|$)/.test(path);
    const isPublicOrderInvoiceLinkPath = /^\/api\/public\/orders\/[^/]+\/invoice-link(\/|$)/.test(path);
    const isBranchCartValidatePath = /^\/api\/branches\/[^/]+\/cart\/validate(\/|$)/.test(path);
    const isNotificationsPath = /^\/api\/notifications(\/|$)/.test(path);

    // Public auth/customer endpoints
    if (
      path === '/api/users/login' ||
      path.startsWith('/api/users/customer/')
    ) {
      return;
    }
    if (
      path === '/api/auth/login' ||
      path === '/api/auth/register' ||
      path === '/api/auth/refresh' ||
      path === '/api/auth/forgot-password' ||
      path === '/api/auth/reset-password' ||
      path === '/api/auth/otp/request' ||
      path === '/api/auth/otp/verify' ||
      path.startsWith('/api/auth/google/')
    ) {
      return;
    }
    if (path.startsWith('/api/customer/')) {
      this.requireRoles(req, ['CUSTOMER']);
      return;
    }

    if (isPublicInvoicePath || isPublicOrderInvoiceLinkPath) {
      return;
    }

    // Customer QR flow: validate cart without staff token
    if (method === 'POST' && isBranchCartValidatePath) {
      return;
    }

    // Staff profile endpoint
    if (method === 'GET' && path === '/api/users/profile') {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'BARISTA', 'STAFF']);
      return;
    }

    // Staff account provisioning must be done by manager/admin only
    if (method === 'POST' && path === '/api/users/register') {
      this.requireRoles(req, ['ADMIN', 'MANAGER']);
      return;
    }

    if (method === 'GET' && path === '/api/users/staff') {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'BARISTA', 'STAFF']);
      return;
    }

    if (method === 'GET' && path === '/api/users/staff/attendance') {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'BARISTA', 'STAFF']);
      return;
    }

    if (
      method === 'GET' &&
      (path.startsWith('/api/users/staff/shift-overview') || path.startsWith('/api/users/staff/payroll'))
    ) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'BARISTA', 'STAFF']);
      return;
    }

    // Staff attendance check in/out can be done by any staff role
    if (
      method === 'POST' &&
      (path === '/api/users/staff/attendance/check-in' || path === '/api/users/staff/attendance/check-out')
    ) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'BARISTA', 'STAFF']);
      return;
    }

    // Branch list/details can be viewed by manager/admin
    if (method === 'GET' && path.startsWith('/api/users/admin/branches')) {
      this.requireRoles(req, ['ADMIN', 'MANAGER'])
      return
    }
    if (method === 'GET' && /^\/api\/branches\/[^/]+\/orders(\/|$)/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'BARISTA', 'STAFF']);
      return;
    }
    if (method === 'GET' && /^\/api\/branches\/[^/]+\/invoices(\/|$)/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'STAFF']);
      return;
    }
    if (method === 'GET' && /^\/api\/branches\/[^/]+\/chat\/sessions(\/|$)/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'STAFF']);
      return;
    }
    // Any staff can read a single branch's info (user-service limits non-admins to their own branch)
    if (method === 'GET' && /^\/api\/branches\/[^/]+$/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'BARISTA', 'STAFF']);
      return;
    }
    if (method === 'GET' && path.startsWith('/api/branches')) {
      this.requireRoles(req, ['ADMIN', 'MANAGER'])
      return
    }

    // Table operations: QR/read/call-staff are public customer flows; writes are staff/admin flows.
    if (path.startsWith('/api/tables')) {
      const isPublicTableRead =
        method === 'GET' &&
        (
          path === '/api/tables' ||
          /^\/api\/tables\/[^/]+$/.test(path) ||
          /^\/api\/tables\/[^/]+\/qr$/.test(path)
        );
      const isPublicCallStaff =
        method === 'POST' &&
        (
          /^\/api\/tables\/[^/]+\/call-staff$/.test(path) ||
          /^\/api\/tables\/[^/]+\/call-waiter$/.test(path)
        );
      if (isPublicTableRead && path === '/api/tables' && !this.hasQueryValue(req, 'branchId') && !this.isStaffCaller(req)) {
        // The QR flow only needs the tables of the branch in the QR code. Without a branch this
        // listed every table id of every branch to anyone.
        throw new BadRequestException('branchId la bat buoc');
      }
      if (isPublicTableRead || isPublicCallStaff) {
        return;
      }
      if (method === 'POST' && (path === '/api/tables' || path === '/api/tables/qr/batch' || path === '/api/tables/qr/batch/download')) {
        this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'STAFF']);
        return;
      }
      if ((method === 'PATCH' || method === 'DELETE') && /^\/api\/tables\/[^/]+/.test(path)) {
        this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'STAFF']);
        return;
      }
    }

    // Branch management write actions (admin only)
    if (path.startsWith('/api/users/admin/branches')) {
      this.requireRoles(req, ['ADMIN']);
      return;
    }
    if (path.startsWith('/api/branches')) {
      const isStaffWrite = method === 'POST' && /^\/api\/branches\/[^/]+\/staff$/.test(path);
      if (isStaffWrite) {
        this.requireRoles(req, ['ADMIN', 'MANAGER']);
        return;
      }
      this.requireRoles(req, ['ADMIN']);
      return;
    }

    // Staff management module (manager/admin)
    if (path.startsWith('/api/users/staff')) {
      this.requireRoles(req, ['ADMIN', 'MANAGER']);
      return;
    }
    if (path.startsWith('/api/staff')) {
      this.requireRoles(req, ['ADMIN', 'MANAGER']);
      return;
    }
    if (path.startsWith('/api/attendance')) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'BARISTA', 'STAFF']);
      return;
    }
    if (path.startsWith('/api/payroll')) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'BARISTA', 'STAFF']);
      return;
    }

    // A customer's own order history. order-service scopes it to the token's user id; it used to be
    // public and keyed by a phone, email or customer id in the query, so anyone could read the
    // orders (with name, phone and email) of any customer whose phone number they knew.
    if (method === 'GET' && path === '/api/orders/history') {
      this.requireRoles(req, ['CUSTOMER']);
      return;
    }

    // Staff dashboard orders list: customer flow only needs plain tableId query
    if (method === 'GET' && path === '/api/orders') {
      const hasTableId = this.hasQueryValue(req, 'tableId');
      const hasStaffFilters =
        this.hasQueryValue(req, 'status') ||
        this.hasQueryValue(req, 'dateFrom') ||
        this.hasQueryValue(req, 'dateTo') ||
        this.hasQueryValue(req, 'openOrSince');

      if (!hasTableId || hasStaffFilters) {
        this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'BARISTA', 'STAFF']);
        return;
      }
    }

    // Branch menu writes (activate / reprice / remove an item for a branch): manager/admin only
    if (method !== 'GET' && /^\/api\/orders\/branches\/[^/]+\/menu\/items(\/|$)/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER']);
      return;
    }

    // Menu management (manager/admin)
    if (path.startsWith('/api/orders/admin/menu')) {
      this.requireRoles(req, ['ADMIN', 'MANAGER']);
      return;
    }

    // Promotion management (manager/admin)
    if (path.startsWith('/api/orders/admin/promotions')) {
      this.requireRoles(req, ['ADMIN', 'MANAGER']);
      return;
    }

    // Reports module (manager/admin)
    if (path.startsWith('/api/reports')) {
      this.requireRoles(req, ['ADMIN', 'MANAGER']);
      return;
    }

    if (method === 'GET' && path === '/api/ai/health') {
      return;
    }

    // AI analytics module (manager/admin)
    if (path.startsWith('/api/ai')) {
      this.requireRoles(req, ['ADMIN', 'MANAGER']);
      return;
    }

    // Waiter/barista/manager/admin can move order lifecycle
    if (method === 'PATCH' && /^\/api\/orders\/[^/]+\/status$/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'BARISTA', 'STAFF']);
      return;
    }

    // Waiter/manager/admin can update order items
    if (method === 'PATCH' && /^\/api\/orders\/[^/]+\/items$/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'STAFF']);
      return;
    }
    if (method === 'POST' && /^\/api\/orders\/[^/]+\/items$/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'STAFF']);
      return;
    }
    if ((method === 'PATCH' || method === 'DELETE') && /^\/api\/orders\/[^/]+\/items\/[^/]+$/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'STAFF']);
      return;
    }

    // Waiter/manager/admin can transfer/merge tables
    if (path === '/api/orders/table-actions/transfer') {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'STAFF']);
      return;
    }

    // Barista/manager/admin can update item cooking status in KDS
    if (method === 'PATCH' && /^\/api\/orders\/[^/]+\/items\/[^/]+\/status$/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'BARISTA']);
      return;
    }
    if (method === 'PATCH' && /^\/api\/orders\/[^/]+\/items\/batch-status$/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'BARISTA']);
      return;
    }
    if (method === 'PATCH' && /^\/api\/orders\/[^/]+\/cancel$/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER']);
      return;
    }
    if (method === 'POST' && /^\/api\/orders\/[^/]+\/payment$/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'STAFF']);
      return;
    }
    if (method === 'POST' && /^\/api\/orders\/[^/]+\/discount$/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER']);
      return;
    }

    // Chat staff module (S-16..S-18)
    if (path.startsWith('/api/chats') || isBranchChatPath || isChatSessionPath) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'STAFF']);
      return;
    }
    if (isNotificationsPath) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'BARISTA', 'STAFF']);
      return;
    }

    if (isBranchInvoicesPath || isInvoiceDetailPath || path.startsWith('/api/invoices')) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'STAFF']);
      return;
    }
    if (isOrderInvoiceRegeneratePath) {
      this.requireRoles(req, ['ADMIN']);
      return;
    }

    // Inventory endpoints: manager/admin only
    if (
      path.startsWith('/api/v1/ingredients') ||
      this.isInventoryCompatPath(path)
    ) {
      this.requireRoles(req, ['ADMIN', 'MANAGER']);
      return;
    }

    // Staff-only payment confirmation actions
    if (method === 'GET' && path === '/api/v1/payments') {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'STAFF']);
      return;
    }
    if (method === 'POST' && /^\/api\/v1\/payments\/[^/]+\/confirm-cash$/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER', 'WAITER', 'STAFF']);
      return;
    }
    // Confirming a bank transfer by hand marks money as received: managers and admins only.
    if (method === 'POST' && /^\/api\/v1\/payments\/[^/]+\/confirm-transfer$/.test(path)) {
      this.requireRoles(req, ['ADMIN', 'MANAGER']);
      return;
    }
  }

  private requireRoles(req: Request, allowedRoles: StaffRole[]) {
    const userRoles = this.parseRolesFromToken(req);
    const hasAllowedRole = allowedRoles.some((role) => userRoles.includes(role));

    if (!hasAllowedRole) {
      throw new ForbiddenException('Insufficient permissions');
    }
  }

  /** True for a valid staff token; anonymous callers, customers and bad tokens are not staff. */
  private isStaffCaller(req: Request): boolean {
    if (!String(req.headers.authorization || '').startsWith('Bearer ')) {
      return false;
    }
    try {
      // staffRoles also contains CUSTOMER; only activeStaffRoles are staff.
      return this.parseRolesFromToken(req).some((role) => this.activeStaffRoles.has(role));
    } catch {
      return false;
    }
  }

  private parseRolesFromToken(req: Request): StaffRole[] {
    const payload = this.parseTokenPayload(req);
    const normalized = this.extractRolesFromPayload(payload);

    if (!normalized.length) {
      throw new ForbiddenException('Insufficient permissions');
    }

    return normalized;
  }

  private extractRolesFromPayload(payload: Record<string, any>): StaffRole[] {
    const rawRoles = Array.isArray(payload?.roles)
      ? payload.roles
      : payload?.role
        ? [payload.role]
        : [];

    return rawRoles
      .map((role) => String(role || '').toUpperCase().trim())
      .filter((role): role is StaffRole => this.staffRoles.has(role as StaffRole));
  }

  /**
   * Collapses repeated slashes and drops a trailing slash in the request URL, so the path every
   * rule below sees is the one forwarded upstream. Express routing ignores both (and letter case),
   * so `/api/orders//admin/...` or `.../transfer/` used to reach handlers that the exact-match
   * rules here never checked.
   */
  private canonicalizeRequestUrl(req: Request) {
    const canonicalize = (url: string) => {
      const queryStart = url.indexOf('?');
      const rawPath = queryStart === -1 ? url : url.slice(0, queryStart);
      const query = queryStart === -1 ? '' : url.slice(queryStart);
      return rawPath.replace(/\/{2,}/g, '/').replace(/(.)\/+$/, '$1') + query;
    };
    req.url = canonicalize(String(req.url || ''));
    // http-proxy-middleware v2 forwards `req.originalUrl`, so it must carry the same path.
    if (req.originalUrl) {
      req.originalUrl = canonicalize(String(req.originalUrl));
    }
  }

  /**
   * Path used for every routing and authorization decision. NestJS/Express services route
   * case-insensitively (`/api/orders/ADMIN/menu/items` reaches the admin handler), so the rules
   * here must compare case-insensitively too, or a capital letter skips them.
   */
  private decisionPath(req: Request): string {
    return String(req.path || '').toLowerCase();
  }

  private isInventoryCompatPath(path: string): boolean {
    return (
      /^\/api\/branches\/[^/]+\/inventory(\/|$)/.test(path) ||
      /^\/api\/branches\/[^/]+\/purchase-orders(\/|$)/.test(path) ||
      /^\/api\/branches\/[^/]+\/menu-items\/[^/]+\/recipe(\/|$)/.test(path) ||
      /^\/api\/branches\/[^/]+\/recipes(\/|$)/.test(path) ||
      /^\/api\/ingredients(\/|$)/.test(path) ||
      /^\/api\/menu-items\/[^/]+\/recipe(\/|$)/.test(path) ||
      /^\/api\/recipes\/[^/]+(\/|$)/.test(path) ||
      /^\/api\/purchase-orders(\/|$)/.test(path)
    );
  }

  private parseTokenPayload(req: Request): Record<string, any> {
    const authHeader = String(req.headers.authorization || '');
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
    const queryToken = String(req.query.access_token || '').trim();
    const token = bearer || (this.isRealtimeStreamPath(this.decisionPath(req)) ? queryToken : '');
    if (!token) {
      throw new UnauthorizedException('Missing bearer token');
    }

    try {
      return this.jwtService.verify<Record<string, any>>(token, {
        secret: this.jwtSecretKey,
      });
    } catch (error) {
      throw new UnauthorizedException('Invalid token');
    }
  }

  private static readonly LOGIN_ATTEMPT_PATHS = new Set([
    '/api/auth/login',
    '/api/users/login',
    '/api/users/customer/login-email',
    '/api/users/customer/login-otp',
    '/api/auth/otp/verify',
    '/api/auth/forgot-password',
    '/api/auth/reset-password',
  ]);

  /**
   * Brute-force protection for credential endpoints: answers 429 once an IP (or IP + account)
   * has too many recent failures. Failures/successes are recorded from the upstream response
   * in onProxyRes. Returns true when the request was rejected here.
   */
  private async isLoginRateLimited(req: Request, res: Response): Promise<boolean> {
    if (req.method.toUpperCase() !== 'POST' || !ProxyController.LOGIN_ATTEMPT_PATHS.has(this.decisionPath(req))) {
      return false;
    }

    const raw = await this.readRequestBody(req, 64 * 1024);
    (req as any).__bufferedBody = raw;
    let body: Record<string, any> = {};
    try {
      body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    } catch {
      body = {};
    }
    const account = String(body.email || body.phone || body.username || body.identifier || '')
      .trim()
      .toLowerCase();
    const ip = this.resolveClientIp(req);

    const decision = this.loginLimiter.check(ip, account);
    if (decision.blocked) {
      res.setHeader('Retry-After', String(decision.retryAfterSeconds));
      res.status(429).json({
        statusCode: 429,
        message: `Ban da nhap sai qua nhieu lan. Vui long thu lai sau ${Math.ceil(decision.retryAfterSeconds / 60)} phut.`,
      });
      return true;
    }
    (req as any).__loginAttempt = { ip, account };
    return false;
  }

  /** Real client IP: Cloudflare Tunnel sets cf-connecting-ip; otherwise the first X-Forwarded-For hop. */
  private resolveClientIp(req: Request) {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (cf) return cf;
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return forwarded || String(req.ip || req.socket?.remoteAddress || 'unknown');
  }

  private readRequestBody(req: Request, maxBytes: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          reject(new BadRequestException('Request body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  /**
   * Downstream services trust x-actor-* (and their legacy aliases) as the caller identity.
   * Only the gateway may set them, from a verified token in attachActorContextHeaders,
   * so any value supplied by the client is dropped before routing/authorization.
   */
  private stripClientActorHeaders(req: Request) {
    for (const key of Object.keys(req.headers)) {
      const lower = key.toLowerCase();
      if (lower.startsWith('x-actor-') || lower === 'x-user-role' || lower === 'x-user-id' || lower === 'x-branch-id') {
        delete req.headers[key];
      }
    }
  }

  private attachActorContextHeaders(req: Request) {
    const authHeader = String(req.headers.authorization || '');
    if (!authHeader.startsWith('Bearer ')) {
      return;
    }

    try {
      const payload = this.parseTokenPayload(req);
      const roles = this.parseRolesFromToken(req);
      const primaryRole = roles[0] || '';
      const branchId = String(payload?.branchId || '').trim();
      const userId = String(payload?.sub || payload?.userId || '').trim();
      req.headers['x-actor-role'] = primaryRole;
      req.headers['x-actor-branch-id'] = branchId;
      req.headers['x-actor-user-id'] = userId;
    } catch {
      // ignore: auth errors are handled by authorizeRequest
    }
  }

  private hasQueryValue(req: Request, key: string): boolean {
    const value = req.query[key];
    if (Array.isArray(value)) {
      return value.some((item) => String(item || '').trim().length > 0);
    }
    return String(value || '').trim().length > 0;
  }

  private resolveRouteTarget(path: string): string {
    switch (path) {
      case '/api/users':
      case '/api/auth':
      case '/api/customer':
      case '/api/branches':
      case '/api/staff':
      case '/api/attendance':
      case '/api/payroll':
        return this.configService.get<string>('USER_SERVICE_URL') || 'http://user-service:3000';
      case '/api/tables':
        return this.configService.get<string>('TABLE_SERVICE_URL') || 'http://table-service:3003';
      case '/api/orders':
        return this.configService.get<string>('ORDER_SERVICE_URL') || 'http://order-service:3001';
      case '/api/discount':
        return this.configService.get<string>('ORDER_SERVICE_URL') || 'http://order-service:3001';
      case '/api/chats':
        return this.configService.get<string>('CHAT_SERVICE_URL') || 'http://chat-service:3007';
      case '/api/v1/ingredients':
        return this.configService.get<string>('INVENTORY_SERVICE_URL') || 'http://inventory-service:3005';
      case '/api/v1/payments':
        return this.configService.get<string>('PAYMENT_SERVICE_URL') || 'http://payment-service:3004';
      case '/api/payment':
        return this.configService.get<string>('PAYMENT_SERVICE_URL') || 'http://payment-service:3004';
      case '/api/invoices':
        return this.configService.get<string>('PAYMENT_SERVICE_URL') || 'http://payment-service:3004';
      case '/api/reports':
        return this.configService.get<string>('REPORT_SERVICE_URL') || 'http://report-service:3006';
      case '/api/ai':
        return this.configService.get<string>('AI_SERVICE_URL') || 'http://ai-service:3010';
      default:
        throw new Error(`Unsupported route path: ${path}`);
    }
  }

  private async validateQrOrderMenuRequest(req: Request) {
    const method = req.method.toUpperCase();
    const path = this.decisionPath(req);

    // Customers may only see a menu after scanning a table QR: both menu reads need a valid table,
    // and the table must belong to the branch whose menu is asked for.
    if (method !== 'GET') {
      return;
    }
    const branchMenuMatch = /^\/api\/orders\/branches\/([^/]+)\/menu$/.exec(path);
    if (path !== '/api/orders/menu' && !branchMenuMatch) {
      return;
    }

    // Staff screens load a branch menu without a table. A customer token is not staff.
    if (this.isStaffCaller(req)) {
      return;
    }

    const tableId = String(req.query.tableId || '').trim();
    // decisionPath() is lowercased, so branch ids are compared case-insensitively.
    const branchId = (branchMenuMatch ? branchMenuMatch[1] : String(req.query.branchId || '')).trim().toLowerCase();
    const allowBranchOnlyForTest = this.configService.get<boolean>('MENU_QR_ALLOW_BRANCH_ONLY_TEST') === true;
    if (!tableId) {
      // Test-only shortcut: allow customer menu loading by branchId without tableId.
      if (allowBranchOnlyForTest && branchId) {
        return;
      }
      throw new BadRequestException('tableId la bat buoc cho luong quet QR');
    }

    const tableServiceUrl = this.configService.get<string>('TABLE_SERVICE_URL') || 'http://table-service:3003';
    let response: globalThis.Response;
    try {
      response = await fetch(`${tableServiceUrl}/api/tables/${encodeURIComponent(tableId)}`);
    } catch {
      throw new ForbiddenException('Khong the ket noi table-service de xac thuc ban');
    }

    if (response.status === 404) {
      throw new BadRequestException('tableId khong hop le');
    }

    if (!response.ok) {
      throw new ForbiddenException('Khong the xac thuc ban tu table-service');
    }

    let payload: Record<string, any> | null = null;
    try {
      payload = (await response.json()) as Record<string, any>;
    } catch {
      payload = null;
    }

    const tableStatus = String(payload?.status || '').toUpperCase();
    if (tableStatus === 'MAINTENANCE' || tableStatus === 'UNAVAILABLE' || tableStatus === 'CLEANING') {
      throw new ForbiddenException('Ban hien khong kha dung');
    }

    // A table QR only opens its own branch's menu (a table without a branch opens none by branch).
    const tableBranchId = String(payload?.branchId || '').trim().toLowerCase();
    if (branchId && tableBranchId !== branchId) {
      throw new BadRequestException('Ban khong thuoc chi nhanh nay. Vui long quet lai QR.');
    }
  }

  private buildJwtSecretKey(secret: string): Buffer {
    const key = Buffer.from(secret, 'utf8');
    if (key.length >= 32) {
      return key;
    }

    const padded = Buffer.alloc(32);
    key.copy(padded);
    return padded;
  }

  private isRealtimeStreamPath(path: string): boolean {
    return (
      path.startsWith('/api/reports/realtime/stream') ||
      /^\/api\/branches\/[^/]+\/hr\/events(\/|$)/.test(path)
    );
  }

  private attachBearerFromQueryForRealtime(req: Request) {
    if (String(req.headers.authorization || '').startsWith('Bearer ')) {
      return;
    }
    if (!this.isRealtimeStreamPath(this.decisionPath(req))) {
      return;
    }
    const queryToken = String(req.query.access_token || '').trim();
    if (!queryToken) {
      return;
    }
    req.headers.authorization = `Bearer ${queryToken}`;
  }
}

