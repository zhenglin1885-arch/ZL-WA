import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureChat } from '../src/features/chatBackup/guest';
import ChatBackup from '../src/electron/ChatBackup';
import StartupQueue from '../src/features/accounts/StartupQueue';
import {
  backupDay,
  defaultBackupConfig,
  validateBackupConfig,
  validateBackupPacket,
} from '../src/features/chatBackup/types';

const codec = {
  encrypt: (v: string) => Buffer.from(`wrapped:${v}`),
  decrypt: (v: Buffer) => v.toString().slice(8),
};
const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII=';
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zl-backup-test-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
const packet = (time = Date.now()) => ({
  ownerId: '123456789@c.us',
  accountName: 'Account',
  chatId: '987654321@c.us',
  chatName: '<script>alert(1)</script>',
  messages: [
    {
      id: 'message-one',
      time,
      sender: 'Sender',
      outgoing: false,
      text: 'private-message<&>',
      translation: 'private-translation',
      image: png,
      hasImage: true,
    },
  ],
});
function create() {
  return new ChatBackup(join(dir, 'data'), codec, join(dir, 'exports'));
}
test('encrypts text, translations and images; deduplicates and isolates accounts and owners', () => {
  const store = create();
  const p = packet();
  store.ingest('account-a', p);
  store.ingest('account-a', p);
  expect(store.state().stats.messages).toBe(1);
  store.ingest('account-b', p);
  store.ingest('account-a', { ...p, ownerId: '111111111@c.us' });
  expect(store.state().stats.messages).toBe(3);
  for (const name of readdirSync(join(dir, 'data')).filter(
    n => n.endsWith('.enc') || n.endsWith('.png'),
  )) {
    const bytes = readFileSync(join(dir, 'data', name));
    expect(bytes.includes(Buffer.from('private-message'))).toBe(false);
    expect(bytes.includes(Buffer.from('private-translation'))).toBe(false);
    expect(
      bytes
        .subarray(0, 8)
        .equals(Buffer.from(png.split(',')[1], 'base64').subarray(0, 8)),
    ).toBe(false);
  }
  expect(create().state().stats.messages).toBe(3);
});
test('exports escaped offline HTML, correct per-chat links, translations and original image bytes', async () => {
  const store = create();
  const p = packet();
  store.ingest('account-a', p);
  store.ingest('account-a', {
    ...p,
    messages: [{ ...p.messages[0], id: 'message-two', text: 'second' }],
  });
  const index = await store.export('all');
  const html = readFileSync(index, 'utf8');
  expect(html).toContain('目录');
  const folder = readdirSync(join(dir, 'exports')).find(
    n => n !== '目录.html',
  )!;
  const location = join(dir, 'exports', folder, '全部聊天记录');
  const name = readdirSync(location).find(
    n => n.endsWith('.html') && n !== '目录.html',
  )!;
  const chat = readFileSync(join(location, name), 'utf8');
  expect(chat).toContain('private-message&lt;&amp;&gt;');
  expect(chat).toContain('private-translation');
  expect(chat).not.toContain('<script>');
  expect(chat).not.toContain('</article>,<article');
  expect(chat).toContain('href="目录.html"');
  expect(chat).toContain(`src="${png}"`);
  expect(readdirSync(location).every(n => n.endsWith('.html'))).toBe(true);
  expect(
    readFileSync(join(dir, 'exports', folder, '目录.html'), 'utf8'),
  ).toContain(encodeURIComponent('全部聊天记录'));
  expect(html).toContain(encodeURIComponent(folder));
});
test('never overwrites encrypted data when the OS key cannot be decrypted or index is damaged', () => {
  const store = create();
  store.ingest('account', packet());
  const file = join(dir, 'data', 'index.enc');
  const original = readFileSync(file);
  const locked = new ChatBackup(
    join(dir, 'data'),
    {
      ...codec,
      decrypt: () => {
        throw new Error('locked');
      },
    },
    join(dir, 'exports'),
  );
  expect(locked.state().stats.error).toBeTruthy();
  expect(() => locked.ingest('account', packet())).toThrow();
  expect(readFileSync(file)).toEqual(original);
  writeFileSync(file, Buffer.from('corrupt'));
  expect(create().state().stats.error).toBeTruthy();
  expect(readFileSync(file).toString()).toBe('corrupt');
});
test('catches up missed daily exports and only prunes local expired messages', async () => {
  const store = create();
  const now = new Date(2026, 9, 23, 23, 31).getTime();
  const old = now - 2 * 86_400_000;
  store.configure({ ...store.config, retentionDays: 0 });
  store.ingest('account', packet(old));
  await store.catchUp(now);
  const folder = readdirSync(join(dir, 'exports')).find(
    n => n !== '目录.html',
  )!;
  const index = join(dir, 'exports', folder, backupDay(now), '目录.html');
  expect(existsSync(join(dir, 'exports', folder, backupDay(old)))).toBe(false);
  expect(readFileSync(index, 'utf8')).toContain('聊天记录目录');
  const first = store.state().stats.lastExport;
  await store.catchUp(now + 1000);
  expect(store.state().stats.lastExport).toBe(first);
  store.configure({ ...store.config, retentionDays: 7 });
  store.prune(now + 10 * 86_400_000);
  expect(store.state().stats.messages).toBe(0);
  expect(readFileSync(index, 'utf8')).toContain('聊天记录目录');
  expect(create().state().stats.messages).toBe(0);
});
const time = (day: number) => new Date(2026, 9, day, 12).getTime();
test('dated snapshots contain all earlier conversations, translations and images but exclude later messages', async () => {
  const store = create();
  const first = packet(time(21));
  store.ingest('account', {
    ...first,
    messages: [
      {
        ...first.messages[0],
        id: 'old',
        text: 'Earlier history',
        translation: '历史译文',
      },
      {
        ...first.messages[0],
        id: 'current',
        time: time(23),
        text: 'Snapshot day message',
      },
      {
        ...first.messages[0],
        id: 'future',
        time: time(24),
        text: 'Future message',
      },
    ],
  });
  store.ingest('account', {
    ...first,
    chatId: '100000000@c.us',
    chatName: 'Earlier conversation only',
    messages: [
      {
        ...first.messages[0],
        id: 'old-other-chat',
        text: 'Earlier conversation text',
      },
    ],
  });
  store.ingest('second', {
    ...first,
    accountName: 'Other account',
    messages: [
      {
        ...first.messages[0],
        id: 'other-account',
        text: 'Other account private message',
      },
    ],
  });
  await store.export('2026-10-23');
  const root = join(dir, 'exports');
  const folder = readdirSync(root).find(name => name.startsWith('Account-'))!;
  const snapshot = join(root, folder, '2026-10-23');
  const files = readdirSync(snapshot).filter(name => name !== '目录.html');
  expect(files).toHaveLength(2);
  const contents = files
    .map(name => readFileSync(join(snapshot, name), 'utf8'))
    .join('');
  expect(contents).toContain('Earlier history');
  expect(contents).toContain('Snapshot day message');
  expect(contents).toContain('Earlier conversation text');
  expect(contents).toContain('历史译文');
  expect(contents).toContain(png);
  expect(contents).not.toContain('Future message');
  expect(contents).not.toContain('Other account private message');
  expect(readFileSync(join(snapshot, '目录.html'), 'utf8')).toContain(
    '截至 2026-10-23 的全部聊天记录',
  );
});

