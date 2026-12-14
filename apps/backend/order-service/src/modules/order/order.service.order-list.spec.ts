import { BadRequestException, Logger } from '@nestjs/common';
import { OrderService } from './order.service';

/**
 * Regression tests for the staff order list: the kitchen, tables and dashboard screens used to load a
 * branch's whole history (~10k orders, about two seconds per refresh). They now ask for the open orders
 * plus those created since a given time (`openOrSince`).
 */

beforeAll(() => Logger.overrideLogger(false));

function makeService() {
  const prisma: any = { order: { findMany: jest.fn().mockResolvedValue([]) } };
  const service = new OrderService(prisma, {} as any);
  jest.spyOn(service as any, 'enrichOrders').mockImplementation(async (orders: any) => orders);
  const where = () => prisma.order.findMany.mock.calls[0][0].where;
  return { service, prisma, where };
}

describe('OrderService order list (openOrSince)', () => {
  it('returns every open order plus the orders created since the given time', async () => {
    const { service, where } = makeService();

    await service.findAll({ branchId: 'b1', openOrSince: '2026-12-12T17:00:00.000Z' });

    expect(where()).toEqual({
      branchId: 'b1',
      OR: [
        { status: { in: ['PENDING', 'CONFIRMED', 'PREPARING', 'READY'] } },
        { createdAt: { gte: new Date('2026-12-12T17:00:00.000Z') } },
      ],
    });
  });

  it('keeps the other filters alongside it', async () => {
    const { service, where } = makeService();

    await service.findAll({ branchId: 'b1', status: 'COMPLETED', openOrSince: '2026-12-12T17:00:00.000Z' });

    expect(where().status).toBe('COMPLETED');
    expect(where().OR).toHaveLength(2);
  });

  it('leaves the list unchanged when it is not asked for', async () => {
    const { service, where } = makeService();

    await service.findAll({ branchId: 'b1' });

    expect(where()).toEqual({ branchId: 'b1' });
  });

  it('refuses a value that is not a date', async () => {
    const { service, prisma } = makeService();

    await expect(service.findAll({ openOrSince: 'not-a-date' })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.order.findMany).not.toHaveBeenCalled();
  });
});
