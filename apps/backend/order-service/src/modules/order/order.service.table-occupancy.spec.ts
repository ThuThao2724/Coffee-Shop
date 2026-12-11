import { Logger } from '@nestjs/common';
import { OrderService } from './order.service';

/**
 * Regression tests for the table status kept in table-service:
 *  - completing one order used to mark the table AVAILABLE even while another order was still open on it;
 *  - creating an order never marked the table OCCUPIED, so the dashboard's "busy tables" count stayed at 0;
 *  - completing an order reset a table under maintenance to AVAILABLE.
 */

beforeAll(() => Logger.overrideLogger(false));

const TABLE = 'table-1';
const TABLE_URL = `http://table-service:3003/api/tables/${TABLE}`;

function tableResponse(status: number, body?: unknown) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: jest.fn().mockResolvedValue(body),
    text: jest.fn().mockResolvedValue(''),
  } as unknown as Response;
}

function makeService(options: { openOrders: number; tableStatus?: string | null; tableServiceDown?: boolean }) {
  const prisma: any = {
    order: {
      findUnique: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
      count: jest.fn().mockResolvedValue(options.openOrders),
    },
  };
  const service = new OrderService(prisma, {} as any);
  jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);
  jest.spyOn(service as any, 'enrichOrder').mockImplementation(async (order: any) => order);

  const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
    if (options.tableServiceDown) throw new Error('ECONNREFUSED');
    if (url === TABLE_URL && (!init || !init.method || init.method === 'GET')) {
      return tableResponse(200, { id: TABLE, status: options.tableStatus ?? 'AVAILABLE' });
    }
    return tableResponse(200, {});
  });
  (global as any).fetch = fetchMock;

  const statusPatches = () =>
    fetchMock.mock.calls
      .filter(([url, init]) => url === `${TABLE_URL}/status` && init?.method === 'PATCH')
      .map(([, init]) => JSON.parse(String(init?.body)).status);

  return { service, prisma, statusPatches };
}

function closeOrder(service: OrderService, prisma: any, from: string, to: 'COMPLETED' | 'CANCELLED') {
  const order = { id: 'order-1', tableId: TABLE, status: from, customerId: null, totalAmount: 30000 };
  prisma.order.findUnique.mockResolvedValueOnce(order).mockResolvedValueOnce({ ...order, status: to, orderItems: [] });
  return service.updateStatus('order-1', { status: to } as any);
}

describe('OrderService table occupancy', () => {
  it('keeps the table busy when one order is completed but another is still open', async () => {
    const { service, prisma, statusPatches } = makeService({ openOrders: 1, tableStatus: 'OCCUPIED' });

    await closeOrder(service, prisma, 'READY', 'COMPLETED');

    expect(statusPatches()).not.toContain('AVAILABLE');
  });

  it('marks the table busy if it was wrongly free while an order is still open', async () => {
    const { service, prisma, statusPatches } = makeService({ openOrders: 1, tableStatus: 'AVAILABLE' });

    await closeOrder(service, prisma, 'READY', 'COMPLETED');

    expect(statusPatches()).toEqual(['OCCUPIED']);
  });

  it('frees the table when its last order is completed', async () => {
    const { service, prisma, statusPatches } = makeService({ openOrders: 0, tableStatus: 'OCCUPIED' });

    await closeOrder(service, prisma, 'READY', 'COMPLETED');

    expect(statusPatches()).toEqual(['AVAILABLE']);
  });

  it('frees the table when its last order is cancelled', async () => {
    const { service, prisma, statusPatches } = makeService({ openOrders: 0, tableStatus: 'OCCUPIED' });

    await closeOrder(service, prisma, 'PENDING', 'CANCELLED');

    expect(statusPatches()).toEqual(['AVAILABLE']);
  });

  it('leaves a table under maintenance alone', async () => {
    const { service, prisma, statusPatches } = makeService({ openOrders: 0, tableStatus: 'MAINTENANCE' });

    await closeOrder(service, prisma, 'READY', 'COMPLETED');

    expect(statusPatches()).toEqual([]);
  });

  it('does not send a change when the table already has the right status', async () => {
    const { service, prisma, statusPatches } = makeService({ openOrders: 0, tableStatus: 'AVAILABLE' });

    await closeOrder(service, prisma, 'READY', 'COMPLETED');

    expect(statusPatches()).toEqual([]);
  });

  it('marks the table busy once a new order is open on it', async () => {
    const { service, prisma, statusPatches } = makeService({ openOrders: 1, tableStatus: 'AVAILABLE' });

    await (service as any).syncTableOccupancy(TABLE);

    expect(prisma.order.count).toHaveBeenCalledWith({
      where: { tableId: TABLE, status: { in: ['PENDING', 'CONFIRMED', 'PREPARING', 'READY'] } },
    });
    expect(statusPatches()).toEqual(['OCCUPIED']);
  });

  it('sends the internal service token, which table-service requires for any table write', async () => {
    process.env.INTERNAL_SERVICE_TOKEN = 'test-internal-token';
    const { service } = makeService({ openOrders: 1, tableStatus: 'AVAILABLE' });

    await (service as any).syncTableOccupancy(TABLE);

    const patch = ((global as any).fetch as jest.Mock).mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(patch?.[1]?.headers).toMatchObject({ Authorization: 'Bearer test-internal-token' });
    delete process.env.INTERNAL_SERVICE_TOKEN;
  });

  it('still completes the order when table-service is down', async () => {
    const { service, prisma } = makeService({ openOrders: 0, tableServiceDown: true });

    await expect(closeOrder(service, prisma, 'READY', 'COMPLETED')).resolves.toMatchObject({ status: 'COMPLETED' });
  });

  it('still completes the order when counting the open orders fails', async () => {
    const { service, prisma, statusPatches } = makeService({ openOrders: 0 });
    prisma.order.count.mockRejectedValue(new Error('connection lost'));

    await expect(closeOrder(service, prisma, 'READY', 'COMPLETED')).resolves.toMatchObject({ status: 'COMPLETED' });
    expect(statusPatches()).toEqual([]);
  });
});
