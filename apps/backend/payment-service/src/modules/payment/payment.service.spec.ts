import { BadRequestException, ForbiddenException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PaymentStatus } from '@prisma/client';
import { PaymentService } from './payment.service';

/**
 * Covers the payment rules that protect money:
 *  - the charged amount always comes from order-service, never from the client;
 *  - SePay IPN webhooks need the API key, accumulate partial transfers and ignore retries.
 */

type ConfigValues = Record<string, string>;

beforeAll(() => Logger.overrideLogger(false));

function makeService(configValues: ConfigValues = {}) {
  const prisma = {
    payment: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    paymentRelayEvent: {
      create: jest.fn(async ({ data }: any) => ({ id: 7, createdAt: new Date('2026-11-15T00:00:00Z'), ...data })),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      deleteMany: jest.fn(),
    },
  };
  const kafka = { emit: jest.fn() };
  const config = {
    get: jest.fn((key: string, fallback?: unknown) => (key in configValues ? configValues[key] : fallback)),
  };
  const service = new PaymentService(prisma as any, kafka as any, config as any);
  // Retries wait between attempts; tests must not.
  jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);
  return { service, prisma };
}

function orderResponse(status: number, body?: unknown) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: jest.fn().mockResolvedValue(body),
  } as unknown as Response;
}

