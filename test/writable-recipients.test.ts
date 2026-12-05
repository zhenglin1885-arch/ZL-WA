import { listWritableRecipients } from '../src/features/accountTools/writableRecipients';

describe('server-confirmed writable recipients', () => {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  let page: any;
  let inventory: any[];
  let chats: any[];
  let admin: boolean;
  let owner: string;
  const local = () =>
    chats
      .filter(c => !c.isReadOnly)
      .map(c => ({
        id: c.id._serialized,
        name: c.name,
        group: c.id.server === 'g.us',
        archived: Boolean(c.archive),
        contact: false,
      }));
  const group = (id: number, announce: boolean) => ({
    id: { _serialized: `${id}@g.us`, server: 'g.us' },
    subject: `test${id}`,
    announce,
  });
  beforeEach(() => {
    owner = '11111@c.us';
    admin = true;
    inventory = [
      ...Array.from({ length: 6 }, (_, i) => group(10_000 + i, false)),
      ...Array.from({ length: 5 }, (_, i) => group(20_000 + i, true)),
    ];
    chats = inventory.map(g => ({
      id: g.id,
      name: g.subject,
      isReadOnly: g.announce,
      groupMetadata: { announce: g.announce },
    }));
    page = {
      require: (name: string) =>
        name === 'WAWebCollections'
          ? { Chat: { models: chats } }
          : { getMaybeMePnUser: () => owner },
      WPP: {
        isReady: true,
        whatsapp: {
          functions: { queryAllGroups: jest.fn(async () => inventory) },
          GroupMetadataStore: {
            update: jest.fn(async (id: any) => ({
              id: typeof id === 'string' ? id : id._serialized,
              announce: true,
              participants: { iAmMember: () => true, iAmAdmin: () => admin },
            })),
          },
        },
      },
    };
    for (const [name, value] of Object.entries({
      window: page,
      location: { hostname: 'web.whatsapp.com' },
    })) {
      originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, { value, configurable: true });
    }
  });
  afterEach(() => {
    for (const [name, d] of originals) {
      if (d) Object.defineProperty(globalThis, name, d);
      else Reflect.deleteProperty(globalThis, name);
    }
    originals.clear();
  });
  it('includes all five admin-only groups even with stale read-only chat records', async () => {
    const result = await listWritableRecipients(owner, local);
    expect(result.recipients).toHaveLength(11);
    expect(result.recipients.filter(r => r.id.startsWith('2000'))).toHaveLength(
      5,
    );
    expect(result.unconfirmedGroups).toBe(0);
    expect(page.WPP.whatsapp.GroupMetadataStore.update).toHaveBeenCalledTimes(
      5,
    );
  });
  it('includes admin-only groups absent from the local chat collection', async () => {
    chats = chats.slice(0, 6);
    const result = await listWritableRecipients(owner, local);
    expect(result.recipients).toHaveLength(11);
  });
  it('separately excludes the five closed groups for a non-admin account and detects role changes', async () => {
    const administrator = await listWritableRecipients(owner, local);
    expect(administrator.recipients).toHaveLength(11);
    admin = false;
    page.WPP.group = {
      iAmMember: async () => true,
      iAmAdmin: async () => false,
    };
    const member = await listWritableRecipients(owner, local);
    expect(member.recipients).toHaveLength(6);
    expect(member.unconfirmedGroups).toBe(0);
    admin = true;
    const promoted = await listWritableRecipients(owner, local);
    expect(promoted.recipients).toHaveLength(11);
  });
  it('matches device-qualified LID administrator records for the selected account', async () => {
    page.WPP.conn = { getMyUserLid: () => '77777@lid' };
    page.WPP.whatsapp.GroupMetadataStore.update.mockImplementation(
      async (id: string) => ({
        id,
        announce: true,
        participants: [{ id: '77777:4@lid', isAdmin: true }],
      }),
    );
    const result = await listWritableRecipients(owner, local);
    expect(result.recipients).toHaveLength(11);
    expect(result.unconfirmedGroups).toBe(0);
  });
  it('uses refreshed member permissions over stale SDK administrator flags', async () => {
    admin = false;
    page.WPP.group = {
      iAmMember: async () => true,
      iAmAdmin: jest.fn(async () => true),
    };
    const result = await listWritableRecipients(owner, local);
    expect(result.recipients).toHaveLength(6);
    expect(result.unconfirmedGroups).toBe(0);
    expect(page.WPP.group.iAmAdmin).not.toHaveBeenCalled();
  });
  it('reports unresolved permissions instead of silently omitting groups', async () => {
    page.WPP.whatsapp.GroupMetadataStore.update.mockRejectedValue(
      new Error('unavailable'),
    );
    const result = await listWritableRecipients(owner, local);
    expect(result.recipients).toHaveLength(6);
    expect(result.unconfirmedGroups).toBe(5);
  });
  it('preserves private chats and archive flags and excludes groups absent from server membership', async () => {
    chats.push({
      id: { _serialized: '33333@lid', server: 'lid' },
      name: 'private',
      archive: true,
    });
    chats[6].archive = true;
    chats.push({
      id: { _serialized: '99999@g.us', server: 'g.us' },
      name: 'departed',
    });
    const result = await listWritableRecipients(owner, local);
    expect(result.recipients.find(r => r.id === '33333@lid')).toMatchObject({
      group: false,
      archived: true,
    });
    expect(result.recipients.find(r => r.id === '20000@g.us')).toMatchObject({
      archived: true,
    });
    expect(result.recipients.some(r => r.id === '99999@g.us')).toBe(false);
  });
  it('rejects an account switch while reading the server list', async () => {
    page.WPP.whatsapp.functions.queryAllGroups.mockImplementation(async () => {
      owner = '22222@c.us';
      return inventory;
    });
    await expect(listWritableRecipients('11111@c.us', local)).rejects.toThrow(
      '身份已变化',
    );
  });
});