test('scheduled snapshots catch up once and refresh for newly synchronized earlier history', async () => {
  const store = create();
  const now = new Date(2026, 9, 24, 10).getTime();
  const p = packet(new Date(2026, 9, 21, 12).getTime());
  store.ingest('account', p);
  await store.catchUp(now);
  const root = join(dir, 'exports');
  const folder = readdirSync(root).find(name => name !== '目录.html')!;
  expect(readdirSync(join(root, folder))).toEqual(['2026-10-23', '目录.html']);
  const first = store.state().stats.lastExport;
  await store.catchUp(now + 1000);
  expect(store.state().stats.lastExport).toBe(first);
  store.ingest('account', {
    ...p,
    messages: [
      {
        ...p.messages[0],
        id: 'late-history',
        time: p.messages[0].time - 86_400_000,
        text: 'Newly synchronized old message',
      },
    ],
  });
  await store.catchUp(now + 2000);
  expect(store.state().stats.lastExport).not.toBe(first);
  const snapshot = join(root, folder, '2026-10-23');
  const file = readdirSync(snapshot).find(name => name !== '目录.html')!;
  expect(readFileSync(join(snapshot, file), 'utf8')).toContain(
    'Newly synchronized old message',
  );
  const refreshed = store.state().stats.lastExport;
  store.ingest('account', {
    ...p,
    messages: [
      {
        ...p.messages[0],
        id: 'today',
        time: now,
        text: 'Today message after cutoff',
      },
    ],
  });
  await store.catchUp(now + 3000);
  expect(store.state().stats.lastExport).toBe(refreshed);
});

