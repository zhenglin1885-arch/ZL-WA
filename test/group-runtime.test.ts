import { defaultGroupState } from '../src/features/groups/types';

jest.mock('electron', () => ({ ipcRenderer: { invoke: jest.fn() } }));
jest.mock('../src/features/accountTools/bulkRuntime', () => ({
  ensureBulkLibrary: jest.fn(async () => {}),
}));

const { GroupRuntime } = require('../src/features/groups/runtime');

const { ipcRenderer } = jest.requireMock('electron');

const ownerId = '8613800000001@c.us';
const account = () => ({
  id: 'account-a',
  recipe: { id: 'whatsapp' },
  isEnabled: true,
  isHibernating: false,
  accountSnapshot: { status: 'online', ownerId, phone: '8613800000001' },
  unreadDirectMessageCount: 0,
  unreadIndirectMessageCount: 0,
  webview: {
    executeJavaScript: jest.fn<Promise<any>, [string]>(async () => ({
      status: 'online',
      ownerId,
      unreadMessages: 7,
    })),
  },
});
const runtimeFor = (...services: any[]) =>
  new GroupRuntime({ services: { all: services } } as any);

describe('group tools refresh', () => {
  beforeEach(() => {
    ipcRenderer.invoke.mockImplementation(async channel =>
      channel === 'group-tools-load' ? defaultGroupState() : undefined,
    );
  });
  it('matches only joined group IDs per account and deduplicates several invite codes for the same group', async () => {
    const first = account();
    first.webview.executeJavaScript.mockResolvedValue({
      resolvedGroup: { id: '10001@g.us', name: 'Group', member: true },
    } as any);
    const result = await runtimeFor(first).matchLinks(
      { accountId: first.id, accountName: 'A', ownerId },
      ['Abcdefghijklmnopqrstuv', 'BBBBBBBBBBBBBBBBBBBBBB'],
    );
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]).toMatchObject({
      accountId: first.id,
      ownerId,
      target: '10001@g.us',
    });
    expect(ipcRenderer.invoke).not.toHaveBeenCalledWith(
      'group-tools-save',
      expect.anything(),
    );
    expect(
      first.webview.executeJavaScript.mock.calls.every(
        ([code]) =>
          code.includes('resolveInvite') && !code.includes('"execute":true'),
      ),
    ).toBe(true);
  });
  it('reports unresolved, invalid and non-member links while retaining resolved groups', async () => {
    const first = account();
    first.webview.executeJavaScript
      .mockResolvedValueOnce({
        resolvedGroup: { id: '10001@g.us', name: 'Group', member: false },
      } as any)
      .mockResolvedValueOnce({
        status: 'failed',
        message: 'invalid_invite_code',
      } as any)
      .mockResolvedValueOnce({
        resolvedGroup: { id: '10002@g.us', name: 'Valid', member: true },
      } as any);
    const result = await runtimeFor(first).matchLinks(
      { accountId: first.id, accountName: 'A', ownerId },
      ['AAAAAAAAAAAAAAAAAAAAAA', 'bad-link', 'BBBBBBBBBBBBBBBBBBBBBB'],
    );
    expect(result.groups.map(g => g.target)).toEqual(['10002@g.us']);
    expect(result.issues).toHaveLength(2);
  });
  it('discards a cancelled link selection and stops further queries after a rate limit', async () => {
    const first = account();
    let current = true;
    first.webview.executeJavaScript.mockImplementationOnce(async () => {
      current = false;
      return {
        resolvedGroup: { id: '10001@g.us', name: 'Group', member: true },
      };
    });
    const runtime = runtimeFor(first);
    const target = { accountId: first.id, accountName: 'A', ownerId };
    expect(
      await runtime.matchLinks(
        target,
        ['AAAAAAAAAAAAAAAAAAAAAA'],
        () => current,
      ),
    ).toEqual({ groups: [], issues: [] });
    first.webview.executeJavaScript.mockClear();
    first.webview.executeJavaScript.mockResolvedValue({
      status: 'failed',
      rateLimited: true,
      message: 'rate-overlimit',
    } as any);
    const limited = await runtime.matchLinks(target, [
      'AAAAAAAAAAAAAAAAAAAAAA',
      'BBBBBBBBBBBBBBBBBBBBBB',
    ]);
    expect(limited.groups).toEqual([]);
    expect(first.webview.executeJavaScript).toHaveBeenCalledTimes(1);
  });
  it('actually rereads enabled awake WhatsApp accounts and updates their unread state', async () => {
    const first = account();
    const sleeping = { ...account(), isHibernating: true };
    const disabled = { ...account(), isEnabled: false };
    const other = { ...account(), recipe: { id: 'telegram' } };
    expect(
      await runtimeFor(first, sleeping, disabled, other).refreshAccounts(),
    ).toEqual({ refreshed: 1, failed: 0 });
    expect(first.webview.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(first.unreadDirectMessageCount).toBe(7);
    for (const skipped of [sleeping, disabled, other])
      expect(skipped.webview.executeJavaScript).not.toHaveBeenCalled();
  });
  it('preserves historical identity on logout and reports individual refresh errors', async () => {
    const first = account();
    first.webview.executeJavaScript.mockResolvedValue({
      status: 'logged-out',
    } as any);
    const failed = account();
    failed.webview.executeJavaScript.mockRejectedValue(new Error('offline'));
    expect(await runtimeFor(first, failed).refreshAccounts()).toEqual({
      refreshed: 1,
      failed: 1,
    });
    expect(first.accountSnapshot).toMatchObject({
      status: 'logged-out',
      phone: '8613800000001',
    });
  });
  it('ignores a stale refresh result after the account view changes', async () => {
    const first = account();
    const old = first.accountSnapshot;
    first.webview.executeJavaScript.mockImplementation(async () => {
      first.webview = account().webview;
      return { status: 'logged-out' } as any;
    });
    expect(await runtimeFor(first).refreshAccounts()).toEqual({
      refreshed: 0,
      failed: 1,
    });
    expect(first.accountSnapshot).toBe(old);
  });
  it('keeps inventory errors readable and avoids further list calls during a persisted speech cooldown', async () => {
    const first = account();
    first.webview.executeJavaScript.mockResolvedValue({
      status: 'uncertain',
      rateLimited: true,
      message: 'WhatsApp 服务器限流（rate-overlimit）',
    } as any);
    const runtime = runtimeFor(first);
    const target = { accountId: first.id, accountName: 'A', ownerId };
    await expect(runtime.list(target)).rejects.toThrow('服务器限流');
    expect(first.webview.executeJavaScript).toHaveBeenCalledTimes(1);
    await expect(runtime.list(target)).rejects.toThrow('已暂停');
    expect(first.webview.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(
      'group-tools-save',
      expect.objectContaining({
        speechCooldowns: expect.objectContaining({
          [ownerId]: expect.any(Object),
        }),
      }),
    );
  });
  it('times out a stalled group read so another refresh can be attempted', async () => {
    jest.useFakeTimers();
    try {
      const first = account();
      first.webview.executeJavaScript.mockImplementationOnce(
        () => new Promise(() => {}),
      );
      const runtime = runtimeFor(first);
      const target = { accountId: first.id, accountName: 'A', ownerId };
      const failed = runtime.list(target).then(
        () => '',
        error => error.message,
      );
      await jest.advanceTimersByTimeAsync(30_000);
      expect(await failed).toContain('读取群组超时');
      first.webview.executeJavaScript.mockResolvedValue({
        groups: [
          { id: '10001@g.us', name: 'Group', admin: true, announce: false },
        ],
      } as any);
      expect(await runtime.list(target)).toMatchObject([
        { target: '10001@g.us' },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });
});
