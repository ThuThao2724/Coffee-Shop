import { Injectable, BadRequestException, ForbiddenException, NotFoundException, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { KafkaService } from '../../kafka/kafka.service';
import { ConfigService } from '@nestjs/config';
import PDFDocument from 'pdfkit';
import { CreatePaymentDto } from './dto/create-payment.dto';
import { WebhookDto } from './dto/webhook.dto';
import { PaymentReturnDto } from './dto/return.dto';
import { InvoiceStatus, PaymentStatus } from '@prisma/client';

type SupportedProvider = 'SEPAY' | 'CASH';
type OnlineProvider = Exclude<SupportedProvider, 'CASH'>;
type ReturnStatusHint = PaymentStatus | 'SUCCESS_HINT' | null;
type RequestHeaders = Record<string, string | string[] | undefined>;
type InvoiceListStatus = 'ISSUED' | 'VOIDED' | 'ALL';

export interface ActorContext {
  role?: string;
  branchId?: string;
  userId?: string;
}

type PublicInvoiceTokenPayload = {
  invoiceId: string;
  exp: number;
};

const TERMINAL_PAYMENT_STATUSES = new Set<PaymentStatus>([
  PaymentStatus.PAID,
  PaymentStatus.FAILED,
  PaymentStatus.EXPIRED,
  PaymentStatus.CANCELLED,
]);

@Injectable()
export class PaymentService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PaymentService.name);
  private relayPullTimer: NodeJS.Timeout | null = null;
  private relayLastEventId = 0;

  constructor(
    private prisma: PrismaService,
    private kafka: KafkaService,
    private config: ConfigService,
  ) {}

  onModuleInit() {
    void this.startRelayPullerIfEnabled();
  }

  onModuleDestroy() {
    if (!this.relayPullTimer) return;
    clearInterval(this.relayPullTimer);
    this.relayPullTimer = null;
  }

  private get chatServiceUrl() {
    return this.config.get<string>('CHAT_SERVICE_URL', 'http://chat-service:3007/api/chats');
  }

  private get orderServiceUrl() {
    return this.config.get<string>('ORDER_SERVICE_URL', 'http://order-service:3001');
  }

  private get onlineQrImageUrl() {
    return this.config.get<string>(
      'ONLINE_PAYMENT_QR_URL',
      'https://img.vietqr.io/image/VCB-1026422235-qr_only.png',
    );
  }

  private get appBaseUrl() {
    return String(this.config.get<string>('APP_BASE_URL', 'https://localhost') || 'https://localhost').replace(
      /\/+$/,
      '',
    );
  }

  private get paymentReturnBaseUrl() {
    return `${this.appBaseUrl}/payment/return`;
  }

  private get sepayQueryUrl() {
    const explicit = String(this.config.get<string>('SEPAY_QUERY_URL', '') || '').trim();
    if (explicit) {
      return explicit;
    }
    return this.sepayDefaultQueryUrl;
  }

  private get invoicePublicSecret() {
    return String(
      this.config.get<string>('INVOICE_PUBLIC_SECRET', this.config.get<string>('JWT_SECRET', 'invoice-public-secret')) ||
        'invoice-public-secret',
    ).trim();
  }

  private get sepayEnv() {
    const raw = String(this.config.get<string>('SEPAY_ENV', 'production') || 'production')
      .trim()
      .toLowerCase();
    return raw === 'sandbox' ? 'sandbox' : 'production';
  }

  private get sepayDefaultQueryUrl() {
    if (this.sepayEnv === 'sandbox') {
      return 'https://pgapi-sandbox.sepay.vn';
    }
    return 'https://pgapi.sepay.vn';
  }

  private get onlinePaymentTimeoutMinutes() {
    const value = Number(this.config.get<string>('ONLINE_PAYMENT_TIMEOUT_MINUTES', '30'));
    if (!Number.isFinite(value) || value <= 0) {
      return 30;
    }
    return value;
  }

  private get commonWebhookSecret() {
    return String(this.config.get<string>('PAYMENT_WEBHOOK_SECRET', '') || '').trim();
  }

  private get onlineQrAccountName() {
    return String(this.config.get<string>('ONLINE_PAYMENT_QR_ACCOUNT_NAME', 'Coffee Shop') || 'Coffee Shop').trim();
  }

  private get onlineQrAccountNo() {
    return String(this.config.get<string>('ONLINE_PAYMENT_QR_ACCOUNT_NO', '1026422235') || '1026422235').trim();
  }

  private get onlineQrBankCode() {
    return String(this.config.get<string>('ONLINE_PAYMENT_QR_BANK_CODE', 'VCB') || 'VCB').trim().toUpperCase();
  }

  private get onlineQrBankName() {
    return String(this.config.get<string>('ONLINE_PAYMENT_QR_BANK_NAME', '') || '').trim();
  }

  private get sepayIpnAuthType() {
    const raw = String(this.config.get<string>('SEPAY_IPN_AUTH_TYPE', 'either') || 'either')
      .trim()
      .toLowerCase();
    if (raw === 'none' || raw === 'apikey' || raw === 'secret' || raw === 'either') {
      return raw;
    }
    return 'either';
  }

  private get relaySharedSecret() {
    return String(this.config.get<string>('SEPAY_RELAY_SHARED_SECRET', '') || '').trim();
  }

  private get relayBufferSize() {
    const value = Number(this.config.get<string>('SEPAY_RELAY_BUFFER_SIZE', '1000'));
    if (!Number.isFinite(value) || value <= 0) return 1000;
    return Math.min(Math.trunc(value), 10000);
  }

  private get relaySourceUrl() {
    return String(this.config.get<string>('SEPAY_RELAY_SOURCE_URL', '') || '').trim();
  }

  private get relayPullEnabled() {
    return String(this.config.get<string>('SEPAY_RELAY_PULL_ENABLED', 'false') || 'false').trim().toLowerCase() === 'true';
  }

  private get relayPullIntervalMs() {
    const value = Number(this.config.get<string>('SEPAY_RELAY_PULL_INTERVAL_MS', '3000'));
    if (!Number.isFinite(value) || value < 1000) return 3000;
    return Math.min(Math.trunc(value), 60000);
  }

  private get relayConsumerId() {
    return String(this.config.get<string>('SEPAY_RELAY_CONSUMER_ID', 'local-dev') || 'local-dev').trim();
  }

  private async fetchWithRetry(
    url: string,
    init?: RequestInit,
    options?: { attempts?: number; retryDelayMs?: number; retryOnStatuses?: number[] },
  ) {
    const attempts = Math.max(options?.attempts || 3, 1);
    const retryDelayMs = Math.max(options?.retryDelayMs || 250, 0);
    const retryOnStatuses = options?.retryOnStatuses || [429, 500, 502, 503, 504];
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const response = await fetch(url, init);
        if (attempt < attempts && retryOnStatuses.includes(response.status)) {
          this.logger.warn(`Retry ${attempt}/${attempts - 1} for ${url} after status ${response.status}`);
          await this.sleep(retryDelayMs * attempt);
          continue;
        }
        return response;
      } catch (error) {
        lastError = error as Error;
        if (attempt >= attempts) {
          throw error;
        }
        this.logger.warn(`Retry ${attempt}/${attempts - 1} for ${url} after network error: ${lastError.message}`);
        await this.sleep(retryDelayMs * attempt);
      }
    }

    throw lastError || new Error(`Request failed: ${url}`);
  }

  private async sleep(ms: number) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private normalizeProvider(provider: string): SupportedProvider {
    const normalized = String(provider || '').toUpperCase();
    if (!['SEPAY', 'CASH'].includes(normalized)) {
      throw new BadRequestException(`Unsupported provider: ${provider}`);
    }
    return normalized as SupportedProvider;
  }

  private ensureOnlineProvider(provider: SupportedProvider): OnlineProvider {
    if (provider === 'CASH') {
      throw new BadRequestException('CASH does not support online webhook/return flow');
    }
    return provider;
  }

  private normalizePaymentStatus(raw: unknown): PaymentStatus | null {
    const normalized = String(raw || '').trim().toUpperCase();
    if (!normalized) {
      return null;
    }

    const aliases: Record<string, PaymentStatus> = {
      PENDING: PaymentStatus.WAITING_TRANSFER,
      WAITING: PaymentStatus.WAITING_TRANSFER,
      WAITING_TRANSFER: PaymentStatus.WAITING_TRANSFER,
      WAITING_CASH: PaymentStatus.WAITING_CASH,
      PROCESSING: PaymentStatus.WAITING_TRANSFER,
      IN_PROGRESS: PaymentStatus.WAITING_TRANSFER,
      PAID: PaymentStatus.PAID,
      SUCCESS: PaymentStatus.PAID,
      COMPLETED: PaymentStatus.PAID,
      DONE: PaymentStatus.PAID,
      SETTLED: PaymentStatus.PAID,
      FAILED: PaymentStatus.FAILED,
      FAIL: PaymentStatus.FAILED,
      ERROR: PaymentStatus.FAILED,
      DECLINED: PaymentStatus.FAILED,
      REJECTED: PaymentStatus.FAILED,
      EXPIRED: PaymentStatus.EXPIRED,
      TIMEOUT: PaymentStatus.EXPIRED,
      TIMED_OUT: PaymentStatus.EXPIRED,
      CANCELLED: PaymentStatus.CANCELLED,
      CANCELED: PaymentStatus.CANCELLED,
      USER_CANCELLED: PaymentStatus.CANCELLED,
      USER_CANCELED: PaymentStatus.CANCELLED,
      ABORTED: PaymentStatus.CANCELLED,
    };

    return aliases[normalized] || null;
  }

  private mapReturnCodeToStatusHint(resultCode?: string | null): ReturnStatusHint {
    const code = String(resultCode || '').trim().toUpperCase();
    if (!code) {
      return null;
    }

    const successCodes = new Set(['0', '00', 'SUCCESS', 'PAID', 'APPROVED']);
    if (successCodes.has(code)) {
      return 'SUCCESS_HINT';
    }

    const cancelledCodes = new Set(['CANCEL', 'CANCELED', 'CANCELLED', 'ABORTED', 'USER_CANCELLED', 'USER_CANCELED']);
    if (cancelledCodes.has(code)) {
      return PaymentStatus.CANCELLED;
    }

    const expiredCodes = new Set(['EXPIRED', 'TIMEOUT', 'TIMED_OUT']);
    if (expiredCodes.has(code)) {
      return PaymentStatus.EXPIRED;
    }

    const failedCodes = new Set(['FAIL', 'FAILED', 'ERROR', 'DECLINED', 'REJECTED']);
    if (failedCodes.has(code)) {
      return PaymentStatus.FAILED;
    }

    return null;
  }

  private getProviderWebhookSecret(provider: OnlineProvider) {
    const providerKey = `${provider}_WEBHOOK_SECRET`;
    const providerSecret = String(this.config.get<string>(providerKey, '') || '').trim();
    return providerSecret || this.commonWebhookSecret;
  }

  private stripSignaturePrefix(signature: string) {
    const value = String(signature || '').trim();
    if (value.startsWith('sha256=')) {
      return value.slice('sha256='.length);
    }
    return value;
  }

  private safeCompare(left: string, right: string) {
    const l = Buffer.from(left, 'utf8');
    const r = Buffer.from(right, 'utf8');
    if (l.length !== r.length) {
      return false;
    }
    return timingSafeEqual(l, r);
  }

  private verifyIncomingWebhookSignature(provider: OnlineProvider, webhookDto: WebhookDto) {
    const secret = this.getProviderWebhookSecret(provider);
    if (!secret) {
      return;
    }

    const receivedSignature = this.stripSignaturePrefix(String(webhookDto.signature || ''));
    if (!receivedSignature) {
      throw new BadRequestException(`Missing webhook signature for ${provider}`);
    }

    const rawPayload =
      typeof webhookDto.rawData === 'string'
        ? webhookDto.rawData
        : JSON.stringify(
            webhookDto.rawData || {
              orderId: webhookDto.orderId,
              transactionId: webhookDto.transactionId,
              status: webhookDto.status,
              provider: webhookDto.provider,
            },
          );

    const expected = createHmac('sha256', secret).update(rawPayload).digest('hex');
    if (!this.safeCompare(expected, receivedSignature)) {
      throw new BadRequestException(`Invalid webhook signature for ${provider}`);
    }
  }

  private getHeaderValue(headers: RequestHeaders | undefined, key: string) {
    if (!headers) return '';
    const lowerKey = key.toLowerCase();
    const entry = Object.entries(headers).find(([k]) => k.toLowerCase() === lowerKey)?.[1];
    if (Array.isArray(entry)) return String(entry[0] || '').trim();
    return String(entry || '').trim();
  }

  private sanitizeHeaders(headers?: RequestHeaders) {
    const sanitized: Record<string, string> = {};
    if (!headers) return sanitized;
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined || value === null) continue;
      const normalized = Array.isArray(value) ? String(value[0] || '').trim() : String(value).trim();
      if (!normalized) continue;
      sanitized[String(key).toLowerCase()] = normalized;
    }
    return sanitized;
  }

  private canBypassSepayAuth(headers?: RequestHeaders) {
    const marker = this.getHeaderValue(headers, 'x-relay-internal');
    const token = this.getHeaderValue(headers, 'x-relay-token');
    const shared = this.relaySharedSecret;
    return marker === '1' && !!shared && this.safeCompare(token, shared);
  }

  /** Both relay endpoints are refused unless SEPAY_RELAY_SHARED_SECRET is set and sent. */
  private assertRelayToken(headers?: RequestHeaders) {
    const shared = this.relaySharedSecret;
    if (!shared) {
      throw new ForbiddenException('SePay relay is not configured');
    }
    if (!this.safeCompare(this.getHeaderValue(headers, 'x-relay-token'), shared)) {
      throw new ForbiddenException('Invalid relay token');
    }
  }

  /** Credentials must not be stored with relay events or handed to whoever pulls them. */
  private withoutCredentialHeaders(headers?: RequestHeaders): RequestHeaders {
    const blocked = new Set(['authorization', 'x-secret-key', 'x-relay-token', 'x-relay-internal', 'cookie']);
    return Object.fromEntries(
      Object.entries(headers || {}).filter(([key]) => !blocked.has(String(key).toLowerCase())),
    ) as RequestHeaders;
  }

  private verifySepayWebhookAuth(headers?: RequestHeaders) {
    if (this.canBypassSepayAuth(headers)) {
      return;
    }
    this.logger.log(`SePay IPN auth mode: ${this.sepayIpnAuthType}`);
    if (this.sepayIpnAuthType === 'none') {
      return;
    }

    const expectedApiKey = String(this.config.get<string>('SEPAY_IPN_API_KEY', '') || '').trim();
    const expectedSecretKey =
      String(this.config.get<string>('SEPAY_WEBHOOK_SECRET', '') || '').trim() ||
      String(this.config.get<string>('SEPAY_SECRET_KEY', '') || '').trim() ||
      this.commonWebhookSecret;

    const authHeader = this.getHeaderValue(headers, 'authorization');
    const secretHeader = this.getHeaderValue(headers, 'x-secret-key');

    // Constant-time comparisons so the key cannot be recovered by timing the responses.
    // The "Apikey" scheme name stays case-insensitive; the key itself is compared exactly.
    const apiKeyMatch = /^apikey\s+(.+)$/i.exec(authHeader);
    const isApiKeyMatch = expectedApiKey && apiKeyMatch
      ? this.safeCompare(apiKeyMatch[1].trim(), expectedApiKey)
      : false;
    const isSecretMatch = expectedSecretKey ? this.safeCompare(secretHeader, expectedSecretKey) : false;

    if (this.sepayIpnAuthType === 'apikey') {
      if (!expectedApiKey || !isApiKeyMatch) {
        throw new BadRequestException('Invalid SePay webhook API key');
      }
      return;
    }

    if (this.sepayIpnAuthType === 'secret') {
      if (!expectedSecretKey || !isSecretMatch) {
        throw new BadRequestException('Invalid SePay webhook secret key');
      }
      return;
    }

    if (!expectedApiKey && !expectedSecretKey) {
      // Without any key every IPN would be accepted, i.e. anyone could mark orders paid.
      // Refuse instead; SEPAY_IPN_AUTH_TYPE=none is the explicit opt-out for local testing.
      throw new BadRequestException('SePay webhook authentication is not configured');
    }

    if (!isApiKeyMatch && !isSecretMatch) {
      throw new BadRequestException('Invalid SePay webhook authentication');
    }
  }

  private async pushRelayEvent(payload: Record<string, any>, headers?: RequestHeaders) {
    const created = await this.prisma.paymentRelayEvent.create({
      data: {
        payload,
        headers: this.sanitizeHeaders(headers),
      },
    });

    const keep = this.relayBufferSize;
    const oldestKept = await this.prisma.paymentRelayEvent.findFirst({
      orderBy: { id: 'desc' },
      skip: Math.max(keep - 1, 0),
      select: { id: true },
    });
    if (oldestKept?.id) {
      await this.prisma.paymentRelayEvent.deleteMany({
        where: { id: { lt: oldestKept.id } },
      });
    }

    return {
      id: created.id,
      createdAt: created.createdAt.toISOString(),
    };
  }

  private async pullRelayEvents(sinceId: number, limit: number) {
    const safeSinceId = Number.isFinite(sinceId) ? Math.max(0, Math.trunc(sinceId)) : 0;
    const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 200) : 50;
    const rows = await this.prisma.paymentRelayEvent.findMany({
      where: { id: { gt: safeSinceId } },
      orderBy: { id: 'asc' },
      take: safeLimit,
    });
    return rows.map((row) => ({
      id: row.id,
      createdAt: row.createdAt.toISOString(),
      payload: (row.payload && typeof row.payload === 'object' ? row.payload : {}) as Record<string, any>,
      headers: (row.headers && typeof row.headers === 'object' ? row.headers : {}) as Record<string, string>,
    }));
  }

  private async startRelayPullerIfEnabled() {
    if (!this.relayPullEnabled || !this.relaySourceUrl) {
      return;
    }

    this.logger.log(`SePay relay puller enabled: source=${this.relaySourceUrl}, consumer=${this.relayConsumerId}`);

    const runOnce = async () => {
      const url = new URL(this.relaySourceUrl);
      url.searchParams.set('sinceId', String(this.relayLastEventId));
      url.searchParams.set('limit', '50');
      url.searchParams.set('consumer', this.relayConsumerId);

      const headers: Record<string, string> = {};
      if (this.relaySharedSecret) {
        headers['x-relay-token'] = this.relaySharedSecret;
      }

      try {
        const response = await this.fetchWithRetry(
          url.toString(),
          {
            method: 'GET',
            headers,
          },
          { attempts: 2, retryDelayMs: 200 },
        );
        if (!response.ok) {
          this.logger.warn(`Relay pull failed: ${response.status}`);
          return;
        }

        const body = (await response.json()) as {
          events?: Array<{ id?: number; payload?: Record<string, any>; headers?: Record<string, string> }>;
        };
        const events = Array.isArray(body?.events) ? body.events : [];
        for (const event of events) {
          const eventId = Number(event?.id || 0);
          if (!Number.isFinite(eventId) || eventId <= this.relayLastEventId) continue;
          try {
            await this.handleWebhook(event?.payload || {}, {
              ...(event?.headers || {}),
              'x-relay-internal': '1',
              ...(this.relaySharedSecret ? { 'x-relay-token': this.relaySharedSecret } : {}),
            });
            this.relayLastEventId = eventId;
          } catch (error) {
            this.logger.warn(`Relay event ${eventId} processing failed: ${(error as Error).message}`);
          }
        }
      } catch (error) {
        this.logger.warn(`Relay pull error: ${(error as Error).message}`);
      }
    };

    await runOnce();
    this.relayPullTimer = setInterval(() => {
      void runOnce();
    }, this.relayPullIntervalMs);
  }

  private extractOrderHintsFromText(raw: string) {
    const text = String(raw || '').trim();
    if (!text) return [];

    const matches = new Set<string>();
    const patterns = [
      /\bPAY\s+([A-Z0-9_-]{6,64})\b/gi,
      /\bORDER[_\s:-]*([A-Z0-9_-]{6,64})\b/gi,
      /\bINV[_\s:-]*([A-Z0-9_-]{6,64})\b/gi,
      /\b([a-z0-9]{20,64})\b/gi,
    ];

    for (const pattern of patterns) {
      let result: RegExpExecArray | null;
      do {
        result = pattern.exec(text);
        if (result?.[1]) {
          matches.add(String(result[1]).trim());
        }
      } while (result);
    }

    return Array.from(matches);
  }

  private normalizeTransferMatchText(raw: string) {
    return String(raw || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
  }

  private matchesTransferContent(rawText: string, transferContent?: string | null) {
    const transfer = String(transferContent || '').trim();
    if (!transfer) return false;
    const normalizedText = this.normalizeTransferMatchText(rawText);
    const normalizedTransfer = this.normalizeTransferMatchText(transfer);
    return normalizedTransfer.length > 0 && normalizedText.includes(normalizedTransfer);
  }

  private async resolvePaymentFromSepayPayload(payload: Record<string, any>) {
    const code = String(payload.code || payload.payment_code || '').trim();
    const content = String(payload.content || '').trim();
    const description = String(payload.description || '').trim();
    const transactionId = String(payload.id || payload.transaction_id || '').trim();
    const mergedText = [code, content, description].filter(Boolean).join(' ');

    const orderHints = new Set<string>();
    if (code) orderHints.add(code);
    for (const hint of this.extractOrderHintsFromText(mergedText)) {
      orderHints.add(hint);
    }

    for (const orderId of orderHints) {
      const payment = await this.prisma.payment.findUnique({ where: { orderId } });
      if (payment) return payment;
    }

    if (transactionId) {
      const payment = await this.prisma.payment.findFirst({
        where: { transactionId },
        orderBy: { createdAt: 'desc' },
      });
      if (payment) return payment;
    }

    const recentPending = await this.prisma.payment.findMany({
      where: {
        provider: 'SEPAY',
        status: { in: [PaymentStatus.WAITING_TRANSFER, PaymentStatus.PENDING] },
      },
      orderBy: { createdAt: 'desc' },
      take: 300,
    });

    const normalizedContent = content.toLowerCase();
    const byTransferContent = recentPending.find((item) => {
      const transfer = String(item.transferContent || '').trim().toLowerCase();
      return transfer && normalizedContent.includes(transfer);
    });
    if (byTransferContent) return byTransferContent;

    const byFuzzyTransferContent = recentPending.find((item) => this.matchesTransferContent(mergedText, item.transferContent));
    return byFuzzyTransferContent || null;
  }

  private normalizeSepayWebhookStatus(payload: Record<string, any>) {
    const transferType = String(payload.transferType || payload.transfer_type || '').toLowerCase();
    if (transferType === 'in' || transferType === 'credit') {
      return PaymentStatus.PAID;
    }
    if (transferType === 'out' || transferType === 'debit') {
      return PaymentStatus.CANCELLED;
    }
    return null;
  }

  private isPaymentTerminal(status: PaymentStatus) {
    return TERMINAL_PAYMENT_STATUSES.has(status);
  }

  private getPaymentExpiryDate(payment: any): Date {
    const metadata =
      payment.metadata && typeof payment.metadata === 'object' && !Array.isArray(payment.metadata)
        ? (payment.metadata as Record<string, any>)
        : {};

    const expiresAtRaw = metadata.expiresAt ? new Date(String(metadata.expiresAt)) : null;
    if (expiresAtRaw && !Number.isNaN(expiresAtRaw.getTime())) {
      return expiresAtRaw;
    }

    const fallback = new Date(payment.createdAt);
    fallback.setMinutes(fallback.getMinutes() + this.onlinePaymentTimeoutMinutes);
    return fallback;
  }

  private buildFrontendReturnUrl(provider: 'SEPAY', payload: { orderId: string; transactionId: string; resultCode?: string; message?: string }) {
    const url = new URL(this.paymentReturnBaseUrl);
    url.searchParams.set('provider', provider);
    url.searchParams.set('orderId', payload.orderId);
    url.searchParams.set('transactionId', payload.transactionId);

    if (payload.resultCode) {
      url.searchParams.set('resultCode', payload.resultCode);
    }
    if (payload.message) {
      url.searchParams.set('message', payload.message);
    }

    return url.toString();
  }

  getOnlineQr(options?: { amount?: number; transferContent?: string }) {
    let qrImageUrl = String(this.onlineQrImageUrl || '').trim();
    const amount = Number(options?.amount || 0);
    const transferContent = String(options?.transferContent || '').trim();
    const sepayBank = this.onlineQrBankName || this.onlineQrBankCode;

    if (this.onlineQrAccountNo && sepayBank) {
      const url = new URL('https://qr.sepay.vn/img');
      url.searchParams.set('acc', this.onlineQrAccountNo);
      url.searchParams.set('bank', sepayBank);
      if (Number.isFinite(amount) && amount > 0) {
        url.searchParams.set('amount', String(Math.round(amount)));
      }
      if (transferContent) {
        url.searchParams.set('des', transferContent);
      }
      qrImageUrl = url.toString();
    }

    return {
      provider: 'SEPAY',
      qrImageUrl,
      htmlTag: `<img src='${qrImageUrl}'/>`,
      accountName: this.onlineQrAccountName,
      accountNo: this.onlineQrAccountNo,
      bankCode: this.onlineQrBankCode,
    };
  }

  private buildResponse(payment: any) {
    const metadata =
      payment.metadata && typeof payment.metadata === 'object' && !Array.isArray(payment.metadata)
        ? payment.metadata
        : {};
    const branchId = String((metadata as any).branchId || '').trim() || null;
    const paidBy =
      String((metadata as any).confirmedBy || '').trim() ||
      String((metadata as any).customerName || '').trim() ||
      String((metadata as any).payerName || '').trim() ||
      null;
    return {
      paymentId: payment.id,
      orderId: payment.orderId,
      tableId: payment.tableId,
      branchId,
      amount: Number(payment.amount),
      status: payment.status,
      provider: payment.provider,
      transactionId: payment.transactionId,
      transferContent: payment.transferContent,
      paymentUrl: (metadata as any).paymentUrl || null,
      vietQr: (metadata as any).vietQr || null,
      amountReceived: (metadata as any).amountReceived ?? null,
      changeDue: (metadata as any).changeDue ?? null,
      underpaid: payment.status !== 'PAID' && (metadata as any).underpaid === true,
      amountShortfall: (metadata as any).amountShortfall ?? null,
      paidBy,
      customerName: (metadata as any).customerName ?? null,
      expiresAt: (metadata as any).expiresAt ?? null,
      paidAt: payment.paidAt,
      createdAt: payment.createdAt,
      updatedAt: payment.updatedAt,
    };
  }

  private async emitPaymentCompleted(payment: any) {
    await this.kafka.paymentCompleted({
      paymentId: payment.id,
      orderId: payment.orderId,
      amount: Number(payment.amount),
      status: payment.status,
    });
  }

  private async emitStaffPaymentSuccessNotification(payment: any, metadata?: Record<string, any>) {
    try {
      const branchId = String(metadata?.branchId || '').trim() || undefined;
      const tableId = String(payment?.tableId || '').trim() || undefined;
      const orderId = String(payment?.orderId || '').trim() || undefined;
      const amount = Number(payment?.amount || 0);
      const payload = {
        id: payment?.id ? `PAYMENT_SUCCESS:${payment.id}` : undefined,
        type: 'PAYMENT_SUCCESS',
        title: 'Thanh toán thành công',
        message: orderId
          ? `Đơn ${orderId} đã thanh toán ${amount.toLocaleString('vi-VN')}đ`
          : `Đã ghi nhận thanh toán ${amount.toLocaleString('vi-VN')}đ`,
        branchId,
        tableId,
        orderId,
        payload: {
          paymentId: payment?.id,
          amount,
          status: payment?.status,
          provider: payment?.provider,
        },
      };
      const response = await this.fetchWithRetry(`${this.chatServiceUrl}/staff-notifications`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const body = await response.text();
        this.logger.warn(`Cannot emit PAYMENT_SUCCESS notification: ${response.status} ${body}`);
      }
    } catch (error) {
      this.logger.warn(`Emit PAYMENT_SUCCESS notification failed: ${(error as Error).message}`);
    }
  }

  private async completeOrderAfterPaymentSuccess(payment: any, metadata?: Record<string, any>) {
    const orderId = String(payment?.orderId || '').trim();
    if (!orderId) return;

    try {
      const branchId = String(metadata?.branchId || '').trim();
      const response = await this.fetchWithRetry(
        `${this.orderServiceUrl}/api/orders/${encodeURIComponent(orderId)}/payment`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-actor-role': 'ADMIN',
            ...(branchId ? { 'x-actor-branch-id': branchId } : {}),
          },
          body: JSON.stringify({
            method: payment?.provider || 'SEPAY',
            amount: Number(payment?.amount || 0),
          }),
        },
        { attempts: 2 },
      );

      if (!response.ok) {
        const body = await response.text();
        if (response.status === 400 && body.includes('ORDER_ALREADY_PAID')) {
          return;
        }
        this.logger.warn(`Cannot complete paid order ${orderId}: ${response.status} ${body}`);
      }
    } catch (error) {
      this.logger.warn(`Complete paid order ${orderId} failed: ${(error as Error).message}`);
    }
  }

  private async sendChatPaymentMessage(tableId: string, content: string) {
    if (!tableId) return;

    try {
      const listRes = await this.fetchWithRetry(`${this.chatServiceUrl}?tableId=${encodeURIComponent(tableId)}`);
      if (!listRes.ok) {
        this.logger.warn(`Cannot load chats for table ${tableId}: ${listRes.status}`);
        return;
      }

      const chats = (await listRes.json()) as Array<{ id: string; status?: string }>;
      let chatId = chats.find((chat) => chat.status === 'OPEN')?.id || chats[0]?.id;

      if (!chatId) {
        const createRes = await this.fetchWithRetry(this.chatServiceUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tableId }),
        });
        if (!createRes.ok) {
          this.logger.warn(`Cannot create chat for table ${tableId}: ${createRes.status}`);
          return;
        }
        const created = (await createRes.json()) as { id?: string };
        chatId = created.id || '';
      }

      if (!chatId) return;

      const msgRes = await this.fetchWithRetry(`${this.chatServiceUrl}/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          senderType: 'STAFF',
          senderName: 'Payment Bot',
          content,
        }),
      });

      if (!msgRes.ok) {
        this.logger.warn(`Cannot send payment chat message for table ${tableId}: ${msgRes.status}`);
      }
    } catch (error) {
      this.logger.warn(`Chat notification failed for table ${tableId}: ${(error as Error).message}`);
    }
  }

  private toBase64Url(value: string) {
    return Buffer.from(value, 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
  }

  private fromBase64Url(value: string) {
    const normalized = String(value || '')
      .replace(/-/g, '+')
      .replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    return Buffer.from(padded, 'base64').toString('utf8');
  }

  private signInvoiceTokenPayload(payloadB64: string) {
    return createHmac('sha256', this.invoicePublicSecret)
      .update(payloadB64, 'utf8')
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
  }

  private buildPublicInvoiceToken(payload: PublicInvoiceTokenPayload) {
    const payloadB64 = this.toBase64Url(JSON.stringify(payload));
    const signature = this.signInvoiceTokenPayload(payloadB64);
    return `${payloadB64}.${signature}`;
  }

  private verifyPublicInvoiceToken(invoiceId: string, token: string) {
    const raw = String(token || '').trim();
    if (!raw.includes('.')) {
      throw new ForbiddenException('Invoice token không hợp lệ');
    }
    const [payloadB64, signature] = raw.split('.', 2);
    const expected = this.signInvoiceTokenPayload(payloadB64);
    if (!this.safeCompare(expected, signature || '')) {
      throw new ForbiddenException('Invoice token không hợp lệ');
    }

    let payload: PublicInvoiceTokenPayload | null = null;
    try {
      payload = JSON.parse(this.fromBase64Url(payloadB64)) as PublicInvoiceTokenPayload;
    } catch {
      throw new ForbiddenException('Invoice token không hợp lệ');
    }

    if (!payload?.invoiceId || payload.invoiceId !== invoiceId) {
      throw new ForbiddenException('Invoice token không hợp lệ');
    }
    const nowEpoch = Math.floor(Date.now() / 1000);
    if (!payload.exp || nowEpoch >= payload.exp) {
      throw new ForbiddenException('Invoice token đã hết hạn');
    }
  }

  private buildPublicInvoiceUrl(invoiceId: string, token: string) {
    const baseUrl = this.appBaseUrl.replace(/\/+$/, '');
    return `${baseUrl}/invoice/public/${encodeURIComponent(invoiceId)}?token=${encodeURIComponent(token)}`;
  }

  private enforceBranchAccess(actor: ActorContext, branchId: string) {
    const actorRole = String(actor.role || '').toUpperCase();
    const actorBranchId = String(actor.branchId || '').trim();
    if (actorRole === 'ADMIN') return;
    if (!actorBranchId || actorBranchId !== String(branchId || '').trim()) {
      throw new ForbiddenException('Không có quyền truy cập dữ liệu chi nhánh khác');
    }
  }

  private requireRoles(actor: ActorContext, allowedRoles: string[]) {
    const actorRole = String(actor.role || '').toUpperCase();
    if (!allowedRoles.includes(actorRole)) {
      throw new ForbiddenException('Insufficient permissions');
    }
  }

  private normalizeInvoiceListStatus(status?: string): InvoiceListStatus {
    const normalized = String(status || 'ALL').trim().toUpperCase();
    if (normalized === 'ISSUED' || normalized === 'VOIDED') return normalized;
    return 'ALL';
  }

  private async fetchOrderForInvoice(orderId: string) {
    const response = await this.fetchWithRetry(`${this.orderServiceUrl}/api/orders/${encodeURIComponent(orderId)}`);
    if (!response.ok) {
      throw new BadRequestException(`Không lấy được thông tin đơn hàng ${orderId}`);
    }
    return (await response.json()) as any;
  }

  private async nextInvoiceNumber(branchId: string, now: Date) {
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth() + 1;
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO invoice_sequence (id, branch_id, year, month, current_number)
       VALUES ($1, $2, $3, $4, 1)
       ON CONFLICT (branch_id, year, month) DO NOTHING`,
      `invseq_${Math.random().toString(36).slice(2, 14)}`,
      branchId,
      year,
      month,
    );

    const rows = await this.prisma.$queryRawUnsafe<Array<{ seq: number }>>(
      `UPDATE invoice_sequence
       SET current_number = current_number + 1
       WHERE branch_id = $1 AND year = $2 AND month = $3
       RETURNING current_number - 1 AS seq`,
      branchId,
      year,
      month,
    );
    const seq = Number(rows?.[0]?.seq || 1);
    const yyyymm = `${year}${String(month).padStart(2, '0')}`;
    return `HD-${yyyymm}-${String(seq).padStart(6, '0')}`;
  }

  private async getBranchTaxConfig(branchId: string) {
    const existing = await this.prisma.branchTaxConfig.findUnique({ where: { branchId } });
    if (existing) return existing;
    return this.prisma.branchTaxConfig.create({
      data: { branchId, taxRate: 0, isTaxInclusive: false },
    });
  }

  private to2(value: number) {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }

  private computeTaxAmounts(subtotal: number, discount: number, taxRate: number, isTaxInclusive: boolean) {
    const base = Math.max(subtotal - discount, 0);
    if (isTaxInclusive) {
      const taxAmount = taxRate > 0 ? base - base / (1 + taxRate / 100) : 0;
      return {
        taxAmount: this.to2(taxAmount),
        totalAmount: this.to2(base),
      };
    }
    const taxAmount = base * (taxRate / 100);
    return {
      taxAmount: this.to2(taxAmount),
      totalAmount: this.to2(base + taxAmount),
    };
  }

  private mapPaymentMethod(provider?: string) {
    const p = String(provider || '').toUpperCase();
    if (p === 'CASH') return 'CASH';
    if (p === 'SEPAY') return 'SEPAY';
    return 'SEPAY';
  }

  private escapePdfText(value: string) {
    return String(value || '')
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
  }

  private formatVnd(amount: number) {
    return `${Number(amount || 0).toLocaleString('vi-VN')}d`;
  }

  private padRight(value: string, width: number) {
    const raw = String(value || '');
    if (raw.length >= width) return raw.slice(0, width);
    return `${raw}${' '.repeat(width - raw.length)}`;
  }

  private padLeft(value: string, width: number) {
    const raw = String(value || '');
    if (raw.length >= width) return raw.slice(0, width);
    return `${' '.repeat(width - raw.length)}${raw}`;
  }

  private buildInvoiceItemLines(items: Array<{ name?: string; quantity?: number; unitPrice?: number; totalPrice?: number }>) {
    const lines: string[] = [];
    const normalized = Array.isArray(items) ? items : [];
    const header = `${this.padRight('Item', 22)} ${this.padLeft('Qty', 4)} ${this.padLeft('Price', 10)} ${this.padLeft('Total', 12)}`;
    lines.push(header);
    lines.push('-'.repeat(52));

    for (const item of normalized.slice(0, 20)) {
      const name = String(item?.name || 'Unknown item');
      const qty = Number(item?.quantity || 0);
      const unitPrice = Number(item?.unitPrice || 0);
      const totalPrice = Number(item?.totalPrice || unitPrice * qty);
      lines.push(
        `${this.padRight(name, 22)} ${this.padLeft(String(qty), 4)} ${this.padLeft(this.formatVnd(unitPrice), 10)} ${this.padLeft(this.formatVnd(totalPrice), 12)}`,
      );
    }
    if (normalized.length > 20) {
      lines.push(`... ${normalized.length - 20} items more`);
    }
    return lines;
  }

  private async downloadImageBuffer(url: string): Promise<Buffer | null> {
    const raw = String(url || '').trim();
    if (!raw) return null;
    try {
      const response = await this.fetchWithRetry(raw, { method: 'GET' }, { attempts: 2, retryDelayMs: 200 });
      if (!response.ok) return null;
      const arrayBuffer = await response.arrayBuffer();
      return Buffer.from(arrayBuffer);
    } catch {
      return null;
    }
  }

  private async buildMinimalInvoicePdf(invoice: any, format: 'a4' | 'thermal' = 'a4'): Promise<Buffer> {
    const isThermal = format === 'thermal';
    const thermalWidth = 226.77; // ~80mm
    const thermalHeight = 1200;
    const doc = new PDFDocument({
      size: isThermal ? [thermalWidth, thermalHeight] : 'A4',
      margin: isThermal ? 12 : 36,
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    const done = new Promise<Buffer>((resolve) => {
      doc.on('end', () => resolve(Buffer.concat(chunks)));
    });

    const issueDate = new Date(invoice.issueDate).toLocaleString('vi-VN');
    doc.fontSize(isThermal ? 12 : 20).text('COFFEE SHOP', { align: 'center' });
    doc.fontSize(isThermal ? 10 : 14).text('HOA DON BAN HANG', { align: 'center' });
    doc.moveDown(0.8);

    doc.fontSize(isThermal ? 8 : 11);
    doc.text(`So hoa don: ${invoice.invoiceNumber}`);
    doc.text(`Ngay: ${issueDate}`);
    doc.text(`Khach: ${invoice.customerName || 'Khach vang lai'}`);
    doc.text(`SDT: ${invoice.customerPhone || '-'}`);
    doc.text(`Thanh toan: ${invoice.paymentMethod}`);
    doc.text(`Trang thai: ${invoice.status || 'ISSUED'}`);
    doc.moveDown(0.8);

    doc.fontSize(isThermal ? 8 : 11).text('Chi tiet mon:', { underline: true });
    doc.moveDown(0.3);
    doc.fontSize(isThermal ? 7 : 10);
    const nameW = isThermal ? 14 : 26;
    const qtyW = isThermal ? 4 : 5;
    const priceW = isThermal ? 8 : 12;
    const totalW = isThermal ? 10 : 14;
    doc.text(this.padRight('Item', nameW) + this.padLeft('Qty', qtyW) + this.padLeft('Price', priceW) + this.padLeft('Total', totalW));
    doc.text('-'.repeat(isThermal ? 42 : 70));
    for (const item of Array.isArray(invoice?.items) ? invoice.items.slice(0, 60) : []) {
      const name = this.padRight(String(item?.name || 'Unknown'), nameW);
      const qty = this.padLeft(String(Number(item?.quantity || 0)), qtyW);
      const price = this.padLeft(this.formatVnd(Number(item?.unitPrice || 0)), priceW);
      const total = this.padLeft(this.formatVnd(Number(item?.totalPrice || 0)), totalW);
      doc.text(`${name}${qty}${price}${total}`);
    }
    doc.moveDown(0.8);

    doc.fontSize(isThermal ? 8 : 11);
    doc.text(`Tam tinh: ${this.formatVnd(Number(invoice.subtotal || 0))}`, { align: 'right' });
    doc.text(`Giam gia: ${this.formatVnd(Number(invoice.discount || 0))}`, { align: 'right' });
    doc.text(`Thue (${Number(invoice.taxRate || 0)}%): ${this.formatVnd(Number(invoice.taxAmount || 0))}`, { align: 'right' });
    doc.font('Helvetica-Bold').text(`Tong cong: ${this.formatVnd(Number(invoice.totalAmount || 0))}`, { align: 'right' });
    doc.font('Helvetica');

    if (invoice?.sepay?.transferContent || invoice?.sepay?.qrImageUrl) {
      doc.moveDown(0.8);
      doc.fontSize(isThermal ? 8 : 11).text('Thong tin SePay:', { underline: true });
      if (invoice?.sepay?.transferContent) {
        doc.fontSize(isThermal ? 7 : 10).text(`Noi dung CK: ${invoice.sepay.transferContent}`);
      }
      const qrImageBuffer = await this.downloadImageBuffer(String(invoice?.sepay?.qrImageUrl || ''));
      if (qrImageBuffer) {
        try {
          doc.moveDown(0.3);
          const qrSize = isThermal ? 95 : 140;
          doc.image(qrImageBuffer, { fit: [qrSize, qrSize], align: 'center' });
        } catch {
          doc.fontSize(isThermal ? 7 : 10).text(`QR URL: ${invoice.sepay.qrImageUrl || ''}`);
        }
      } else if (invoice?.sepay?.qrImageUrl) {
        doc.fontSize(isThermal ? 7 : 10).text(`QR URL: ${invoice.sepay.qrImageUrl}`);
      }
    }

    doc.moveDown(1.2);
    doc.fontSize(isThermal ? 8 : 10).text('Cam on quy khach!', { align: 'center' });

    if (String(invoice?.status || '').toUpperCase() === 'VOIDED') {
      const savedX = doc.x;
      const savedY = doc.y;
      doc.rotate(-25, { origin: [doc.page.width / 2, doc.page.height / 2] });
      doc.fontSize(isThermal ? 28 : 56).fillColor('#d11').opacity(0.15).text('VOIDED', 20, doc.page.height / 2 - 20, {
        width: doc.page.width - 40,
        align: 'center',
      });
      doc.opacity(1).fillColor('#000');
      doc.rotate(25, { origin: [doc.page.width / 2, doc.page.height / 2] });
      doc.x = savedX;
      doc.y = savedY;
    }

    if (isThermal) {
      // Compact layout for thermal printers: trim excessive bottom space.
      (doc as any).page.height = Math.max(doc.y + 24, 180);
    }

    doc.end();
    return done;
  }

  private async getPaymentSnapshot(paymentId?: string | null) {
    const id = String(paymentId || '').trim();
    if (!id) return null;
    const payment = await this.prisma.payment.findUnique({ where: { id } });
    if (!payment) return null;
    const metadata =
      payment.metadata && typeof payment.metadata === 'object' && !Array.isArray(payment.metadata)
        ? (payment.metadata as Record<string, any>)
        : {};
    const vietQr = metadata?.vietQr && typeof metadata.vietQr === 'object' ? (metadata.vietQr as Record<string, any>) : null;
    return {
      provider: String(payment.provider || '').toUpperCase(),
      transferContent: String((vietQr?.transferContent || payment.transferContent || '') ?? '').trim() || null,
      qrImageUrl: String((vietQr?.qrImageUrl || '') ?? '').trim() || null,
    };
  }

  async ensureInvoiceForPayment(payment: any, createdBy?: string) {
    const existing = await this.prisma.invoice.findUnique({ where: { orderId: payment.orderId } });
    if (existing) return existing;

    const order = await this.fetchOrderForInvoice(payment.orderId);
    const branchId = String(order?.branchId || payment?.metadata?.branchId || '').trim();
    if (!branchId) {
      throw new BadRequestException(`Thiếu branchId để tạo hóa đơn cho order ${payment.orderId}`);
    }

    const subtotal = Number(order?.subtotalAmount || 0);
    const discount = Number(order?.discountAmount || 0);
    const taxConfig = await this.getBranchTaxConfig(branchId);
    const taxRate = Number(taxConfig.taxRate || 0);
    const { taxAmount, totalAmount } = this.computeTaxAmounts(
      subtotal,
      discount,
      taxRate,
      Boolean(taxConfig.isTaxInclusive),
    );

    const now = new Date();
    const invoiceNumber = await this.nextInvoiceNumber(branchId, now);
    const created = await this.prisma.invoice.create({
      data: {
        branchId,
        orderId: payment.orderId,
        invoiceNumber,
        issueDate: now,
        customerName: order?.customerName || null,
        customerPhone: order?.customerPhone || null,
        subtotal,
        discount,
        taxRate,
        taxAmount,
        totalAmount,
        paymentMethod: this.mapPaymentMethod(payment.provider),
        paymentTransactionId: payment.id,
        createdBy: createdBy || null,
      },
    });
    return created;
  }

  async listInvoices(
    branchId: string,
    query: { start_date?: string; end_date?: string; status?: string; page?: number; limit?: number },
    actor: ActorContext,
  ) {
    this.requireRoles(actor, ['ADMIN', 'MANAGER', 'WAITER']);
    this.enforceBranchAccess(actor, branchId);
    const status = this.normalizeInvoiceListStatus(query.status);
    const page = Number.isFinite(query.page) ? Math.max(1, Math.floor(Number(query.page))) : 1;
    const limit = Number.isFinite(query.limit) ? Math.min(100, Math.max(1, Math.floor(Number(query.limit)))) : 20;
    const skip = (page - 1) * limit;

    const where: any = { branchId };
    if (status !== 'ALL') where.status = status;
    if (query.start_date || query.end_date) {
      where.issueDate = {};
      if (query.start_date) where.issueDate.gte = new Date(`${query.start_date}T00:00:00.000Z`);
      if (query.end_date) where.issueDate.lte = new Date(`${query.end_date}T23:59:59.999Z`);
    }

    const [rows, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        orderBy: { issueDate: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.invoice.count({ where }),
    ]);

    return {
      data: rows.map((row) => ({
        id: row.id,
        invoiceNumber: row.invoiceNumber,
        issueDate: row.issueDate,
        customerName: row.customerName,
        subtotal: Number(row.subtotal),
        discount: Number(row.discount),
        taxRate: Number(row.taxRate),
        taxAmount: Number(row.taxAmount),
        totalAmount: Number(row.totalAmount),
        paymentMethod: row.paymentMethod,
        status: row.status,
        pdfUrl: row.pdfUrl,
      })),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getInvoiceDetail(invoiceId: string, actor: ActorContext) {
    this.requireRoles(actor, ['ADMIN', 'MANAGER', 'WAITER']);
    const invoice = await this.prisma.invoice.findUnique({ where: { id: invoiceId } });
    if (!invoice) throw new NotFoundException('Invoice not found');
    this.enforceBranchAccess(actor, invoice.branchId);
    const order = await this.fetchOrderForInvoice(invoice.orderId);
    const payment = await this.getPaymentSnapshot(invoice.paymentTransactionId);
    return {
      id: invoice.id,
      branchId: invoice.branchId,
      branchName: null,
      invoiceNumber: invoice.invoiceNumber,
      issueDate: invoice.issueDate,
      orderId: invoice.orderId,
      customerName: invoice.customerName,
      customerPhone: invoice.customerPhone,
      items: (order?.orderItems || []).map((item: any) => ({
        name: item.menuItemName || item.name || item.menuItemId,
        quantity: Number(item.quantity || 0),
        unitPrice: Number(item.price || 0),
        totalPrice: Number(item.price || 0) * Number(item.quantity || 0),
      })),
      subtotal: Number(invoice.subtotal),
      discount: Number(invoice.discount),
      taxRate: Number(invoice.taxRate),
      taxAmount: Number(invoice.taxAmount),
      totalAmount: Number(invoice.totalAmount),
      paymentMethod: invoice.paymentMethod,
      ...(payment?.provider === 'SEPAY'
        ? {
            sepay: {
              transferContent: payment.transferContent,
              qrImageUrl: payment.qrImageUrl,
            },
          }
        : {}),
      status: invoice.status,
      pdfUrl: invoice.pdfUrl,
      voidReason: invoice.voidReason,
      voidedAt: invoice.voidedAt,
    };
  }

  async getPublicInvoiceLinkByOrder(orderId: string) {
    const invoice = await this.prisma.invoice.findUnique({ where: { orderId: String(orderId || '').trim() } });
    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }
    const expiresAt = Math.floor(Date.now() / 1000) + 60 * 60 * 24;
    const token = this.buildPublicInvoiceToken({ invoiceId: invoice.id, exp: expiresAt });
    return {
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      url: this.buildPublicInvoiceUrl(invoice.id, token),
      token,
      expiresAt: new Date(expiresAt * 1000).toISOString(),
    };
  }

  async getPublicInvoiceDetail(invoiceId: string, token: string) {
    this.verifyPublicInvoiceToken(invoiceId, token);
    const invoice = await this.prisma.invoice.findUnique({ where: { id: invoiceId } });
    if (!invoice) throw new NotFoundException('Invoice not found');
    const order = await this.fetchOrderForInvoice(invoice.orderId);
    const payment = await this.getPaymentSnapshot(invoice.paymentTransactionId);
    return {
      id: invoice.id,
      branchId: invoice.branchId,
      invoiceNumber: invoice.invoiceNumber,
      issueDate: invoice.issueDate,
      orderId: invoice.orderId,
      customerName: invoice.customerName,
      customerPhone: invoice.customerPhone,
      items: (order?.orderItems || []).map((item: any) => ({
        name: item.menuItemName || item.name || item.menuItemId,
        quantity: Number(item.quantity || 0),
        unitPrice: Number(item.price || 0),
        totalPrice: Number(item.price || 0) * Number(item.quantity || 0),
      })),
      subtotal: Number(invoice.subtotal),
      discount: Number(invoice.discount),
      taxRate: Number(invoice.taxRate),
      taxAmount: Number(invoice.taxAmount),
      totalAmount: Number(invoice.totalAmount),
      paymentMethod: invoice.paymentMethod,
      ...(payment?.provider === 'SEPAY'
        ? {
            sepay: {
              transferContent: payment.transferContent,
              qrImageUrl: payment.qrImageUrl,
            },
          }
        : {}),
      status: invoice.status,
      pdfUrl: invoice.pdfUrl,
      voidReason: invoice.voidReason,
      voidedAt: invoice.voidedAt,
    };
  }

  async getPublicInvoicePdf(invoiceId: string, token: string, format: 'a4' | 'thermal' = 'a4') {
    const detail = await this.getPublicInvoiceDetail(invoiceId, token);
    return await this.buildMinimalInvoicePdf(detail, format);
  }

  async getInvoicePdf(invoiceId: string, actor: ActorContext, format: 'a4' | 'thermal' = 'a4') {
    const detail = await this.getInvoiceDetail(invoiceId, actor);
    return await this.buildMinimalInvoicePdf(detail, format);
  }

  async voidInvoice(invoiceId: string, reason: string, actor: ActorContext) {
    this.requireRoles(actor, ['ADMIN', 'MANAGER']);
    const invoice = await this.prisma.invoice.findUnique({ where: { id: invoiceId } });
    if (!invoice) throw new NotFoundException('Invoice not found');
    this.enforceBranchAccess(actor, invoice.branchId);
    if (invoice.status === InvoiceStatus.VOIDED) {
      throw new BadRequestException('Invoice already voided');
    }
    const trimmedReason = String(reason || '').trim();
    if (!trimmedReason) throw new BadRequestException('Void reason is required');
    const updated = await this.prisma.invoice.update({
      where: { id: invoiceId },
      data: {
        status: InvoiceStatus.VOIDED,
        voidReason: trimmedReason,
        voidedAt: new Date(),
      },
    });
    return {
      success: true,
      message: 'Invoice voided successfully',
      invoice: {
        id: updated.id,
        status: updated.status,
        voidReason: updated.voidReason,
        voidedAt: updated.voidedAt,
      },
    };
  }

  async regenerateInvoice(orderId: string, actor: ActorContext) {
    this.requireRoles(actor, ['ADMIN']);
    const payment = await this.prisma.payment.findUnique({ where: { orderId } });
    if (!payment) throw new NotFoundException('Payment not found for order');
    if (payment.status !== PaymentStatus.PAID) {
      throw new BadRequestException('Order payment is not completed');
    }
    const existing = await this.prisma.invoice.findUnique({ where: { orderId } });
    if (existing) return existing;
    return this.ensureInvoiceForPayment(payment, actor.userId || 'system');
  }

  private async updatePaymentStatus(
    paymentId: string,
    status: PaymentStatus,
    transactionId?: string,
    metadataPatch?: Record<string, any>,
  ) {
    const current = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    if (!current) {
      throw new NotFoundException(`Payment ${paymentId} not found`);
    }

    let targetStatus = status;
    if (current.status === PaymentStatus.PAID && status !== PaymentStatus.PAID) {
      targetStatus = PaymentStatus.PAID;
    }

    const hasMetadataPatch = !!(metadataPatch && Object.keys(metadataPatch).length > 0);
    const nextMetadata = hasMetadataPatch
      ? {
          ...((current.metadata && typeof current.metadata === 'object' ? current.metadata : {}) as Record<string, any>),
          ...metadataPatch,
        }
      : current.metadata;

    const statusChanged = current.status !== targetStatus;
    const transactionChanged = !!transactionId && transactionId !== current.transactionId;
    const shouldUpdate = statusChanged || transactionChanged || hasMetadataPatch;
    if (!shouldUpdate) {
      return current;
    }

    const data: Record<string, any> = {
      ...(statusChanged ? { status: targetStatus } : {}),
      ...(transactionChanged ? { transactionId } : {}),
      ...(statusChanged && targetStatus === PaymentStatus.PAID ? { paidAt: new Date() } : {}),
      ...(hasMetadataPatch ? { metadata: nextMetadata } : {}),
    };

    const updated = await this.prisma.payment.update({
      where: { id: paymentId },
      data,
    });

    if (statusChanged && targetStatus === PaymentStatus.PAID) {
      const mergedMetadata = (nextMetadata && typeof nextMetadata === 'object' ? nextMetadata : {}) as Record<string, any>;
      await this.emitPaymentCompleted(updated);
      await this.completeOrderAfterPaymentSuccess(updated, mergedMetadata);
      await this.emitStaffPaymentSuccessNotification(updated, mergedMetadata);
      try {
        await this.ensureInvoiceForPayment(updated, String((nextMetadata as any)?.confirmedBy || 'system'));
      } catch (error) {
        this.logger.warn(`Auto invoice generation failed for order ${updated.orderId}: ${(error as Error).message}`);
      }
    }

    return updated;
  }

  private buildOnlinePaymentMetadata(baseMetadata: Record<string, any>) {
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + this.onlinePaymentTimeoutMinutes);
    return {
      ...baseMetadata,
      expiresAt: expiresAt.toISOString(),
    };
  }

  private async verifyOnlinePaymentRecord(
    payment: any,
    transactionIdHint?: string,
    source: 'manual' | 'return' = 'manual',
    extraMetadata?: Record<string, any>,
  ) {
    if (payment.provider === 'CASH') {
      throw new BadRequestException('CASH payment must be confirmed via confirm-cash endpoint');
    }

    const currentStatus = payment.status as PaymentStatus;
    if (this.isPaymentTerminal(currentStatus)) {
      if (extraMetadata && Object.keys(extraMetadata).length > 0) {
        return this.updatePaymentStatus(payment.id, currentStatus, transactionIdHint || payment.transactionId || undefined, {
          ...extraMetadata,
          lastVerificationAt: new Date().toISOString(),
        });
      }
      return payment;
    }

    const now = new Date();
    const expiresAt = this.getPaymentExpiryDate(payment);
    if (now.getTime() > expiresAt.getTime()) {
      return this.updatePaymentStatus(
        payment.id,
        PaymentStatus.EXPIRED,
        transactionIdHint || payment.transactionId || undefined,
        {
          ...extraMetadata,
          expiresAt: expiresAt.toISOString(),
          verificationSource: source,
          lastVerificationAt: now.toISOString(),
          verificationResult: {
            source: 'local-timeout',
            status: PaymentStatus.EXPIRED,
          },
        },
      );
    }

    // A payment only becomes PAID through an authenticated SePay webhook (handleWebhook).
    // This public verify/refresh path used to ask an unauthenticated provider URL and trust a
    // loosely parsed reply (e.g. any `success: true`), so it now only reports the current state;
    // expiry is handled by the local timeout above.
    return this.updatePaymentStatus(payment.id, currentStatus, payment.transactionId || undefined, {
      ...extraMetadata,
      expiresAt: expiresAt.toISOString(),
      verificationSource: source,
      lastVerificationAt: now.toISOString(),
      verificationResult: { source: 'webhook-only', status: currentStatus },
    });
  }

  /**
   * The amount to charge always comes from the order itself (order-service), never from the client:
   * otherwise a customer could create/re-create a payment for a lower amount and pay only that.
   * If the order cannot be read, payment creation is refused rather than trusting the client.
   */
  private async resolveOrderAmount(orderId: string, clientAmount?: number): Promise<number> {
    let response: globalThis.Response;
    try {
      response = await this.fetchWithRetry(
        `${this.orderServiceUrl}/api/orders/${encodeURIComponent(orderId)}`,
        { method: 'GET', headers: { 'x-actor-role': 'ADMIN' } },
        { attempts: 2 },
      );
    } catch (error) {
      this.logger.error(`Cannot reach order-service to price order ${orderId}: ${(error as Error).message}`);
      throw new ServiceUnavailableException('Khong the xac dinh so tien don hang, vui long thu lai');
    }
    if (response.status === 404) {
      throw new NotFoundException(`Order ${orderId} not found`);
    }
    if (!response.ok) {
      this.logger.error(`order-service returned ${response.status} while pricing order ${orderId}`);
      throw new ServiceUnavailableException('Khong the xac dinh so tien don hang, vui long thu lai');
    }

    const order = (await response.json().catch(() => null)) as {
      status?: string;
      totalAmount?: number | null;
      discountAmount?: number | null;
    } | null;
    if (String(order?.status || '').toUpperCase() === 'CANCELLED') {
      throw new BadRequestException(`Order ${orderId} has been cancelled`);
    }
    const rawTotal = order?.totalAmount;
    const orderAmount = Math.round(Number(rawTotal));
    if (rawTotal === null || rawTotal === undefined || !Number.isFinite(orderAmount) || orderAmount < 0) {
      throw new BadRequestException(`Order ${orderId} has no payable amount`);
    }
    // 0đ is only a real total when a promotion covered the whole order; anything else is a broken order.
    if (orderAmount === 0 && !(Number(order?.discountAmount) > 0)) {
      throw new BadRequestException(`Order ${orderId} has no payable amount`);
    }

    const requested = Math.round(Number(clientAmount));
    if (Number.isFinite(requested) && requested !== orderAmount) {
      this.logger.warn(`Ignoring client amount ${requested} for order ${orderId}; using order total ${orderAmount}`);
    }
    return orderAmount;
  }

  /**
   * A promotion that covers the whole order leaves nothing to collect, and SePay cannot make a 0đ QR. Record the
   * payment as paid at once, so the order goes through the usual paid path: kitchen, staff notice and invoice.
   */
  private async settleFreeOrder(paymentId: string, metadataPatch: Record<string, any>) {
    const settled = await this.updatePaymentStatus(paymentId, PaymentStatus.PAID, undefined, {
      ...metadataPatch,
      fullyDiscounted: true,
      confirmedBy: 'system',
    });
    this.logger.log(`Order ${settled.orderId} is fully discounted (0đ): recorded as paid without a transfer`);
    return settled;
  }

  private paymentMetadata(payment: { metadata?: unknown }): Record<string, any> {
    const metadata = payment?.metadata;
    return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? { ...(metadata as Record<string, any>) } : {};
  }

  /**
   * Lets a customer change their mind before paying, e.g. switch to cash after finding the bank account short.
   * Refused once the order is paid or any transfer has arrived: that money must be settled on the same method.
   * Switching away from SePay keeps the transfer content, so a transfer the customer still sends is matched.
   */
  private async switchPaymentProvider(
    existing: any,
    provider: SupportedProvider,
    context: { branchId: string | null; customerName?: string; tableId?: string },
  ) {
    if (existing.status === PaymentStatus.PAID) {
      throw new BadRequestException(
        `Đơn này đã thanh toán bằng ${existing.provider === 'CASH' ? 'tiền mặt' : 'SePay'}, không đổi phương thức được`,
      );
    }
    const metadata = this.paymentMetadata(existing);
    const transferred = Math.round(Number(metadata.amountReceived || 0));
    if (existing.provider === 'SEPAY' && transferred > 0) {
      throw new BadRequestException(
        `Khách đã chuyển khoản ${transferred.toLocaleString('vi-VN')}đ cho đơn này. Hãy thu phần còn thiếu qua mã QR, không đổi sang tiền mặt được`,
      );
    }

    const now = new Date().toISOString();
    const methodSwitches = [
      ...(Array.isArray(metadata.methodSwitches) ? metadata.methodSwitches : []),
      { from: existing.provider, to: provider, at: now },
    ];
    const nextMetadata: Record<string, any> = {
      ...metadata,
      branchId: context.branchId ?? metadata.branchId ?? null,
      ...(context.customerName ? { customerName: context.customerName } : {}),
      methodSwitches,
    };
    let amount = existing.amount;
    if (provider === 'CASH') {
      // The SePay QR no longer applies; the transfer content column stays for matching a late transfer.
      delete nextMetadata.vietQr;
      delete nextMetadata.expiresAt;
      nextMetadata.requestedAt = now;
      amount = await this.resolveOrderAmount(existing.orderId);
    }

    const updated = await this.prisma.payment.update({
      where: { id: existing.id },
      data: {
        provider,
        amount,
        status: provider === 'CASH' ? PaymentStatus.WAITING_CASH : PaymentStatus.WAITING_TRANSFER,
        ...(context.tableId ? { tableId: context.tableId } : {}),
        metadata: nextMetadata,
      },
    });
    this.logger.log(`Payment ${existing.id} for order ${existing.orderId} switched ${existing.provider} -> ${provider}`);

    if (provider === 'CASH') {
      await this.sendChatPaymentMessage(
        updated.tableId || '',
        `[PAYMENT_CASH_REQUEST] Khach doi sang thanh toan tien mat cho don ${existing.orderId}.`,
      );
    }
    return updated;
  }

  /**
   * A customer who switched from SePay to cash may still send the transfer. That money must not be dropped:
   * while the cash is not collected yet, the payment goes back to SePay and the transfer counts as usual;
   * once the cash is collected, the transfer is recorded as needing a refund. Returns null when it was recorded.
   */
  private async acceptTransferAfterSwitch(payment: any, payload: Record<string, any>) {
    const metadata = this.paymentMetadata(payment);
    const switches = Array.isArray(metadata.methodSwitches) ? metadata.methodSwitches : [];
    if (!switches.some((entry: any) => entry?.from === 'SEPAY')) {
      throw new BadRequestException(`Order ${payment.orderId} is not using SEPAY`);
    }

    const now = new Date().toISOString();
    if (payment.status === PaymentStatus.PAID) {
      const rawAmount = Number(payload.transferAmount ?? payload.amount ?? 0);
      const amount = Number.isFinite(rawAmount) ? Math.round(rawAmount) : 0;
      const key = String(payload.id || payload.transaction_id || payload.referenceCode || '').trim() || `noid_${amount}_${now}`;
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          metadata: {
            ...metadata,
            refundNeeded: true,
            transfersAfterCash: { ...(metadata.transfersAfterCash || {}), [key]: amount },
          },
        },
      });
      this.logger.warn(
        `Order ${payment.orderId} was paid in cash, then a SePay transfer of ${amount} arrived (${key}): refund needed`,
      );
      return null;
    }

    const switched = await this.prisma.payment.update({
      where: { id: payment.id },
      data: {
        provider: 'SEPAY',
        status: PaymentStatus.WAITING_TRANSFER,
        metadata: {
          ...metadata,
          methodSwitches: [...switches, { from: payment.provider, to: 'SEPAY', at: now, reason: 'transfer-received' }],
        },
      },
    });
    this.logger.warn(`Order ${payment.orderId} switched to cash but a SePay transfer arrived: back to SePay`);
    return switched;
  }

  async create(createPaymentDto: CreatePaymentDto) {
    const { orderId, tableId, customerName } = createPaymentDto;
    const branchId = String(createPaymentDto.branchId || '').trim() || null;
    const provider = this.normalizeProvider(createPaymentDto.provider);

    let existing = await this.prisma.payment.findUnique({
      where: { orderId },
    });

    const buildUniqueTransferContent = (targetOrderId: string, paymentRef: string) => {
      const normalizedOrder = String(targetOrderId || '')
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '')
        .slice(0, 28);
      const normalizedRef = String(paymentRef || '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(-8);
      return `PAY ${normalizedOrder}-${normalizedRef}`;
    };

    if (existing) {
      if (existing.provider !== provider) {
        existing = await this.switchPaymentProvider(existing, provider, { branchId, customerName, tableId });
        if (provider === 'CASH') {
          return this.buildResponse(existing);
        }
        // Switching to SePay continues below, which makes a fresh QR for the order total.
      }
      if (provider === 'SEPAY' && existing.status !== PaymentStatus.PAID) {
        const amount = await this.resolveOrderAmount(orderId, createPaymentDto.amount);
        if (amount === 0) {
          return this.buildResponse(await this.settleFreeOrder(existing.id, { branchId }));
        }
        const providerPrefix = provider.toLowerCase();
        const transactionId = `${providerPrefix}_${String(orderId).slice(0, 24)}_${Date.now()}`;
        const transferContent = buildUniqueTransferContent(orderId, transactionId);
        const onlineQr = this.getOnlineQr({ amount, transferContent });
        const updated = await this.prisma.payment.update({
          where: { id: existing.id },
          data: {
            amount,
            tableId,
            status: PaymentStatus.WAITING_TRANSFER,
            transactionId,
            transferContent,
            metadata: this.buildOnlinePaymentMetadata({
              ...((existing.metadata && typeof existing.metadata === 'object' ? existing.metadata : {}) as Record<string, any>),
              branchId,
              gateway: provider,
              vietQr: {
                qrImageUrl: onlineQr.qrImageUrl,
                htmlTag: onlineQr.htmlTag,
                accountName: onlineQr.accountName,
                accountNo: onlineQr.accountNo,
                bankCode: onlineQr.bankCode,
                transferContent,
              },
            }),
          },
        });
        return this.buildResponse(updated);
      }
      return this.buildResponse(existing);
    }

    const amount = await this.resolveOrderAmount(orderId, createPaymentDto.amount);

    if (amount === 0) {
      const payment = await this.prisma.payment.create({
        data: {
          orderId,
          tableId,
          amount,
          provider,
          status: PaymentStatus.PENDING,
          metadata: {
            customerName: customerName || null,
            requestedAt: new Date().toISOString(),
            branchId,
          },
        },
      });
      return this.buildResponse(await this.settleFreeOrder(payment.id, { branchId }));
    }

    if (provider === 'CASH') {
      const payment = await this.prisma.payment.create({
        data: {
          orderId,
          tableId,
          amount,
          provider,
          status: PaymentStatus.WAITING_CASH,
          metadata: {
            customerName: customerName || null,
            requestedAt: new Date().toISOString(),
            branchId,
          },
        },
      });

      await this.sendChatPaymentMessage(
        tableId || '',
        `[PAYMENT_CASH_REQUEST] Khach yeu cau thanh toan tien mat cho don ${orderId}.`,
      );

      this.logger.log(`Created cash payment ${payment.id} for order ${orderId}`);
      return this.buildResponse(payment);
    }

    const providerPrefix = provider.toLowerCase();
    const transactionId = `${providerPrefix}_${String(orderId).slice(0, 24)}_${Date.now()}`;
    const transferContent = buildUniqueTransferContent(orderId, transactionId);
    const onlineQr = this.getOnlineQr({ amount, transferContent });
    const payment = await this.prisma.payment.create({
      data: {
        orderId,
        tableId,
        amount,
        provider,
        status: PaymentStatus.WAITING_TRANSFER,
        transactionId,
        transferContent,
        metadata: this.buildOnlinePaymentMetadata({
          branchId,
          gateway: provider,
          vietQr: {
            qrImageUrl: onlineQr.qrImageUrl,
            htmlTag: onlineQr.htmlTag,
            accountName: onlineQr.accountName,
            accountNo: onlineQr.accountNo,
            bankCode: onlineQr.bankCode,
            transferContent,
          },
        }),
      },
    });

    this.logger.log(`Created ${provider} payment ${payment.id} for order ${orderId}`);
    return this.buildResponse(payment);
  }

  async findByOrderId(orderId: string, options?: { allowMissing?: boolean }) {
    const payment = await this.prisma.payment.findUnique({ where: { orderId } });
    if (!payment) {
      if (options?.allowMissing) {
        return null;
      }
      throw new NotFoundException(`Payment for order ${orderId} not found`);
    }
    return this.buildResponse(payment);
  }

  async findByPaymentId(paymentId: string) {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment) {
      throw new NotFoundException(`Payment ${paymentId} not found`);
    }
    return this.buildResponse(payment);
  }

  async listRecentPayments(options?: {
    limit?: string | number;
    provider?: string;
    status?: string;
    reconcileOnline?: boolean;
  }) {
    const requestedLimit = Number(options?.limit ?? 50);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 200)
      : 50;

    const where: Record<string, any> = {};

    if (options?.provider) {
      where.provider = this.normalizeProvider(options.provider);
    }

    if (options?.status) {
      const normalizedStatus = this.normalizePaymentStatus(options.status);
      if (!normalizedStatus) {
        throw new BadRequestException(`Unsupported payment status: ${options.status}`);
      }
      where.status = normalizedStatus;
    }

    const payments = await this.prisma.payment.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    if (!options?.reconcileOnline) {
      return payments.map((payment) => this.buildResponse(payment));
    }

    const refreshedPayments: any[] = [];
    for (const payment of payments) {
      const currentStatus = payment.status as PaymentStatus;
      if (payment.provider === 'CASH' || this.isPaymentTerminal(currentStatus)) {
        refreshedPayments.push(payment);
        continue;
      }

      try {
        const updated = await this.verifyOnlinePaymentRecord(
          payment,
          payment.transactionId || undefined,
          'manual',
          { realtimeRefreshAt: new Date().toISOString() },
        );
        refreshedPayments.push(updated);
      } catch (error) {
        this.logger.warn(
          `Realtime refresh failed for payment ${payment.id}: ${(error as Error).message}`,
        );
        refreshedPayments.push(payment);
      }
    }

    return refreshedPayments.map((payment) => this.buildResponse(payment));
  }

  async verifyOnlinePayment(paymentId: string, transactionIdHint?: string) {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment) {
      throw new NotFoundException(`Payment ${paymentId} not found`);
    }
    const updated = await this.verifyOnlinePaymentRecord(payment, transactionIdHint, 'manual');
    return this.buildResponse(updated);
  }

  async handleWebhook(webhookDto: WebhookDto | Record<string, any>, headers?: RequestHeaders) {
    const payload = (webhookDto || {}) as Record<string, any>;

    const isSepayIpnFormat =
      Object.prototype.hasOwnProperty.call(payload, 'transferType') ||
      Object.prototype.hasOwnProperty.call(payload, 'transfer_type') ||
      Object.prototype.hasOwnProperty.call(payload, 'transferAmount') ||
      Object.prototype.hasOwnProperty.call(payload, 'amount');

    if (isSepayIpnFormat) {
      this.logger.log(
        `SePay IPN received: transferType=${String(payload.transferType || payload.transfer_type || '').toLowerCase()} transactionId=${String(payload.id || payload.transaction_id || '-')}`,
      );
      this.verifySepayWebhookAuth(headers);

      const mappedStatus = this.normalizeSepayWebhookStatus(payload);
      if (!mappedStatus) {
        return { success: true, ignored: true, reason: 'unsupported-transfer-type' };
      }

      let payment = await this.resolvePaymentFromSepayPayload(payload);
      if (!payment) {
        return { success: true, ignored: true, reason: 'payment-not-found' };
      }

      if (payment.provider !== 'SEPAY') {
        if (mappedStatus !== PaymentStatus.PAID) {
          throw new BadRequestException(`Order ${payment.orderId} is not using SEPAY`);
        }
        payment = await this.acceptTransferAfterSwitch(payment, payload);
        if (!payment) {
          return { success: true, ignored: true, reason: 'paid-in-cash-refund-needed' };
        }
      }

      const transactionId =
        String(payload.id || payload.transaction_id || '').trim() ||
        payment.transactionId ||
        undefined;

      const rawAmount = Number(payload.transferAmount ?? payload.amount ?? 0);
      const paidAmount = Number.isFinite(rawAmount) ? Math.round(rawAmount) : 0;
      const baseMetadata = {
        webhookAt: new Date().toISOString(),
        webhookRaw: payload,
        payerName: String(payload.accountName || payload.account_name || payload.counterAccountName || '').trim() || undefined,
        verificationSource: 'sepay-ipn',
      };

      if (mappedStatus !== PaymentStatus.PAID) {
        const updated = await this.updatePaymentStatus(payment.id, mappedStatus, transactionId, {
          ...baseMetadata,
          webhookStatus: mappedStatus,
        });
        this.logger.log(`Updated SEPAY payment ${updated.id} to ${updated.status} via webhook ${transactionId || '-'}`);
        return { success: true, paymentId: updated.id, newStatus: updated.status };
      }

      // Incoming transfer: only mark PAID once the received total covers the order amount.
      // Receipts are keyed by SePay transaction id so webhook retries are not double-counted,
      // and multiple transfers (underpaid, then topped up) accumulate.
      const currentMetadata =
        payment.metadata && typeof payment.metadata === 'object' && !Array.isArray(payment.metadata)
          ? (payment.metadata as Record<string, any>)
          : {};
      const previousReceipts =
        currentMetadata.sepayReceipts && typeof currentMetadata.sepayReceipts === 'object'
          ? (currentMetadata.sepayReceipts as Record<string, number>)
          : {};
      const receiptKey =
        String(payload.id || payload.transaction_id || payload.referenceCode || '').trim() ||
        `noid_${paidAmount}_${String(payload.transactionDate || payload.content || '').trim()}`;
      const receipts = { ...previousReceipts, [receiptKey]: paidAmount };
      const totalReceived = Object.values(receipts).reduce((sum, value) => sum + (Number(value) || 0), 0);
      const expectedAmount = Math.round(Number(payment.amount));
      const isFullyPaid = totalReceived >= expectedAmount;
      const shortfall = Math.max(expectedAmount - totalReceived, 0);
      const targetStatus = isFullyPaid ? PaymentStatus.PAID : PaymentStatus.WAITING_TRANSFER;

      // When underpaid, regenerate the QR for the remaining amount only (same transfer content),
      // so a customer re-scanning does not pay the full amount again.
      let shortfallQrPatch: Record<string, any> = {};
      if (!isFullyPaid && payment.transferContent) {
        const shortfallQr = this.getOnlineQr({ amount: shortfall, transferContent: payment.transferContent });
        const previousQr =
          currentMetadata.vietQr && typeof currentMetadata.vietQr === 'object' ? currentMetadata.vietQr : {};
        shortfallQrPatch = {
          vietQr: {
            ...previousQr,
            qrImageUrl: shortfallQr.qrImageUrl,
            htmlTag: shortfallQr.htmlTag,
            transferContent: payment.transferContent,
          },
        };
      }

      const updated = await this.updatePaymentStatus(payment.id, targetStatus, transactionId, {
        ...baseMetadata,
        ...shortfallQrPatch,
        webhookStatus: isFullyPaid ? PaymentStatus.PAID : 'UNDERPAID',
        sepayReceipts: receipts,
        amountReceived: totalReceived,
        amountShortfall: shortfall,
        underpaid: !isFullyPaid,
      });

      if (!isFullyPaid) {
        this.logger.warn(
          `SEPAY payment ${updated.id} underpaid: received ${totalReceived}/${expectedAmount} (short ${shortfall}) via webhook ${transactionId || '-'}`,
        );
      } else {
        this.logger.log(`Updated SEPAY payment ${updated.id} to ${updated.status} via webhook ${transactionId || '-'} (received ${totalReceived}/${expectedAmount})`);
      }
      return {
        success: true,
        paymentId: updated.id,
        newStatus: updated.status,
        amountReceived: totalReceived,
        amountExpected: expectedAmount,
        ...(isFullyPaid ? {} : { underpaid: true, amountShortfall: shortfall }),
      };
    }

    const legacyWebhook = webhookDto as WebhookDto;
    const provider = this.ensureOnlineProvider(this.normalizeProvider(legacyWebhook.provider));
    this.verifyIncomingWebhookSignature(provider, legacyWebhook);

    const existingPayment = await this.prisma.payment.findUnique({
      where: { orderId: legacyWebhook.orderId },
    });
    if (!existingPayment) {
      throw new NotFoundException(`Payment for order ${legacyWebhook.orderId} not found`);
    }
    if (existingPayment.provider !== provider) {
      throw new BadRequestException(`Order ${legacyWebhook.orderId} is not using ${provider}`);
    }

    const mappedStatus = this.normalizePaymentStatus(legacyWebhook.status);
    if (!mappedStatus) {
      throw new BadRequestException(`Unsupported webhook payment status: ${legacyWebhook.status}`);
    }

    const updated = await this.updatePaymentStatus(
      existingPayment.id,
      mappedStatus,
      legacyWebhook.transactionId || existingPayment.transactionId || undefined,
      {
        webhookAt: new Date().toISOString(),
        webhookStatus: legacyWebhook.status,
        webhookRaw: legacyWebhook.rawData || null,
      },
    );

    this.logger.log(`Updated ${provider} payment ${updated.id} to ${updated.status} via webhook ${legacyWebhook.transactionId}`);
    return { success: true, paymentId: updated.id, newStatus: updated.status };
  }

  async relayIngest(webhookDto: Record<string, any>, headers?: RequestHeaders) {
    // The relay is SePay's public IPN target. Events pulled from it skip the API key check
    // (canBypassSepayAuth), so the check has to happen here, before anything is stored.
    if (!this.relaySharedSecret) {
      throw new ForbiddenException('SePay relay is not configured');
    }
    this.verifySepayWebhookAuth(headers);
    const payload = (webhookDto || {}) as Record<string, any>;
    const event = await this.pushRelayEvent(payload, this.withoutCredentialHeaders(headers));
    return {
      success: true,
      eventId: event.id,
      receivedAt: event.createdAt,
    };
  }

  async relayPull(
    params?: { sinceId?: string | number; limit?: string | number; consumer?: string },
    headers?: RequestHeaders,
  ) {
    this.assertRelayToken(headers);

    const sinceId = Number(params?.sinceId ?? 0);
    const limit = Number(params?.limit ?? 50);
    const events = await this.pullRelayEvents(sinceId, limit);
    return {
      success: true,
      consumer: String(params?.consumer || '').trim() || 'anonymous',
      nextSinceId: events.length ? events[events.length - 1].id : sinceId,
      events,
    };
  }

  async handleReturn(returnDto: PaymentReturnDto) {
    const provider = this.ensureOnlineProvider(this.normalizeProvider(returnDto.provider));
    if (!returnDto.orderId) {
      throw new BadRequestException('orderId is required');
    }

    const payment = await this.prisma.payment.findUnique({ where: { orderId: returnDto.orderId } });
    if (!payment) {
      throw new NotFoundException(`Payment for order ${returnDto.orderId} not found`);
    }
    if (payment.provider !== provider) {
      throw new BadRequestException(`Order ${returnDto.orderId} is not using ${provider}`);
    }

    const returnMetadata = {
      returnResultCode: returnDto.resultCode ?? null,
      returnMessage: returnDto.message ?? null,
      returnAt: new Date().toISOString(),
      returnTransactionId: returnDto.transactionId ?? null,
    };

    const hint = this.mapReturnCodeToStatusHint(returnDto.resultCode);
    if (
      hint === PaymentStatus.FAILED ||
      hint === PaymentStatus.CANCELLED ||
      hint === PaymentStatus.EXPIRED
    ) {
      const updatedFailure = await this.updatePaymentStatus(
        payment.id,
        hint,
        returnDto.transactionId || payment.transactionId || undefined,
        returnMetadata,
      );
      this.logger.log(`Handled return for order ${payment.orderId} via ${provider} -> ${updatedFailure.status}`);
      return this.buildResponse(updatedFailure);
    }

    const updated = await this.verifyOnlinePaymentRecord(
      payment,
      returnDto.transactionId || payment.transactionId || undefined,
      'return',
      returnMetadata,
    );

    this.logger.log(`Handled return for order ${payment.orderId} via ${provider} -> ${updated.status}`);
    return this.buildResponse(updated);
  }

  /**
   * A manager or admin confirms by hand that a bank transfer arrived, after seeing it in the banking
   * app, for when the provider sends no webhook (e.g. the bank account is not tracked by SePay).
   * Records who confirmed it, when and why. A manager can only confirm a payment of their own branch.
   */
  async confirmTransferManually(
    paymentId: string,
    actor: { sub?: string; email?: string; roles?: string[]; branchId?: string },
    note?: string,
  ) {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment) {
      throw new NotFoundException(`Payment ${paymentId} not found`);
    }
    if (payment.provider === 'CASH') {
      throw new BadRequestException(`Payment ${paymentId} is CASH: use confirm-cash`);
    }

    const roles = (Array.isArray(actor?.roles) ? actor.roles : []).map((role) => String(role || '').toUpperCase());
    if (!roles.includes('ADMIN')) {
      const metadata = (payment.metadata && typeof payment.metadata === 'object' ? payment.metadata : {}) as Record<string, any>;
      const paymentBranch = String(metadata.branchId || '').trim();
      const actorBranch = String(actor?.branchId || '').trim();
      if (!paymentBranch || !actorBranch || paymentBranch !== actorBranch) {
        throw new ForbiddenException('Payment belongs to another branch');
      }
    }

    if (payment.status === PaymentStatus.PAID) {
      return this.buildResponse(payment);
    }
    const confirmable: PaymentStatus[] = [PaymentStatus.PENDING, PaymentStatus.WAITING_TRANSFER, PaymentStatus.EXPIRED];
    if (!confirmable.includes(payment.status)) {
      throw new BadRequestException(`Payment ${paymentId} is ${payment.status} and cannot be confirmed`);
    }

    const confirmedBy = String(actor?.email || actor?.sub || 'staff');
    const updated = await this.updatePaymentStatus(payment.id, PaymentStatus.PAID, payment.transactionId || undefined, {
      verificationSource: 'manual-bank-check',
      amountReceived: Math.round(Number(payment.amount)),
      manualConfirmation: {
        confirmedBy,
        confirmedById: actor?.sub || null,
        confirmedAt: new Date().toISOString(),
        previousStatus: payment.status,
        note: String(note || '').trim().slice(0, 500) || null,
      },
    });

    await this.sendChatPaymentMessage(
      payment.tableId || '',
      `[PAYMENT_TRANSFER_CONFIRMED] Da xac nhan nhan chuyen khoan cho don ${payment.orderId}.`,
    );

    this.logger.log(`Transfer payment ${payment.id} confirmed by hand by ${confirmedBy}`);
    return this.buildResponse(updated);
  }

  async confirmCashPayment(paymentId: string, confirmedBy?: string, amountReceived?: number) {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment) {
      throw new NotFoundException(`Payment ${paymentId} not found`);
    }
    if (payment.provider !== 'CASH') {
      throw new BadRequestException(`Payment ${paymentId} is not CASH`);
    }

    const paidAmount = Number(payment.amount);
    const normalizedReceived =
      typeof amountReceived === 'number' && Number.isFinite(amountReceived) ? Math.round(amountReceived) : null;

    if (normalizedReceived !== null && normalizedReceived < paidAmount) {
      throw new BadRequestException(`So tien khach dua phai >= ${paidAmount}`);
    }

    const changeDue = normalizedReceived !== null ? Math.max(normalizedReceived - paidAmount, 0) : null;

    const updated = await this.updatePaymentStatus(payment.id, PaymentStatus.PAID, payment.transactionId || undefined, {
      confirmedBy: confirmedBy || 'staff',
      confirmedAt: new Date().toISOString(),
      ...(normalizedReceived !== null ? { amountReceived: normalizedReceived, changeDue } : {}),
    });

    await this.sendChatPaymentMessage(
      payment.tableId || '',
      `[PAYMENT_CASH_CONFIRMED] Da xac nhan thu tien mat cho don ${payment.orderId}.`,
    );

    this.logger.log(`Cash payment ${payment.id} confirmed by ${confirmedBy || 'staff'}`);
    return this.buildResponse(updated);
  }

}