test('rejects external image URLs and invalid packet IDs', () => {
  const p = packet();
  expect(() => validateBackupPacket({ ...p, chatId: '../bad' })).toThrow();
  expect(() =>
    validateBackupPacket({
      ...p,
      messages: [
        { ...p.messages[0], image: 'https://example.test/private.png' },
      ],
    }),
  ).toThrow();
});
test('starts at most two accounts in sidebar order, releases one slot per completion, handles removed accounts', () => {
  const queue = new StartupQueue(() => {});
  queue.update(['top', 'second', 'third', 'fourth']);
  expect([...queue.admitted]).toEqual(['top', 'second']);
  queue.complete('top');
  expect([...queue.admitted]).toEqual(['top', 'second', 'third']);
  queue.complete('top');
  expect(queue.admitted.has('fourth')).toBe(false);
  queue.update(['top', 'third', 'fourth']);
  expect(queue.admitted.has('fourth')).toBe(true);
  queue.complete('third');
  queue.complete('fourth');
  queue.update(['top', 'third', 'fourth', 'new']);
  expect(queue.admitted.has('new')).toBe(true);
});

test('new sessions bypass occupied startup slots without releasing or consuming them', () => {
  const queue = new StartupQueue(() => {});
  queue.update(['one', 'two', 'three', 'four']);
  const immediate = new Set(['new', 'another', 'sleeping']);
  queue.update(['one', 'two', 'three', 'four', 'new'], immediate);
  expect([...queue.admitted]).toEqual(['one', 'two', 'new']);
  queue.complete('new');
  expect(queue.admitted.has('three')).toBe(false);
  queue.update(['one', 'two', 'three', 'four', 'new', 'another'], immediate);
  expect(queue.admitted.has('another')).toBe(true);
  expect(queue.admitted.has('sleeping')).toBe(false);
  queue.complete('one');
  expect(queue.admitted.has('three')).toBe(true);
  expect(queue.admitted.has('four')).toBe(false);
  // Creation hints are not persisted; the next app instance starts only two.
  const restarted = new StartupQueue(() => {});
  restarted.update(['one', 'two', 'three', 'four', 'new', 'another']);
  expect([...restarted.admitted]).toEqual(['one', 'two']);
});

