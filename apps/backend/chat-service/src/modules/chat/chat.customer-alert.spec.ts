import { ChatController } from './chat.controller';
import { ChatGateway } from './chat.gateway';
import { ChatService } from './chat.service';

const SESSION = { id: 'chat-1', branchId: 'branch-a', tableId: 'table-51' };

function makeGateway() {
  const chatService = {
    getSessionById: jest.fn().mockResolvedValue(SESSION),
    createMessage: jest.fn(async (input: any) => ({ id: 'msg-1', ...input })),
  };
  const router = { dispatch: jest.fn().mockResolvedValue(undefined) };
  const gateway = new ChatGateway(chatService as any, { register: jest.fn() } as any, {} as any, router as any);
  const emit = jest.fn();
  gateway.server = { to: jest.fn(() => ({ emit })) } as any;
  return { gateway, chatService, router };
}

const clientFor = (data: Record<string, unknown> = {}) => ({ data, emit: jest.fn() }) as any;

describe('ChatGateway.notifyStaffOfCustomerMessage', () => {
  it('turns a customer chat message into a CHAT_MESSAGE staff notification', async () => {
    const { gateway, router } = makeGateway();

    await gateway.notifyStaffOfCustomerMessage(SESSION, { id: 'msg-1', senderName: 'hung', content: 'hi' });

    expect(router.dispatch).toHaveBeenCalledWith({
      id: 'CHAT_MESSAGE:msg-1',
      type: 'CHAT_MESSAGE',
      title: 'Tin nhắn khách',
      message: 'hung: hi',
      branchId: 'branch-a',
      tableId: 'table-51',
      chatId: 'chat-1',
      messageId: 'msg-1',
    });
  });

  it('turns a [CALL_STAFF] message into a CALL_STAFF notification without the marker', async () => {
    const { gateway, router } = makeGateway();

    await gateway.notifyStaffOfCustomerMessage(SESSION, {
      id: 'msg-2',
      senderName: 'Bàn 51',
      content: '[CALL_STAFF] Cần hỗ trợ',
    });

    expect(router.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'CALL_STAFF:msg-2',
        type: 'CALL_STAFF',
        title: 'Khách gọi phục vụ',
        message: 'Bàn 51: Cần hỗ trợ',
      }),
    );
  });

  it('cuts long messages to a short preview', async () => {
    const { gateway, router } = makeGateway();

    await gateway.notifyStaffOfCustomerMessage(SESSION, { id: 'msg-3', senderName: '', content: 'a'.repeat(300) });

    const sent = router.dispatch.mock.calls[0][0];
    expect(sent.message).toHaveLength(120);
    expect(sent.message.endsWith('...')).toBe(true);
  });

  it('does not throw when the notification cannot be sent', async () => {
    const { gateway, router } = makeGateway();
    router.dispatch.mockRejectedValueOnce(new Error('redis down'));

    await expect(
      gateway.notifyStaffOfCustomerMessage(SESSION, { id: 'msg-4', senderName: 'hung', content: 'hi' }),
    ).resolves.toBeUndefined();
  });
});

describe('ChatGateway.handleSendMessage staff alerts', () => {
  it('alerts staff when a customer sends a message over the socket', async () => {
    const { gateway, router } = makeGateway();

    await gateway.handleSendMessage(clientFor(), {
      sessionId: 'chat-1',
      content: 'cho xin menu',
      senderType: 'CUSTOMER',
      senderName: 'hung',
    });

    expect(router.dispatch).toHaveBeenCalledTimes(1);
    expect(router.dispatch.mock.calls[0][0]).toMatchObject({ type: 'CHAT_MESSAGE', message: 'hung: cho xin menu' });
  });

  it('does not alert staff about their own replies', async () => {
    const { gateway, router } = makeGateway();

    await gateway.handleSendMessage(clientFor({ isStaff: true, role: 'WAITER', branchId: 'branch-a' }), {
      sessionId: 'chat-1',
      content: 'dạ',
      senderType: 'STAFF',
      senderName: 'Waiter Test',
    });

    expect(router.dispatch).not.toHaveBeenCalled();
  });
});

describe('ChatController.sendMessage staff alerts', () => {
  function makeController() {
    const chatService = {
      createMessage: jest.fn(async (input: any) => ({ id: 'msg-9', ...input })),
      getSessionById: jest.fn().mockResolvedValue(SESSION),
    };
    const chatGateway = { emitMessageToSession: jest.fn(), notifyStaffOfCustomerMessage: jest.fn() };
    const controller = new ChatController(chatService as any, chatGateway as any, {} as any, {} as any, {} as any, {} as any);
    return { controller, chatGateway };
  }

  it('alerts staff when table-service posts a call-staff message', async () => {
    const { controller, chatGateway } = makeController();

    await controller.sendMessage('chat-1', { senderType: 'CUSTOMER', senderName: 'Bàn 51', content: '[CALL_STAFF] Cần hỗ trợ' });

    expect(chatGateway.notifyStaffOfCustomerMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ id: 'msg-9', content: '[CALL_STAFF] Cần hỗ trợ' }),
    );
  });

  it('does not alert for staff messages', async () => {
    const { controller, chatGateway } = makeController();

    await controller.sendMessage('chat-1', { senderType: 'STAFF', senderName: 'Waiter', content: 'dạ' });

    expect(chatGateway.notifyStaffOfCustomerMessage).not.toHaveBeenCalled();
  });
});

describe('ChatService.logStaffNotification', () => {
  it('keeps customer chat messages in the bell history', async () => {
    const prisma = { notificationLog: { create: jest.fn().mockResolvedValue({}) } };
    const service = new ChatService(prisma as any, { get: () => undefined } as any);

    await service.logStaffNotification({
      type: 'CHAT_MESSAGE',
      title: 'Tin nhắn khách',
      message: 'hung: hi',
      branchId: 'branch-a',
      chatId: 'chat-1',
      tableId: 'table-51',
      messageId: 'msg-1',
    });

    expect(prisma.notificationLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ branchId: 'branch-a', type: 'CHAT_MESSAGE' }) }),
    );
  });
});
