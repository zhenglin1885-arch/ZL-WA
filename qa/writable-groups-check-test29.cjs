/* eslint-disable no-console -- Emit an auditable packaged-adapter check without sending messages. */
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { join } = require('node:path');

const archive = process.argv[2];
let source;
if (archive?.endsWith('.asar')) {
  const builderRequire = createRequire(require.resolve('electron-builder'));
  const appRequire = createRequire(builderRequire.resolve('app-builder-lib'));
  source = appRequire('@electron/asar')
    .extractFile(archive, join('features', 'accountTools', 'guest.js'))
    .toString('utf8');
} else source = readFileSync('build/features/accountTools/guest.js', 'utf8');
const compiled = { module: { exports: {} } };
vm.runInNewContext(source, compiled);
const { listRecipients } = compiled.module.exports;
const group = (id, announce, participants) => ({
  id: { server: 'g.us', _serialized: `${id}@g.us`, user: id },
  name: id,
  groupMetadata: { announce, participants },
});
function read(owner, admin) {
  const groups = [
    group('open', false),
    group('closed', true, {
      models: [
        { id: '10000:8@lid', isAdmin: true },
        { id: '20000@lid', isAdmin: false },
      ],
    }),
    group('native', true, { iAmAdmin: () => admin }),
    { ...group('readonly', true, { iAmAdmin: () => true }), isReadOnly: true },
  ];
  const modules = {
    WAWebCollections: { Chat: { models: groups } },
    WAWebUserPrefsMeUser: { getMaybeMeLidUser: () => owner },
  };
  return Array.from(
    vm.runInNewContext(`(${listRecipients.toString()})(true)`, {
      location: { hostname: 'web.whatsapp.com' },
      window: { require: name => modules[name] },
    }),
    row => row.id,
  );
}
assert.deepEqual(read('10000@lid', true), [
  'open@g.us',
  'closed@g.us',
  'native@g.us',
]);
assert.deepEqual(read('20000@lid', false), ['open@g.us']);
assert.deepEqual(read('10000@lid', true), [
  'open@g.us',
  'closed@g.us',
  'native@g.us',
]);
console.log(
  JSON.stringify(
    {
      passed: true,
      commit: process.env.GITHUB_SHA || null,
      packagedAdapter: Boolean(archive?.endsWith('.asar')),
      accountsIsolated: true,
      adminClosedGroupsIncluded: true,
      memberClosedGroupsExcluded: true,
      readOnlyGroupsExcluded: true,
      noMessagesSent: true,
    },
    null,
    2,
  ),
);