// The guest must only acknowledge messages once the host has saved them.
test('opened-chat capture retries unacknowledged writes, observes translations and rejects owner changes', async () => {
  const owner = '123456789@c.us';
  const chatId = '987654321@c.us';
  const id = `false_${chatId}_fixture`;
  const model = {
    id: { _serialized: id },
    t: Math.floor(Date.now() / 1000),
    body: 'original',
    type: 'chat',
  };
  let translation = 'translated';
  let currentOwner = owner;
  const node = {
    dataset: { id },
    cloneNode: () => ({
      querySelectorAll: () => [],
      querySelector: () => null,
    }),
    querySelector: (selector: string) =>
      selector === '[data-zl-translation-text]'
        ? { textContent: translation }
        : null,
  };
  const globals = globalThis as any;
  globals.window = {
    location: { hostname: 'web.whatsapp.com' },
    require: (name: string) =>
      name === 'WAWebUserPrefsMeUser'
        ? { getMaybeMePnUser: () => currentOwner }
        : undefined,
    WPP: {
      isReady: true,
      chat: { getActiveChat: () => ({ id: chatId, name: 'Official name' }) },
      whatsapp: { MsgStore: { get: () => model } },
    },
  };
  globals.document = {
    querySelector: () => null,
    querySelectorAll: () => [node],
  };
  const request = {
    ownerId: owner,
    accountName: 'Account',
    mode: 'opened' as const,
  };
  try {
    const first = await captureChat(request);
    expect(first.packet.accountPhone).toBe(owner.split('@')[0]);
    expect(first.packet.messages[0]).toMatchObject({
      text: 'original',
      translation: 'translated',
    });
    const retried = await captureChat(request);
    expect(retried.packet.messages).toHaveLength(1);
    await captureChat({ ...request, mode: 'ack', receipts: first.receipts });
    const acknowledged = await captureChat(request);
    expect(acknowledged.packet.messages).toHaveLength(0);
    translation = 'retranslated';
    const changed = await captureChat(request);
    expect(changed.packet.messages[0].translation).toBe('retranslated');
    currentOwner = '111111111@c.us';
    await expect(captureChat(request)).rejects.toThrow('账号身份已变化');
  } finally {
    delete globals.window;
    delete globals.document;
  }
});

test('does not delete retained data when committing an expiry update fails', () => {
  const store = create();
  store.ingest('account', packet());
  mkdirSync(join(dir, 'data', 'index.enc.tmp'));
  expect(() => store.prune(Date.now() + 400 * 86_400_000)).toThrow();
  expect(store.state().stats.messages).toBe(1);
  expect(create().state().stats.messages).toBe(1);
});

test('exports account-first folders isolating different accounts and login owners, with working date and full indexes', async () => {
  const store = create();
  const p = packet();
  store.ingest('account-a', p);
  store.ingest('account-b', { ...p, accountName: 'Second account' });
  store.ingest('account-a', { ...p, ownerId: '111111111@c.us' });
  await store.export('all');
  await store.export(backupDay(p.messages[0].time));
  const root = join(dir, 'exports');
  const folders = readdirSync(root).filter(n => n !== '目录.html');
  expect(folders).toHaveLength(3);
  for (const folder of folders) {
    expect(
      readdirSync(join(root, folder)).sort((a, b) => a.localeCompare(b)),
    ).toEqual(
      [backupDay(p.messages[0].time), '全部聊天记录', '目录.html'].sort(
        (a, b) => a.localeCompare(b),
      ),
    );
    const index = readFileSync(join(root, folder, '目录.html'), 'utf8');
    expect(index).toContain(backupDay(p.messages[0].time));
    expect(index).toContain(encodeURIComponent('全部聊天记录'));
    const full = join(root, folder, '全部聊天记录');
    expect(readdirSync(full)).toHaveLength(2);
    const chat = readdirSync(full).find(n => n !== '目录.html')!;
    expect(readFileSync(join(full, chat), 'utf8')).toContain(png);
  }
});

test('shortens phone titles only in backup file names and directory links for daily and full exports', async () => {
  const store = create();
  const now = new Date(2026, 11, 24, 23, 31).getTime();
  const p = packet(now);
  const chats = [
    ['5511999380134@c.us', '+55 11 99938-0134', '380134'],
    ['111111111111@lid', '\u200E+1 (202) 538‑0134\u200E', '380134'],
    ['442079000042@c.us', '442079000042', '000042'],
    ['12345678901@c.us', '12345678901@c.us', '678901'],
    ['222222222222@lid', '222222222222@lid', '222222222222@lid'],
    ['666666666666@lid', '666666666666', '666666666666'],
    ['333333333333@c.us', '客户 12345678', '客户 12345678'],
    ['444444444444@c.us', '43', '43'],
    ['555555555555@g.us', '123456789', '123456789'],
  ];
  for (const [chatId, chatName] of chats)
    store.ingest('account-a', { ...p, chatId, chatName });
  await store.catchUp(now);
  await create().export('all');

  for (const period of [backupDay(now), '全部聊天记录']) {
    const folder = join(dir, 'exports', 'Account-456789', period);
    const files = readdirSync(folder);
    const index = readFileSync(join(folder, '目录.html'), 'utf8');
    expect(files).toHaveLength(chats.length + 1);
    expect(index).not.toContain('+55 11');
    expect(index).not.toContain('442079000042');
    for (const [chatId, title, label] of chats) {
      const suffix = createHash('sha256')
        .update(`account-a:${p.ownerId}:${chatId}`)
        .digest('hex')
        .slice(0, 8);
      const file = `${label}-${suffix}.html`;
      expect(files).toContain(file);
      expect(index).toContain(
        `href="${encodeURIComponent(file)}">${label}</a>`,
      );
      expect(readFileSync(join(folder, file), 'utf8')).toContain(
        `<h1>${title}</h1>`,
      );
    }
  }
});