describe('PaymentService.resolveOrderAmount', () => {
  const fetchMock = jest.fn();
  const resolve = (service: PaymentService, orderId: string, clientAmount?: number) =>
    (service as any).resolveOrderAmount(orderId, clientAmount) as Promise<number>;

  beforeEach(() => {
    fetchMock.mockReset();
    (global as any).fetch = fetchMock;
  });

  it('uses the order total and ignores a lower amount sent by the client', async () => {
    const { service } = makeService();
    fetchMock.mockResolvedValue(orderResponse(200, { status: 'PENDING', totalAmount: 85000 }));

    await expect(resolve(service, 'ORDER1', 1000)).resolves.toBe(85000);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://order-service:3001/api/orders/ORDER1',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('rounds a fractional order total', async () => {
    const { service } = makeService();
    fetchMock.mockResolvedValue(orderResponse(200, { status: 'PENDING', totalAmount: 45000.4 }));

    await expect(resolve(service, 'ORDER1')).resolves.toBe(45000);
  });

  it('refuses a cancelled order', async () => {
    const { service } = makeService();
    fetchMock.mockResolvedValue(orderResponse(200, { status: 'cancelled', totalAmount: 50000 }));

    await expect(resolve(service, 'ORDER1', 50000)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a 0đ order that no promotion explains', async () => {
    const { service } = makeService();
    fetchMock.mockResolvedValue(orderResponse(200, { status: 'PENDING', totalAmount: 0, discountAmount: 0 }));

    await expect(resolve(service, 'ORDER1', 1000)).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([
    ['missing', { status: 'PENDING' }],
    ['null', { status: 'PENDING', totalAmount: null, discountAmount: 25000 }],
    ['negative', { status: 'PENDING', totalAmount: -1, discountAmount: 25000 }],
  ])('refuses an order whose total is %s, even with a discount', async (_label, body) => {
    const { service } = makeService();
    fetchMock.mockResolvedValue(orderResponse(200, body));

    await expect(resolve(service, 'ORDER1', 0)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts 0đ when a promotion covered the whole order', async () => {
    const { service } = makeService();
    fetchMock.mockResolvedValue(orderResponse(200, { status: 'PENDING', totalAmount: 0, discountAmount: 25000 }));

    await expect(resolve(service, 'ORDER1', 12500)).resolves.toBe(0);
  });

  it('returns 404 when the order does not exist', async () => {
    const { service } = makeService();
    fetchMock.mockResolvedValue(orderResponse(404));

    await expect(resolve(service, 'MISSING', 1000)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('does not fall back to the client amount when order-service fails', async () => {
    const { service } = makeService();
    fetchMock.mockResolvedValue(orderResponse(500));

    await expect(resolve(service, 'ORDER1', 1000)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('does not fall back to the client amount when order-service is unreachable', async () => {
    const { service } = makeService();
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(resolve(service, 'ORDER1', 1000)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('PaymentService.handleWebhook (SePay IPN)', () => {
  const API_KEY = 'test-ipn-key-0123456789'; // gitleaks:allow (fake key used only by this test)
  const basePayment = {
    id: 'pay_1',
    orderId: 'ORDER1',
    provider: 'SEPAY',
    amount: 85000,
    status: PaymentStatus.WAITING_TRANSFER,
    transactionId: 'sepay_ORDER1_1',
    transferContent: 'PAY ORDER1-ABC',
    metadata: {} as Record<string, any>,
  };

  /** Service whose payment lookup returns `payment` and whose status updates are captured. */
  function setup(payment: typeof basePayment | null = { ...basePayment, metadata: {} }) {
    const { service, prisma } = makeService({ SEPAY_IPN_AUTH_TYPE: 'apikey', SEPAY_IPN_API_KEY: API_KEY });
    jest.spyOn(service as any, 'resolvePaymentFromSepayPayload').mockResolvedValue(payment);
    const update = jest
      .spyOn(service as any, 'updatePaymentStatus')
      .mockImplementation(async (id: any, status: any, _tx: any, metadata: any) => {
        if (payment) {
          payment.status = status;
          payment.metadata = { ...payment.metadata, ...metadata };
        }
        return { id, status };
      });
    return { service, prisma, update };
  }

  const headers = { authorization: `Apikey ${API_KEY}` };
  const transfer = (id: number, amount: number) => ({
    id,
    transferType: 'in',
    transferAmount: amount,
    content: 'PAY ORDER1-ABC',
  });

  it('rejects a webhook without the API key', async () => {
    const { service, update } = setup();

    await expect(service.handleWebhook(transfer(1, 85000), {})).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects a webhook with a wrong API key', async () => {
    const { service, update } = setup();

    await expect(
      service.handleWebhook(transfer(1, 85000), { authorization: 'Apikey wrong-key' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });

  it('marks the payment PAID when the full amount arrives', async () => {
    const { service, update } = setup();

    const result = await service.handleWebhook(transfer(1, 85000), headers);

    expect(result).toMatchObject({ success: true, newStatus: PaymentStatus.PAID, amountReceived: 85000 });
    expect(update).toHaveBeenCalledWith('pay_1', PaymentStatus.PAID, '1', expect.any(Object));
  });

  it('keeps an underpaid transfer waiting and reports the shortfall', async () => {
    const { service } = setup();

    const result = await service.handleWebhook(transfer(1, 50000), headers);

    expect(result).toMatchObject({
      newStatus: PaymentStatus.WAITING_TRANSFER,
      underpaid: true,
      amountReceived: 50000,
      amountShortfall: 35000,
    });
  });

  it('adds up an underpaid transfer and its top-up', async () => {
    const { service } = setup();

    await service.handleWebhook(transfer(1, 50000), headers);
    const result = await service.handleWebhook(transfer(2, 35000), headers);

    expect(result).toMatchObject({ newStatus: PaymentStatus.PAID, amountReceived: 85000 });
  });

  it('does not count a resent webhook (same SePay id) twice', async () => {
    const { service } = setup();

    await service.handleWebhook(transfer(7, 50000), headers);
    const result = await service.handleWebhook(transfer(7, 50000), headers);

    expect(result).toMatchObject({
      newStatus: PaymentStatus.WAITING_TRANSFER,
      amountReceived: 50000,
      amountShortfall: 35000,
    });
  });

  it('ignores a transfer that matches no payment', async () => {
    const { service, update } = setup(null);

    await expect(service.handleWebhook(transfer(1, 85000), headers)).resolves.toMatchObject({
      ignored: true,
      reason: 'payment-not-found',
    });
    expect(update).not.toHaveBeenCalled();
  });
});

describe('PaymentService SePay authentication and relay', () => {
  const API_KEY = 'test-ipn-key-0123456789'; // gitleaks:allow (fake key used only by this test)
  const RELAY_SECRET = 'test-relay-secret-0123456789'; // gitleaks:allow (fake secret used only by this test)
  const forgedTransfer = { id: 99, transferType: 'in', transferAmount: 85000, content: 'PAY ORDER1-ABC' };

  it('refuses webhooks when no SePay key is configured instead of accepting them all', async () => {
    const { service } = makeService({ SEPAY_IPN_AUTH_TYPE: 'either' });
    const update = jest.spyOn(service as any, 'updatePaymentStatus');

    await expect(service.handleWebhook(forgedTransfer, {})).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });

  it('relay ingest is refused while the relay is not configured', async () => {
    const { service, prisma } = makeService({ SEPAY_IPN_AUTH_TYPE: 'apikey', SEPAY_IPN_API_KEY: API_KEY });

    await expect(
      service.relayIngest(forgedTransfer, { authorization: `Apikey ${API_KEY}` }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.paymentRelayEvent.create).not.toHaveBeenCalled();
  });

  it('relay ingest needs the SePay API key, so a forged transfer is never stored', async () => {
    const { service, prisma } = makeService({
      SEPAY_IPN_AUTH_TYPE: 'apikey',
      SEPAY_IPN_API_KEY: API_KEY,
      SEPAY_RELAY_SHARED_SECRET: RELAY_SECRET,
    });

    await expect(service.relayIngest(forgedTransfer, {})).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.relayIngest(forgedTransfer, { authorization: 'Apikey wrong-key' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.paymentRelayEvent.create).not.toHaveBeenCalled();
  });

  it('relay ingest stores an authentic IPN without its credentials', async () => {
    const { service, prisma } = makeService({
      SEPAY_IPN_AUTH_TYPE: 'apikey',
      SEPAY_IPN_API_KEY: API_KEY,
      SEPAY_RELAY_SHARED_SECRET: RELAY_SECRET,
    });

    await service.relayIngest(forgedTransfer, {
      authorization: `Apikey ${API_KEY}`,
      'content-type': 'application/json',
      'x-relay-token': RELAY_SECRET,
    });

    const stored = prisma.paymentRelayEvent.create.mock.calls[0][0].data.headers;
    expect(stored).toEqual({ 'content-type': 'application/json' });
  });

  it('relay pull needs the shared secret, and is closed while none is configured', async () => {
    const open = makeService({});
    await expect(open.service.relayPull({}, {})).rejects.toBeInstanceOf(ForbiddenException);

    const { service, prisma } = makeService({ SEPAY_RELAY_SHARED_SECRET: RELAY_SECRET });
    await expect(service.relayPull({}, {})).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.relayPull({}, { 'x-relay-token': 'wrong' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.paymentRelayEvent.findMany).not.toHaveBeenCalled();

    await expect(service.relayPull({}, { 'x-relay-token': RELAY_SECRET })).resolves.toMatchObject({ success: true });
  });

  it('the relay bypass header without the right secret still needs the API key', async () => {
    const { service } = makeService({
      SEPAY_IPN_AUTH_TYPE: 'apikey',
      SEPAY_IPN_API_KEY: API_KEY,
      SEPAY_RELAY_SHARED_SECRET: RELAY_SECRET,
    });
    const update = jest.spyOn(service as any, 'updatePaymentStatus');

    await expect(
      service.handleWebhook(forgedTransfer, { 'x-relay-internal': '1', 'x-relay-token': 'guess' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('PaymentService.confirmTransferManually', () => {
  const waiting = () => ({
    id: 'pay_1',
    orderId: 'ORDER1',
    tableId: 'table-1',
    provider: 'SEPAY',
    amount: 137000,
    status: PaymentStatus.WAITING_TRANSFER as PaymentStatus,
    transactionId: 'sepay_ORDER1_1',
    metadata: { branchId: 'branch-a' } as Record<string, any>,
  });
  const manager = { sub: 'm1', email: 'manager@shop.local', roles: ['MANAGER'], branchId: 'branch-a' };

  function setup(payment: ReturnType<typeof waiting> | null = waiting()) {
    const { service, prisma } = makeService();
    prisma.payment.findUnique.mockResolvedValue(payment);
    const update = jest
      .spyOn(service as any, 'updatePaymentStatus')
      .mockImplementation(async (id: any, status: any, _tx: any, metadata: any) => ({ ...payment, id, status, metadata }));
    jest.spyOn(service as any, 'sendChatPaymentMessage').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'buildResponse').mockImplementation((p: any) => ({ paymentId: p.id, status: p.status, metadata: p.metadata }));
    return { service, update };
  }

  it('marks a waiting transfer PAID and records who confirmed it', async () => {
    const { service, update } = setup();

    const result: any = await service.confirmTransferManually('pay_1', manager, 'Da thay tien trong app BIDV');

    expect(result.status).toBe(PaymentStatus.PAID);
    expect(update).toHaveBeenCalledWith('pay_1', PaymentStatus.PAID, 'sepay_ORDER1_1', expect.objectContaining({
      verificationSource: 'manual-bank-check',
      amountReceived: 137000,
      manualConfirmation: expect.objectContaining({
        confirmedBy: 'manager@shop.local',
        previousStatus: PaymentStatus.WAITING_TRANSFER,
        note: 'Da thay tien trong app BIDV',
      }),
    }));
  });

  it('also confirms a transfer that arrived after the payment expired', async () => {
    const { service, update } = setup({ ...waiting(), status: PaymentStatus.EXPIRED });

    await service.confirmTransferManually('pay_1', manager);

    expect(update).toHaveBeenCalledWith('pay_1', PaymentStatus.PAID, expect.anything(), expect.any(Object));
  });

  it('refuses a manager of another branch', async () => {
    const { service, update } = setup();

    await expect(
      service.confirmTransferManually('pay_1', { ...manager, branchId: 'branch-b' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(update).not.toHaveBeenCalled();
  });

  it('lets an admin confirm a payment of any branch', async () => {
    const { service, update } = setup();

    await service.confirmTransferManually('pay_1', { sub: 'a1', roles: ['ADMIN'], branchId: 'branch-z' });

    expect(update).toHaveBeenCalled();
  });

  it('refuses a cash payment and a cancelled payment', async () => {
    const cash = setup({ ...waiting(), provider: 'CASH' });
    await expect(cash.service.confirmTransferManually('pay_1', manager)).rejects.toBeInstanceOf(BadRequestException);

    const cancelled = setup({ ...waiting(), status: PaymentStatus.CANCELLED });
    await expect(cancelled.service.confirmTransferManually('pay_1', manager)).rejects.toBeInstanceOf(BadRequestException);
    expect(cancelled.update).not.toHaveBeenCalled();
  });

  it('does nothing more for a payment that is already PAID', async () => {
    const { service, update } = setup({ ...waiting(), status: PaymentStatus.PAID });

    const result: any = await service.confirmTransferManually('pay_1', manager);

    expect(result.status).toBe(PaymentStatus.PAID);
    expect(update).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown payment', async () => {
    const { service } = setup(null);

    await expect(service.confirmTransferManually('missing', manager)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('PaymentService.create for a fully discounted (0đ) order', () => {
  // A 100% promotion leaves nothing to collect. SePay cannot make a 0đ QR, so the customer used to get
  // "Order ... has no payable amount" and the order stayed unpaid.
  function setup(existing: any = null) {
    const { service, prisma } = makeService();
    prisma.payment.findUnique.mockResolvedValue(existing);
    prisma.payment.create.mockImplementation(async ({ data }: any) => ({ id: 'pay_free', ...data }));
    jest.spyOn(service as any, 'resolveOrderAmount').mockResolvedValue(0);
    const update = jest
      .spyOn(service as any, 'updatePaymentStatus')
      .mockImplementation(async (id: any, status: any, _tx: any, metadata: any) => ({ id, orderId: 'ORDER1', status, metadata }));
    const qr = jest.spyOn(service as any, 'getOnlineQr');
    const cashChat = jest.spyOn(service as any, 'sendChatPaymentMessage').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'buildResponse').mockImplementation((p: any) => ({ paymentId: p.id, status: p.status }));
    return { service, prisma, update, qr, cashChat };
  }

  const dto = (provider: string) =>
    ({ orderId: 'ORDER1', tableId: 'table-1', branchId: 'branch-a', provider, amount: 12500 }) as any;

  it.each(['SEPAY', 'CASH'])('records a new %s payment as paid at once, with no QR', async (provider) => {
    const { service, prisma, update, qr, cashChat } = setup();

    const result: any = await service.create(dto(provider));

    expect(prisma.payment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ orderId: 'ORDER1', amount: 0, provider, status: PaymentStatus.PENDING }),
    });
    expect(update).toHaveBeenCalledWith('pay_free', PaymentStatus.PAID, undefined, expect.objectContaining({
      fullyDiscounted: true,
      branchId: 'branch-a',
    }));
    expect(result.status).toBe(PaymentStatus.PAID);
    expect(qr).not.toHaveBeenCalled();
    expect(cashChat).not.toHaveBeenCalled();
  });

  it('settles a waiting SePay payment of a 0đ order instead of making a new QR', async () => {
    const { service, prisma, update, qr } = setup({
      id: 'pay_old',
      orderId: 'ORDER1',
      provider: 'SEPAY',
      status: PaymentStatus.WAITING_TRANSFER,
      metadata: {},
    });

    const result: any = await service.create(dto('SEPAY'));

    expect(update).toHaveBeenCalledWith('pay_old', PaymentStatus.PAID, undefined, expect.objectContaining({ fullyDiscounted: true }));
    expect(prisma.payment.update).not.toHaveBeenCalled();
    expect(qr).not.toHaveBeenCalled();
    expect(result.status).toBe(PaymentStatus.PAID);
  });

  it('still makes a QR for an order with something to pay', async () => {
    const { service, update } = setup();
    (service as any).resolveOrderAmount.mockResolvedValue(12500);
    jest.spyOn(service as any, 'getOnlineQr').mockReturnValue({ qrImageUrl: 'qr', htmlTag: '', accountName: '', accountNo: '', bankCode: '' });

    const result: any = await service.create(dto('SEPAY'));

    expect(update).not.toHaveBeenCalled();
    expect(result.status).toBe(PaymentStatus.WAITING_TRANSFER);
  });
});

describe('PaymentService.create when the customer changes payment method', () => {
  // A customer picks SePay, then finds their bank account short and wants to pay cash. The switch used to be
  // refused ("already has payment method SEPAY"), so staff could not take the cash.
  const sepayWaiting = () => ({
    id: 'pay_1',
    orderId: 'ORDER1',
    tableId: 'table-1',
    provider: 'SEPAY',
    amount: 25000,
    status: PaymentStatus.WAITING_TRANSFER as PaymentStatus,
    transactionId: 'sepay_ORDER1_1',
    transferContent: 'PAY ORDER1-ABC',
    metadata: { branchId: 'branch-a', vietQr: { qrImageUrl: 'qr' }, expiresAt: '2026-12-12T00:00:00Z' } as Record<string, any>,
  });

  function setup(existing: any) {
    const { service, prisma } = makeService();
    prisma.payment.findUnique.mockResolvedValue(existing);
    // Like the database: each update builds on the row as the previous update left it.
    let row = existing;
    prisma.payment.update.mockImplementation(async ({ data }: any) => (row = { ...row, ...data }));
    jest.spyOn(service as any, 'resolveOrderAmount').mockResolvedValue(25000);
    jest.spyOn(service as any, 'getOnlineQr').mockReturnValue({ qrImageUrl: 'new-qr', htmlTag: '', accountName: '', accountNo: '', bankCode: '' });
    const chat = jest.spyOn(service as any, 'sendChatPaymentMessage').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'buildResponse').mockImplementation((p: any) => ({ provider: p.provider, status: p.status, metadata: p.metadata }));
    return { service, prisma, chat };
  }

  const dto = (provider: string) => ({ orderId: 'ORDER1', tableId: 'table-1', branchId: 'branch-a', provider, amount: 25000 }) as any;

  it('switches an unpaid SePay payment to cash and drops the QR', async () => {
    const { service, prisma, chat } = setup(sepayWaiting());

    const result: any = await service.create(dto('CASH'));

    expect(result).toMatchObject({ provider: 'CASH', status: PaymentStatus.WAITING_CASH });
    const data = prisma.payment.update.mock.calls[0][0].data;
    expect(data.metadata.vietQr).toBeUndefined();
    expect(data.metadata.methodSwitches).toEqual([expect.objectContaining({ from: 'SEPAY', to: 'CASH' })]);
    expect(chat).toHaveBeenCalledWith('table-1', expect.stringContaining('[PAYMENT_CASH_REQUEST]'));
  });

  it('switches an unpaid cash payment to SePay with a fresh QR', async () => {
    const { service, prisma } = setup({ ...sepayWaiting(), provider: 'CASH', status: PaymentStatus.WAITING_CASH, metadata: {} });

    const result: any = await service.create(dto('SEPAY'));

    expect(result).toMatchObject({ provider: 'SEPAY', status: PaymentStatus.WAITING_TRANSFER });
    expect(prisma.payment.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ transferContent: expect.stringMatching(/^PAY ORDER1-/) }) }),
    );
  });

  it('refuses to switch a paid order', async () => {
    const { service, prisma } = setup({ ...sepayWaiting(), status: PaymentStatus.PAID });

    await expect(service.create(dto('CASH'))).rejects.toThrow('Đơn này đã thanh toán bằng SePay, không đổi phương thức được');
    expect(prisma.payment.update).not.toHaveBeenCalled();
  });

  it('refuses to switch to cash once part of the transfer arrived', async () => {
    const { service, prisma } = setup({ ...sepayWaiting(), metadata: { amountReceived: 10000, underpaid: true } });

    await expect(service.create(dto('CASH'))).rejects.toThrow(/10\.000/);
    expect(prisma.payment.update).not.toHaveBeenCalled();
  });
});

describe('PaymentService.handleWebhook after a switch from SePay to cash', () => {
  const API_KEY = 'test-ipn-key-0123456789'; // gitleaks:allow (fake key used only by this test)
  const headers = { authorization: `Apikey ${API_KEY}` };
  const transfer = { id: 77, transferType: 'in', transferAmount: 25000, content: 'PAY ORDER1-ABC' };
  const switchedToCash = (status: PaymentStatus) => ({
    id: 'pay_1',
    orderId: 'ORDER1',
    provider: 'CASH',
    amount: 25000,
    status,
    transactionId: 'sepay_ORDER1_1',
    transferContent: 'PAY ORDER1-ABC',
    metadata: { methodSwitches: [{ from: 'SEPAY', to: 'CASH', at: '2026-12-12T00:00:00Z' }] } as Record<string, any>,
  });

  function setup(payment: any) {
    const { service, prisma } = makeService({ SEPAY_IPN_AUTH_TYPE: 'apikey', SEPAY_IPN_API_KEY: API_KEY });
    jest.spyOn(service as any, 'resolvePaymentFromSepayPayload').mockResolvedValue(payment);
    prisma.payment.update.mockImplementation(async ({ data }: any) => ({ ...payment, ...data }));
    const update = jest
      .spyOn(service as any, 'updatePaymentStatus')
      .mockImplementation(async (id: any, status: any) => ({ id, status }));
    return { service, prisma, update };
  }

  it('takes the transfer if the cash was not collected yet', async () => {
    const { service, prisma, update } = setup(switchedToCash(PaymentStatus.WAITING_CASH));

    const result: any = await service.handleWebhook(transfer, headers);

    expect(prisma.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ provider: 'SEPAY', status: PaymentStatus.WAITING_TRANSFER }) }),
    );
    expect(update).toHaveBeenCalledWith('pay_1', PaymentStatus.PAID, '77', expect.objectContaining({ amountReceived: 25000 }));
    expect(result.newStatus).toBe(PaymentStatus.PAID);
  });

  it('records a transfer that arrives after the cash was collected, for a refund', async () => {
    const { service, prisma, update } = setup(switchedToCash(PaymentStatus.PAID));

    const result: any = await service.handleWebhook(transfer, headers);

    expect(result).toMatchObject({ ignored: true, reason: 'paid-in-cash-refund-needed' });
    expect(prisma.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { metadata: expect.objectContaining({ refundNeeded: true, transfersAfterCash: { '77': 25000 } }) },
      }),
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('still refuses a transfer for a cash payment that never used SePay', async () => {
    const { service, update } = setup({ ...switchedToCash(PaymentStatus.WAITING_CASH), metadata: {} });

    await expect(service.handleWebhook(transfer, headers)).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });
});
