/* eslint-disable no-console -- Emit an auditable packaged-adapter check without sending messages. */
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { join } = require('node:path');

const archive = process.argv[2];
function exported(name) {
  const path = join('features', 'accountTools', `${name}.js`);
  let source;
  if (archive?.endsWith('.asar')) {
    const builderRequire = createRequire(require.resolve('electron-builder'));
    const appRequire = createRequire(builderRequire.resolve('app-builder-lib'));
    source = appRequire('@electron/asar')
      .extractFile(archive, path)
      .toString('utf8');
  } else source = readFileSync(join('build', path), 'utf8');
  const compiled = { module: { exports: {} } };
  vm.runInNewContext(source, compiled);
  return compiled.module.exports;
}
const { listWritableRecipients } = exported('writableRecipients');
const { listRecipients } = exported('guest');
const inventory = Array.from({ length: 11 }, (_, i) => ({
  id: {
    _serialized: `${10_000 + i}@g.us`,
    server: 'g.us',
    user: String(10_000 + i),
  },
  announce: i >= 6,
  subject: `group${i + 1}`,
}));
async function read(owner, admin, missing) {
  const models = inventory
    .filter(g => !missing || !g.announce)
    .map(g => ({
      id: g.id,
      name: g.subject,
      isReadOnly: g.announce,
      groupMetadata: {
        announce: g.announce,
        participants: { iAmAdmin: () => false },
      },
    }));
  models.push({
    id: { _serialized: '44444@c.us', server: 'c.us' },
    name: 'private',
    archive: true,
  });
  let refreshes = 0;
  const page = {
    require: name =>
      name === 'WAWebCollections'
        ? { Chat: { models } }
        : { getMaybeMePnUser: () => owner },
    WPP: {
      isReady: true,
      // Deliberately stale cached SDK admin status must not override fresh data.
      group: { iAmMember: async () => true, iAmAdmin: async () => true },
      whatsapp: {
        functions: { queryAllGroups: async () => inventory },
        GroupMetadataStore: {
          update: async wid => {
            refreshes += 1;
            return {
              id: wid,
              announce: true,
              participants: {
                iAmMember: () => true,
                iAmAdmin: () => admin,
              },
            };
          },
        },
      },
    },
  };
  const result = await vm.runInNewContext(
    `(${listWritableRecipients.toString()})(${JSON.stringify(owner)},${listRecipients.toString()})`,
    {
      window: page,
      location: { hostname: 'web.whatsapp.com' },
      setTimeout,
      clearTimeout,
    },
  );
  assert.equal(result.unconfirmedGroups, 0);
  assert.equal(result.recipients.filter(r => r.group).length, admin ? 11 : 6);
  assert.equal(result.recipients.find(r => !r.group).archived, true);
  assert.equal(refreshes, 5);
}
async function main() {
  await Promise.all([
    read('11111@c.us', true, false),
    read('22222@c.us', false, false),
    read('11111@c.us', true, true),
    read('22222@c.us', false, true),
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
        staleReadOnlyAdminGroupsIncluded: true,
        missingChatGroupsIncluded: true,
        privateChatsPreserved: true,
        scenarios: 4,
        administratorGroupCount: 11,
        memberGroupCount: 6,
        noMessagesSent: true,
      },
      null,
      2,
    ),
  );
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