test('names account folders after WhatsApp nickname and final six phone digits, preserving the folder after restart', async () => {
  const store = create();
  const p = {
    ...packet(),
    ownerId: '55119670777@c.us',
    accountName: 'Oravion Capital',
  };
  store.ingest('account-a', p);
  await store.export('all');
  const root = join(dir, 'exports');
  expect(readdirSync(root).sort((a, b) => a.localeCompare(b))).toEqual(
    ['Oravion Capital-670777', '目录.html'].sort((a, b) => a.localeCompare(b)),
  );
  expect(readFileSync(join(root, '目录.html'), 'utf8')).toContain(
    encodeURIComponent('Oravion Capital-670777'),
  );
  await create().export('all');
  expect(readdirSync(root)).toHaveLength(2);
  store.ingest('account-a', { ...p, accountName: 'New/nickname' });
  await store.export('all');
  expect(
    existsSync(join(root, 'New_nickname-670777', '全部聊天记录', '目录.html')),
  ).toBe(true);
  expect(existsSync(join(root, 'Oravion Capital-670777'))).toBe(false);
});

test('uses the actual phone for LID accounts and never treats a LID as a phone number', async () => {
  const store = create();
  store.ingest('known', {
    ...packet(),
    ownerId: '999888777@lid',
    accountName: 'Known',
    accountPhone: '55119670777',
  });
  store.ingest('unknown', {
    ...packet(),
    ownerId: '999888777@lid',
    accountName: 'Unknown',
  });
  await store.export('all');
  const root = join(dir, 'exports');
  expect(existsSync(join(root, 'Known-670777', '目录.html'))).toBe(true);
  const unknown = readdirSync(root).find(name => name.startsWith('Unknown-'))!;
  expect(unknown).toMatch(/^Unknown-号码未知-[\da-f]{8}$/);
  expect(readFileSync(join(root, '目录.html'), 'utf8')).toContain(
    encodeURIComponent(unknown),
  );
  expect(() =>
    validateBackupPacket({ ...packet(), accountPhone: '999888777@lid' }),
  ).toThrow();
});

test('renames legacy hashed account folders while preserving existing exported dates and links', async () => {
  const store = create();
  const p = packet();
  store.ingest('account-a', p);
  const hash = createHash('sha256')
    .update(`account-a:${p.ownerId}`)
    .digest('hex')
    .slice(0, 8);
  const root = join(dir, 'exports');
  const old = join(root, `Old nickname-${hash}`);
  mkdirSync(join(old, '2026-01-01'), { recursive: true });
  writeFileSync(
    join(old, '2026-01-01', '目录.html'),
    'earlier exported records',
  );
  await store.export('all');
  expect(existsSync(old)).toBe(false);
  expect(
    readFileSync(
      join(root, 'Account-456789', '2026-01-01', '目录.html'),
      'utf8',
    ),
  ).toBe('earlier exported records');
  expect(
    readFileSync(join(root, 'Account-456789', '目录.html'), 'utf8'),
  ).toContain('2026-01-01/目录.html');
});

