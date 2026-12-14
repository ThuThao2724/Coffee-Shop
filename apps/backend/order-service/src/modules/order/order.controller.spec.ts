import { OrderController } from './order.controller';

describe('OrderController', () => {
  const orderService = {
    getMenu: jest.fn(),
    getBranchMenu: jest.fn(),
    activateBranchMenuItem: jest.fn(),
    updateBranchMenuItem: jest.fn(),
    removeBranchMenuItem: jest.fn(),
    listMenuCategories: jest.fn(),
    createMenuCategory: jest.fn(),
    updateMenuCategory: jest.fn(),
    deleteMenuCategory: jest.fn(),
    listMenuOptionGroups: jest.fn(),
    createMenuOptionGroup: jest.fn(),
    updateMenuOptionGroup: jest.fn(),
    deleteMenuOptionGroup: jest.fn(),
    createMenuOptionValue: jest.fn(),
    updateMenuOptionValue: jest.fn(),
    deleteMenuOptionValue: jest.fn(),
    listMenuItemsForAdmin: jest.fn(),
    createMenuItemForAdmin: jest.fn(),
    updateMenuItemForAdmin: jest.fn(),
    deleteMenuItemForAdmin: jest.fn(),
    listPromotions: jest.fn(),
    createPromotion: jest.fn(),
    updatePromotion: jest.fn(),
    disablePromotion: jest.fn(),
    create: jest.fn(),
    findAll: jest.fn(),
    hasActiveOrdersForTable: jest.fn(),
    transferOrMergeTables: jest.fn(),
    findCustomerHistory: jest.fn(),
    getCustomerRecommendations: jest.fn(),
    validatePromotion: jest.fn(),
    findOne: jest.fn(),
    updateStatus: jest.fn(),
    updateOrderItems: jest.fn(),
    updateCustomerOrderItems: jest.fn(),
    updateItemStatus: jest.fn(),
  };
  const kafkaService = {
    readiness: jest.fn(() => ({ configured: true, connected: true, required: false, lastError: null })),
  };

  const controller = new OrderController(orderService as any, kafkaService as any);

  beforeEach(() => {
    jest.clearAllMocks();
    orderService.findOne.mockResolvedValue({ id: 'o1', branchId: 'b1', status: 'PENDING', orderItems: [] });
  });

  it('returns health payload', () => {
    const result = controller.health();
    expect(result.service).toBe('order-service');
    expect(result.status).toBe('ok');
    expect(typeof result.timestamp).toBe('string');
  });

  it('forwards menu query', () => {
    controller.getMenu('b1', 't1');
    expect(orderService.getMenu).toHaveBeenCalledWith({ branchId: 'b1', tableId: 't1' });
  });

  it('forwards branch menu management requests', () => {
    controller.getBranchMenu('b1', 't1');
    controller.activateBranchMenuItem('b1', 'm1', { price: 32000 } as any, 'MANAGER', 'b1');
    controller.updateBranchMenuItem('b1', 'm1', { is_available: false } as any, 'MANAGER', 'b1');
    controller.removeBranchMenuItem('b1', 'm1', 'MANAGER', 'b1');

    expect(orderService.getBranchMenu).toHaveBeenCalledWith('b1', 't1');
    expect(orderService.activateBranchMenuItem).toHaveBeenCalledWith('b1', 'm1', { price: 32000 }, { role: 'MANAGER', branchId: 'b1' });
    expect(orderService.updateBranchMenuItem).toHaveBeenCalledWith('b1', 'm1', { is_available: false }, { role: 'MANAGER', branchId: 'b1' });
    expect(orderService.removeBranchMenuItem).toHaveBeenCalledWith('b1', 'm1', { role: 'MANAGER', branchId: 'b1' });
  });

  it('rejects branch menu writes without a manager/admin role', () => {
    for (const role of [undefined, '', 'WAITER', 'CUSTOMER']) {
      expect(() => controller.activateBranchMenuItem('b1', 'm1', {} as any, role as any, 'b1')).toThrow('FORBIDDEN_ROLE');
      expect(() => controller.updateBranchMenuItem('b1', 'm1', {} as any, role as any, 'b1')).toThrow('FORBIDDEN_ROLE');
      expect(() => controller.removeBranchMenuItem('b1', 'm1', role as any, 'b1')).toThrow('FORBIDDEN_ROLE');
    }
  });

  it('forwards category management requests', () => {
    const createDto = { name: 'Coffee' };
    const updateDto = { name: 'Tea' };

    controller.listCategories('true', 'b1', 'ADMIN');
    controller.createCategory(createDto as any, 'ADMIN');
    controller.updateCategory('c1', updateDto as any, 'ADMIN');
    controller.deleteCategory('c1', 'ADMIN');

    expect(orderService.listMenuCategories).toHaveBeenCalledWith({ includeInactive: true, branchId: 'b1' });
    expect(orderService.createMenuCategory).toHaveBeenCalledWith(createDto);
    expect(orderService.updateMenuCategory).toHaveBeenCalledWith('c1', updateDto);
    expect(orderService.deleteMenuCategory).toHaveBeenCalledWith('c1');
  });

  it('forwards option group/value management requests', () => {
    const groupDto = { name: 'Size' };
    const groupUpdateDto = { name: 'Cup Size' };
    const valueDto = { value: 'L', priceDelta: 5000 };
    const valueUpdateDto = { value: 'XL' };

    controller.listOptionGroups('false', 'b2', 'ADMIN');
    controller.createOptionGroup(groupDto as any, 'ADMIN');
    controller.updateOptionGroup('g1', groupUpdateDto as any, 'ADMIN');
    controller.deleteOptionGroup('g1', 'ADMIN');
    controller.createOptionValue('g1', valueDto as any, 'ADMIN');
    controller.updateOptionValue('v1', valueUpdateDto as any, 'ADMIN');
    controller.deleteOptionValue('v1', 'ADMIN');

    expect(orderService.listMenuOptionGroups).toHaveBeenCalledWith({ includeInactive: false, branchId: 'b2' });
    expect(orderService.createMenuOptionGroup).toHaveBeenCalledWith(groupDto);
    expect(orderService.updateMenuOptionGroup).toHaveBeenCalledWith('g1', groupUpdateDto);
    expect(orderService.deleteMenuOptionGroup).toHaveBeenCalledWith('g1');
    expect(orderService.createMenuOptionValue).toHaveBeenCalledWith('g1', valueDto);
    expect(orderService.updateMenuOptionValue).toHaveBeenCalledWith('v1', valueUpdateDto);
    expect(orderService.deleteMenuOptionValue).toHaveBeenCalledWith('v1');
  });

  it('forwards menu item management requests', () => {
    const createDto = { name: 'Latte' };
    const updateDto = { name: 'Iced Latte' };

    controller.listMenuItems('latte', 'cat1', 'true', 'branch1', 'MANAGER', 'branch1');
    controller.createMenuItem(createDto as any, 'MANAGER', 'branch1');
    controller.updateMenuItem('m1', updateDto as any, 'MANAGER', 'branch1');
    controller.deleteMenuItem('m1', 'MANAGER', 'branch1');

    expect(orderService.listMenuItemsForAdmin).toHaveBeenCalledWith({
      keyword: 'latte',
      categoryId: 'cat1',
      includeInactive: true,
      branchId: 'branch1',
    }, { role: 'MANAGER', branchId: 'branch1' });
    expect(orderService.createMenuItemForAdmin).toHaveBeenCalledWith(createDto, { role: 'MANAGER', branchId: 'branch1' });
    expect(orderService.updateMenuItemForAdmin).toHaveBeenCalledWith('m1', updateDto, { role: 'MANAGER', branchId: 'branch1' });
    expect(orderService.deleteMenuItemForAdmin).toHaveBeenCalledWith('m1', { role: 'MANAGER', branchId: 'branch1' });
  });

  it('forwards promotion management requests', () => {
    const createDto = { code: 'PROMO10' };
    const updateDto = { description: 'updated' };
    const queryDto = { keyword: 'promo' };

    controller.listPromotions(queryDto as any, 'MANAGER');
    controller.createPromotion(createDto as any, 'MANAGER');
    controller.updatePromotion('p1', updateDto as any, 'MANAGER');
    controller.disablePromotion('p1', 'MANAGER');

    expect(orderService.listPromotions).toHaveBeenCalledWith(queryDto);
    expect(orderService.createPromotion).toHaveBeenCalledWith(createDto);
    expect(orderService.updatePromotion).toHaveBeenCalledWith('p1', updateDto);
    expect(orderService.disablePromotion).toHaveBeenCalledWith('p1');
  });

  it('forwards order requests', async () => {
    const createOrderDto = { tableId: 't1', items: [] };
    const tableActionDto = { fromTableId: 't1', toTableId: 't2' };
    const staffItemsDto = { items: [] };
    const customerItemsDto = { items: [] };
    const statusDto = { status: 'PREPARING' };

    controller.create(createOrderDto as any);
    controller.findAll('t1', 'PENDING', '2026-01-01', '2026-01-31', 'b1', 'MANAGER', 'b1', '2026-12-12T17:00:00.000Z');
    controller.hasActiveOrdersForTable('t1');
    controller.transferOrMergeTables(tableActionDto as any, 'WAITER');
    controller.getCustomerHistory(undefined, 'CUSTOMER', 'c1', 'someone-else', '5');
    controller.getCustomerRecommendations('CUSTOMER', 'c1', 'b1', 't1', '6');
    controller.findOne('o1');
    await controller.updateStatus('o1', statusDto as any, 'MANAGER', 'b1');
    await controller.updateItems('o1', staffItemsDto as any, 'WAITER', 'b1');
    controller.updateCustomerItems('o1', customerItemsDto as any);
    await controller.updateItemStatus('o1', 'i1', 'DONE', 'BARISTA', 'b1');

    expect(orderService.create).toHaveBeenCalledWith(createOrderDto, undefined);
    expect(orderService.findAll).toHaveBeenCalledWith({
      tableId: 't1',
      status: 'PENDING',
      dateFrom: '2026-01-01',
      dateTo: '2026-01-31',
      branchId: 'b1',
      openOrSince: '2026-12-12T17:00:00.000Z',
    });
    expect(orderService.hasActiveOrdersForTable).toHaveBeenCalledWith('t1');
    expect(orderService.transferOrMergeTables).toHaveBeenCalledWith(tableActionDto);
    expect(orderService.findCustomerHistory).toHaveBeenCalledWith({ customerId: 'c1', limit: 5 });
    expect(orderService.getCustomerRecommendations).toHaveBeenCalledWith({
      customerId: 'c1',
      branchId: 'b1',
      tableId: 't1',
      limit: 6,
    });
    expect(orderService.findOne).toHaveBeenCalledWith('o1');
    expect(orderService.updateStatus).toHaveBeenCalledWith('o1', statusDto);
    expect(orderService.updateOrderItems).toHaveBeenCalledWith('o1', staffItemsDto);
    expect(orderService.updateCustomerOrderItems).toHaveBeenCalledWith('o1', customerItemsDto);
    expect(orderService.updateItemStatus).toHaveBeenCalledWith('o1', 'i1', 'DONE');
  });

  it('returns invalid response when promotion code missing', () => {
    const result = controller.validatePromotion(undefined, '10000', 'm1,m2', 'b1', 't1');
    expect(result).toEqual({ valid: false, message: 'Missing code' });
    expect(orderService.validatePromotion).not.toHaveBeenCalled();
  });

  it('parses promotion params and calls service', () => {
    controller.validatePromotion('PROMO10', '120000', 'm1, m2,,m3', 'b1', 't1');
    expect(orderService.validatePromotion).toHaveBeenCalledWith('PROMO10', 120000, ['m1', 'm2', 'm3'], 'b1', 't1');
  });
  describe('role checks that must not depend on the gateway', () => {
    const forbidden = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return (error as Error).message;
      }
      return 'no error';
    };

    it.each([
      ['createCategory', () => controller.createCategory({} as any)],
      ['updateCategory', () => controller.updateCategory('c1', {} as any)],
      ['deleteCategory', () => controller.deleteCategory('c1')],
      ['createOptionGroup', () => controller.createOptionGroup({} as any)],
      ['deleteOptionValue', () => controller.deleteOptionValue('v1')],
      ['createMenuItem', () => controller.createMenuItem({} as any, undefined, undefined)],
      ['updateMenuItem', () => controller.updateMenuItem('m1', {} as any, undefined, undefined)],
      ['deleteMenuItem', () => controller.deleteMenuItem('m1', undefined, undefined)],
      ['uploadMenuImage', () => controller.uploadMenuImage({ mimetype: 'image/png', size: 1, buffer: Buffer.from('x') })],
      ['listPromotions', () => controller.listPromotions({} as any)],
      ['createPromotion', () => controller.createPromotion({} as any)],
      ['updatePromotion', () => controller.updatePromotion('p1', {} as any)],
      ['disablePromotion', () => controller.disablePromotion('p1')],
      ['transferOrMergeTables', () => controller.transferOrMergeTables({} as any)],
    ])('%s rejects a request that carries no role', (_name, call) => {
      expect(forbidden(call as () => unknown)).toBe('FORBIDDEN_ROLE');
    });

    it('menu and promotion management rejects staff below MANAGER', () => {
      for (const role of ['WAITER', 'BARISTA', 'STAFF', 'CUSTOMER']) {
        expect(forbidden(() => controller.createPromotion({} as any, role))).toBe('FORBIDDEN_ROLE');
        expect(forbidden(() => controller.updateMenuItem('m1', {} as any, role, 'b1'))).toBe('FORBIDDEN_ROLE');
      }
      expect(orderService.createPromotion).not.toHaveBeenCalled();
      expect(orderService.updateMenuItemForAdmin).not.toHaveBeenCalled();
    });

    it('table transfer rejects customers and baristas', () => {
      expect(forbidden(() => controller.transferOrMergeTables({} as any, 'CUSTOMER'))).toBe('FORBIDDEN_ROLE');
      expect(forbidden(() => controller.transferOrMergeTables({} as any, 'BARISTA'))).toBe('FORBIDDEN_ROLE');
      expect(orderService.transferOrMergeTables).not.toHaveBeenCalled();
    });
  });

  describe('customer order history', () => {
    const INTERNAL = 'internal-token-for-tests';
    let savedToken: string | undefined;

    beforeAll(() => {
      savedToken = process.env.INTERNAL_SERVICE_TOKEN;
      process.env.INTERNAL_SERVICE_TOKEN = INTERNAL;
    });
    afterAll(() => {
      if (savedToken === undefined) delete process.env.INTERNAL_SERVICE_TOKEN;
      else process.env.INTERNAL_SERVICE_TOKEN = savedToken;
    });

    const errorOf = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return (error as Error).message;
      }
      return 'no error';
    };

    it('returns only the signed-in customer\'s orders, whatever customer the query names', () => {
      controller.getCustomerHistory('Bearer customer-jwt', 'CUSTOMER', 'cust-1', 'cust-2', '10');
      expect(orderService.findCustomerHistory).toHaveBeenCalledWith({ customerId: 'cust-1', limit: 10 });
    });

    it('refuses anonymous callers and staff, so nobody can look a customer up by id', () => {
      expect(errorOf(() => controller.getCustomerHistory(undefined, undefined, undefined, 'cust-2'))).toBe('FORBIDDEN_ROLE');
      expect(errorOf(() => controller.getCustomerHistory('Bearer staff-jwt', 'MANAGER', 'u1', 'cust-2'))).toBe('FORBIDDEN_ROLE');
      expect(errorOf(() => controller.getCustomerHistory('Bearer x', 'CUSTOMER', '  ', 'cust-2'))).toBe('MISSING_ACTOR');
      expect(orderService.findCustomerHistory).not.toHaveBeenCalled();
    });

    it('lets user-service ask for a customer it has authenticated, with the internal token', () => {
      controller.getCustomerHistory(`Bearer ${INTERNAL}`, undefined, undefined, 'cust-2', '20');
      expect(orderService.findCustomerHistory).toHaveBeenCalledWith({ customerId: 'cust-2', limit: 20 });
    });

    it('does not take a wrong or partial internal token for the real one', () => {
      for (const header of [`Bearer ${INTERNAL}x`, `Bearer ${INTERNAL.slice(0, -1)}`, INTERNAL, 'Bearer ']) {
        expect(errorOf(() => controller.getCustomerHistory(header, undefined, undefined, 'cust-2'))).toBe('FORBIDDEN_ROLE');
      }
      expect(orderService.findCustomerHistory).not.toHaveBeenCalled();
    });
  });

  describe('menu recommendations', () => {
    it('uses the signed-in customer\'s own history', () => {
      controller.getCustomerRecommendations('customer', ' cust-1 ', 'b1', 't1', '6');
      expect(orderService.getCustomerRecommendations).toHaveBeenCalledWith({
        customerId: 'cust-1',
        branchId: 'b1',
        tableId: 't1',
        limit: 6,
      });
    });

    it('gives guests and staff popular items only, with no customer to look up', () => {
      controller.getCustomerRecommendations(undefined, undefined, 'b1', 't1');
      controller.getCustomerRecommendations('MANAGER', 'u1', 'b1', 't1');
      controller.getCustomerRecommendations('CUSTOMER', '  ', 'b1', 't1');
      for (const call of orderService.getCustomerRecommendations.mock.calls) {
        expect(call[0].customerId).toBeUndefined();
        expect(call[0]).not.toHaveProperty('email');
        expect(call[0]).not.toHaveProperty('phone');
      }
      expect(orderService.getCustomerRecommendations).toHaveBeenCalledTimes(3);
    });
  });
});
