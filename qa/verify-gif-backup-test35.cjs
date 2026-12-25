/* eslint-disable no-console -- Emit a JSON report for the Windows test build. */
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, readdirSync, rmSync } = require('node:fs');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const build = join(process.cwd(), 'build');
const compiled = createRequire(join(build, 'package.json'));
const archive = process.argv[2];
const modules = [
  'electron/ChatBackup.js',
  'electron/ipc-api/bulkMedia.js',
  'features/chatBackup/types.js',
  ...[
    'BulkSend',
    'BulkMediaPreview',
    'BulkHistory',
    'BulkQueue',
    'bulkGuest',
    'bulkPreferences',
    'bulkRuntime',
  ].map(name => `features/accountTools/${name}.js`),
  'wppconnect-wa.js',
];
if (archive) {
  const builderRequire = createRequire(require.resolve('electron-builder'));
  const { extractFile } = createRequire(
    builderRequire.resolve('app-builder-lib'),
  )('@electron/asar');
  for (const file of modules) {
    assert.ok(
      extractFile(archive, join(...file.split('/'))).equals(
        readFileSync(join(build, file)),
      ),
      file,
    );
  }
}
async function check() {
  const { default: ChatBackup } = compiled('./electron/ChatBackup.js');
  const { normalizeBulkPreferences, normalizeReplyPreferences } = compiled(
    './features/accountTools/bulkPreferences.js',
  );
  assert.equal(normalizeBulkPreferences({ type: 'gif' }).type, 'gif');
  assert.equal(normalizeReplyPreferences({ type: 'gif' }).type, 'text');
  const adapter = readFileSync(join(build, 'wppconnect-wa.js'), 'utf8');
  assert.match(adapter, /\.asGif=\w+\.isGif/);
  const dir = mkdtempSync(join(tmpdir(), 'zl-backup-check-'));
  try {
    const out = join(dir, 'exports');
    const store = new ChatBackup(
      join(dir, 'local'),
      {
        encrypt: text => Buffer.from(text),
        decrypt: data => data.toString(),
      },
      out,
    );
    const now = new Date(2026, 11, 24, 23, 31).getTime();
    for (const [chatId, chatName] of [
      ['12025550144@c.us', '+1 (202) 555-0144'],
      ['999999999999@lid', '+1 303 555-0144'],
      ['12025550145@c.us', 'Test Contact'],
      ['12345678@g.us', '12345678'],
    ]) {
      store.ingest('account', {
        accountName: 'Test',
        ownerId: '123456789@c.us',
        chatId,
        chatName,
        messages: [
          {
            id: 'sample',
            time: now,
            text: 'fixture',
            sender: 'Tester',
            outgoing: false,
          },
        ],
      });
    }
    await store.catchUp(now);
    await store.export('all');
    for (const period of ['2026-12-24', '全部聊天记录']) {
      const folder = join(out, 'Test-456789', period);
      const files = readdirSync(folder).filter(name => name !== '目录.html');
      const index = readFileSync(join(folder, '目录.html'), 'utf8');
      assert.equal(files.length, 4);
      assert.equal(
        files.filter(name => /^550144-[\da-f]{8}\.html$/.test(name)).length,
        2,
      );
      assert.ok(files.some(name => name.startsWith('Test Contact-')));
      assert.ok(files.some(name => name.startsWith('12345678-')));
      for (const name of files)
        assert.ok(index.includes(`href="${encodeURIComponent(name)}"`));
      assert.ok(!index.includes('+1 '));
    }
    console.log(
      JSON.stringify({
        commit: process.env.GITHUB_SHA || null,
        packaged: Boolean(archive),
        checkedModules: modules.length,
        nativeGifMapping: true,
        replyUnchanged: true,
        backupNamesAndLinks: true,
        sameSuffixIsolated: true,
        realMessagesSent: 0,
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
check().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
