import { BadRequestException } from '@nestjs/common';
import { OrderService } from './order.service';

/**
 * Regression tests for two bugs seen on the demo server:
 *  - A customer who pays by SePay right after ordering pays while the order is PENDING. Payment used to force
 *    PENDING -> COMPLETED, which the state machine refuses, so the order stayed PENDING and never reached the kitchen.
 *  - Creating or editing a menu item with a category failed with "Danh muc nay chi ap dung cho chi nhanh cu the",
 *    because the category was checked against no branch at all, and every category belongs to a branch.
 */

const BRANCH = '5771ec7d-56ec-4c1b-aa94-ea30a14e0528';
const OTHER_BRANCH = '104aeb39-4582-4b88-bbce-6fc17ee3b414';
const CATEGORY = { id: 'cat-yogurt', name: 'Yogurt', branchId: BRANCH };

function makeService() {
  const prisma: any = {
    order: { findUnique: jest.fn() },
    menuItem: { findUnique: jest.fn() },
    menuCategory: { findUnique: jest.fn() },
    $transaction: jest.fn(),
  };
  const service = new OrderService(prisma, {} as any);
  return { service, prisma };
}

describe('OrderService.confirmOrderPayment (prepaid QR orders)', () => {
  function setup(status: string) {
    const { service, prisma } = makeService();
    prisma.order.findUnique.mockResolvedValue({ id: 'order-1', status, totalAmount: 32000 });
    const updateStatus = jest
      .spyOn(service, 'updateStatus')
      .mockImplementation(async (_id: string, dto: any) => ({ id: 'order-1', status: dto.status }) as any);
    const findOne = jest.spyOn(service, 'findOne').mockResolvedValue({ id: 'order-1', status } as any);
    return { service, updateStatus, findOne };
  }

  it('confirms a PENDING order so it reaches the kitchen, instead of failing on PENDING -> COMPLETED', async () => {
    const { service, updateStatus } = setup('PENDING');
    const result = await service.confirmOrderPayment('order-1', { method: 'SEPAY', amount: 32000 });
    expect(updateStatus).toHaveBeenCalledTimes(1);
    expect(updateStatus).toHaveBeenCalledWith('order-1', { status: 'CONFIRMED' });
    expect(result).toMatchObject({ status: 'CONFIRMED', payment_status: 'PAID', payment_method: 'SEPAY', paid_amount: 32000 });
  });

  it('completes a READY order, as when staff take payment at the counter', async () => {
    const { service, updateStatus } = setup('READY');
    const result = await service.confirmOrderPayment('order-1', { method: 'CASH', amount: 32000 });
    expect(updateStatus).toHaveBeenCalledWith('order-1', { status: 'COMPLETED' });
    expect(result).toMatchObject({ status: 'COMPLETED', payment_status: 'PAID' });
  });

  it.each(['CONFIRMED', 'PREPARING'])('records payment on a %s order without changing its kitchen status', async (status) => {
    const { service, updateStatus, findOne } = setup(status);
    const result = await service.confirmOrderPayment('order-1', { method: 'SEPAY', amount: 32000 });
    expect(updateStatus).not.toHaveBeenCalled();
    expect(findOne).toHaveBeenCalledWith('order-1');
    expect(result).toMatchObject({ status, payment_status: 'PAID' });
  });

  it('refuses an order that is already COMPLETED', async () => {
    const { service, updateStatus } = setup('COMPLETED');
    await expect(service.confirmOrderPayment('order-1')).rejects.toThrow('ORDER_ALREADY_PAID');
    expect(updateStatus).not.toHaveBeenCalled();
  });

  it('refuses a CANCELLED order with a clear reason', async () => {
    const { service, updateStatus } = setup('CANCELLED');
    await expect(service.confirmOrderPayment('order-1')).rejects.toThrow('ORDER_CANCELLED');
    expect(updateStatus).not.toHaveBeenCalled();
  });
});

describe('OrderService menu category checks', () => {
  const STOP = new Error('STOP_AFTER_CATEGORY');

  it('checks the category against the branch the new item is created for', async () => {
    const { service } = makeService();
    const resolveCategory = jest.spyOn(service as any, 'resolveCategory').mockRejectedValue(STOP);

    await expect(
      service.createMenuItemForAdmin({ name: 'TEST', price: 1000, available: false, branchId: BRANCH, categoryId: CATEGORY.id } as any, {
        role: 'ADMIN',
      } as any),
    ).rejects.toBe(STOP);

    expect(resolveCategory).toHaveBeenCalledWith(CATEGORY.id, BRANCH);
  });

  it('checks a changed category against the branch of the item being edited', async () => {
    const { service, prisma } = makeService();
    prisma.menuItem.findUnique.mockResolvedValue({ id: 'item-1', price: 1000, categoryId: null, available: false, _count: { ingredients: 0 } });
    const resolveCategory = jest.spyOn(service as any, 'resolveCategory').mockRejectedValue(STOP);

    await expect(
      service.updateMenuItemForAdmin('item-1', { name: 'TEST', available: false, branchId: BRANCH, categoryId: CATEGORY.id } as any, {
        role: 'ADMIN',
      } as any),
    ).rejects.toBe(STOP);

    expect(resolveCategory).toHaveBeenCalledWith(CATEGORY.id, BRANCH);
  });

  it('does not re-check an unchanged category, so saving other fields never fails on it', async () => {
    const { service, prisma } = makeService();
    prisma.menuItem.findUnique.mockResolvedValue({
      id: 'item-1',
      price: 1000,
      categoryId: CATEGORY.id,
      available: false,
      _count: { ingredients: 0 },
    });
    prisma.$transaction.mockRejectedValue(STOP);
    const resolveCategory = jest.spyOn(service as any, 'resolveCategory');

    // No branch selected ("Tat ca chi nhanh"): before the fix this failed on the item's own category.
    await expect(
      service.updateMenuItemForAdmin('item-1', { name: 'TEST renamed', available: false, categoryId: CATEGORY.id } as any, {
        role: 'ADMIN',
      } as any),
    ).rejects.toBe(STOP);

    expect(resolveCategory).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  describe('resolveCategory', () => {
    function resolve(branchId: string | null | undefined) {
      const { service, prisma } = makeService();
      prisma.menuCategory.findUnique.mockResolvedValue(CATEGORY);
      return (service as any).resolveCategory(CATEGORY.id, branchId);
    }

    it('accepts a branch category for an item of that branch', async () => {
      await expect(resolve(BRANCH)).resolves.toEqual(CATEGORY);
    });

    it('still refuses a category of another branch', async () => {
      await expect(resolve(OTHER_BRANCH)).rejects.toThrow(new BadRequestException('Danh muc khong thuoc chi nhanh duoc chon'));
    });

    it('still refuses a branch category for an item saved for every branch', async () => {
      await expect(resolve(null)).rejects.toThrow('Danh muc nay chi ap dung cho chi nhanh cu the');
    });
  });
});