test('keeps accounts with identical nickname and phone suffix separate across repeated exports', async () => {
  const store = create();
  store.ingest('account-a', packet());
  const p = packet();
  store.ingest('account-b', {
    ...p,
    ownerId: '999456789@c.us',
    messages: [{ ...p.messages[0], text: 'other account only' }],
  });
  await store.export('all');
  const root = join(dir, 'exports');
  const folders = readdirSync(root).filter(name => name !== '目录.html');
  expect(folders).toHaveLength(2);
  expect(new Set(folders).size).toBe(2);
  for (const folder of folders) {
    expect(folder).toMatch(/^Account-456789(?:-[\da-f]{8})?$/);
    expect(readdirSync(join(root, folder, '全部聊天记录'))).toHaveLength(2);
  }
  await create().export('all');
  expect(readdirSync(root).filter(name => name !== '目录.html')).toEqual(
    folders,
  );
});

test('uses the latest account nickname for all chats after restart, including unchanged older chats', async () => {
  const store = create();
  const p = packet();
  store.ingest('account-a', p);
  store.ingest('account-a', { ...p, chatId: '111222333@c.us' });
  await store.export('all');
  store.ingest('account-a', { ...p, accountName: 'Current nickname' });
  await create().export('all');
  const root = join(dir, 'exports');
  expect(readdirSync(root).filter(name => name !== '目录.html')).toEqual([
    'Current nickname-456789',
  ]);
  expect(
    readdirSync(join(root, 'Current nickname-456789', '全部聊天记录')),
  ).toHaveLength(3);
  expect(readFileSync(join(root, '目录.html'), 'utf8')).toContain(
    'Current nickname',
  );
});

test('loads legacy settings with export cleanup disabled and rejects invalid cleanup options', () => {
  const legacy: Partial<ReturnType<typeof defaultBackupConfig>> =
    defaultBackupConfig(join(dir, 'exports'));
  delete legacy.cleanOldExports;
  mkdirSync(join(dir, 'data'));
  writeFileSync(join(dir, 'data', 'settings.json'), JSON.stringify(legacy));
  expect(create().config.cleanOldExports).toBe(false);
  expect(() =>
    validateBackupConfig({ ...legacy, cleanOldExports: 'yes' }),
  ).toThrow();
});

test.each([
  ['2026-11-20', '2026-11-13', '2026-11-14'],
  ['2026-01-03', '2025-12-27', '2025-12-28'],
])(
  'cleans completed dated exports outside the seven-day window ending %s without pruning source records',
  async (today, expired, boundary) => {
    const store = create();
    store.configure({ ...store.config, retentionDays: 0 });
    const messageTime = new Date(`${expired}T10:00:00`).getTime();
    store.ingest('account', packet(messageTime));
    await store.export(expired, true, messageTime);
    await store.export(
      boundary,
      true,
      new Date(`${boundary}T23:31:00`).getTime(),
    );
    await store.export('all');
    const root = join(dir, 'exports');
    const folder = readdirSync(root).find(n => n !== '目录.html')!;
    writeFileSync(join(root, folder, 'keep.txt'), 'unrelated file');
    const before = store.state().stats;
    store.configure({ ...store.config, cleanOldExports: true });
    await store.export(today, true, new Date(`${today}T23:31:00`).getTime());
    expect(existsSync(join(root, folder, expired))).toBe(false);
    for (const period of [boundary, today, '全部聊天记录'])
      expect(existsSync(join(root, folder, period, '目录.html'))).toBe(true);
    const index = readFileSync(join(root, folder, '目录.html'), 'utf8');
    expect(index).not.toContain(`${expired}/目录.html`);
    expect(index).toContain(`${boundary}/目录.html`);
    expect(readFileSync(join(root, folder, 'keep.txt'), 'utf8')).toBe(
      'unrelated file',
    );
    expect(store.state().stats.messages).toBe(before.messages);
    expect(store.state().stats.images).toBe(before.images);
    expect(create().state().stats.messages).toBe(before.messages);
    const snapshot = readdirSync(join(root, folder, today)).find(
      n => n !== '目录.html',
    )!;
    const html = readFileSync(join(root, folder, today, snapshot), 'utf8');
    expect(html).toContain('private-message&lt;&amp;&gt;');
    expect(html).toContain('private-translation');
    expect(html).toContain('data:image/png;base64,');
  },
);

test('leaves old snapshots intact by default and does not clean during manual exports', async () => {
  const store = create();
  store.configure({ ...store.config, retentionDays: 0 });
  store.ingest('account', packet(new Date(2026, 10, 1).getTime()));
  await store.export(
    '2026-11-01',
    true,
    new Date(2026, 10, 1, 23, 31).getTime(),
  );
  const root = join(dir, 'exports', 'Account-456789');
  await store.export(
    '2026-11-20',
    true,
    new Date(2026, 10, 20, 23, 31).getTime(),
  );
  expect(existsSync(join(root, '2026-11-01'))).toBe(true);
  store.configure({ ...store.config, cleanOldExports: true });
  await store.export('all', false, new Date(2026, 10, 20, 23, 31).getTime());
  expect(existsSync(join(root, '2026-11-01'))).toBe(true);
});

test('does not follow date-folder links or remove unrelated, invalid, or incomplete date folders', async () => {
  const store = create();
  store.configure({ ...store.config, retentionDays: 0 });
  store.ingest('account', packet(new Date(2026, 10, 1).getTime()));
  await store.export('all');
  const root = join(dir, 'exports', 'Account-456789');
  const outside = join(dir, 'external');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'external');
  symlinkSync(
    outside,
    join(root, '2026-11-01'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  for (const name of ['2026-11-02', '2026-11-03', '2026-02-31'])
    mkdirSync(join(root, name));
  writeFileSync(join(root, '2026-11-02', '目录.html'), 'unrelated HTML');
  writeFileSync(
    join(root, '2026-02-31', '目录.html'),
    '<title>聊天记录目录</title>',
  );
  store.configure({ ...store.config, cleanOldExports: true });
  await store.export(
    '2026-11-20',
    true,
    new Date(2026, 10, 20, 23, 31).getTime(),
  );
  expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('external');
  for (const name of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-02-31'])
    expect(existsSync(join(root, name))).toBe(true);
});

test.each(['extra', 'edited'])(
  'preserves %s files inside generated expired snapshots',
  async kind => {
    const store = create();
    const old = new Date(2026, 10, 1).getTime();
    store.configure({
      ...store.config,
      retentionDays: 0,
      cleanOldExports: true,
    });
    store.ingest('account', packet(old));
    await store.export('2026-11-01', true, old);
    const folder = join(dir, 'exports', 'Account-456789', '2026-11-01');
    const file = join(
      folder,
      kind === 'extra'
        ? 'personal.txt'
        : readdirSync(folder).find(name => name !== '目录.html')!,
    );
    writeFileSync(file, 'keep me');
    await create().export('2026-11-20', true, new Date(2026, 10, 20).getTime());
    expect(readFileSync(file, 'utf8')).toBe('keep me');
    expect(existsSync(join(folder, '目录.html'))).toBe(true);
  },
);
test('re-exports unchanged data to a newly selected folder', async () => {
  const store = create();
  const now = Date.now();
  store.configure({ ...store.config, time: '00:00' });
  store.ingest('account', packet(now));
  await store.catchUp(now);
  store.configure({ ...store.config, directory: join(dir, 'new') });
  await store.catchUp(now);
  expect(existsSync(join(dir, 'new', '目录.html'))).toBe(true);
});
test('reports cleanup failure while retaining the successfully generated new snapshot', async () => {
  const store = create();
  store.configure({ ...store.config, retentionDays: 0 });
  store.ingest('account', packet(new Date(2026, 10, 1).getTime()));
  await store.export('2026-11-01');
  store.configure({ ...store.config, cleanOldExports: true });
  const remove = jest
    .spyOn(require('node:fs/promises'), 'rm')
    .mockImplementation(async () => {
      throw new Error('locked');
    });
  try {
    await expect(
      store.export(
        '2026-11-20',
        true,
        new Date(2026, 10, 20, 23, 31).getTime(),
      ),
    ).resolves.toBeTruthy();
    expect(
      existsSync(
        join(dir, 'exports', 'Account-456789', '2026-11-20', '目录.html'),
      ),
    ).toBe(true);
    expect(
      existsSync(join(dir, 'exports', 'Account-456789', '2026-11-01')),
    ).toBe(true);
    expect(store.state().stats.error).toContain(
      '备份已完成，但旧导出备份清理失败',
    );
  } finally {
    remove.mockRestore();
  }
});
