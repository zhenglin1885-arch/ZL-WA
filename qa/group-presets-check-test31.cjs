/* eslint-disable no-console, import/no-dynamic-require, global-require -- Verify the actual packaged modules with synthetic data; never contact WhatsApp. */
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { join, posix } = require('node:path');
const { tmpdir } = require('node:os');

const archive = process.argv[2];
let asar;
if (archive?.endsWith('.asar')) {
  const builderRequire = createRequire(require.resolve('electron-builder'));
  asar = createRequire(builderRequire.resolve('app-builder-lib'))(
    '@electron/asar',
  );
}
const source = path =>
  asar
    ? asar.extractFile(archive, join(...path.split('/'))).toString('utf8')
    : fs.readFileSync(join('build', path), 'utf8');
const cache = new Map();
function exported(path) {
  if (cache.has(path)) return cache.get(path);
  const module = { exports: {} };
  vm.runInNewContext(source(path), {
    module,
    Buffer,
    structuredClone,
    URL,
    require: name =>
      name.startsWith('.')
        ? exported(
            `${posix.normalize(posix.join(posix.dirname(path), name)).replace(/\.js$/, '')}.js`,
          )
        : require(name),
  });
  cache.set(path, module.exports);
  return module.exports;
}
async function main() {
  const presets = exported('features/accountTools/groupPresets.js');
  const owner = { accountId: 'account-a', ownerId: '111111@c.us' };
  const other = { accountId: 'account-b', ownerId: '222222@lid' };
  const write = (value, slot, account, groups) =>
    presets.updateGroupPresets(value, {
      slot,
      accounts: [{ ...account, groups }],
    });
  const state = write(
    write(
      write(undefined, 'A', owner, ['10001@g.us', '10002@g.us']),
      'B',
      owner,
      ['10003@g.us'],
    ),
    'A',
    other,
    ['20001@g.us'],
  );
  const choice = presets.groupPresetSelection(
    state,
    'A',
    [owner],
    [
      { ...owner, id: '10001@g.us', name: 'allowed', group: true },
      { ...other, id: '20001@g.us', name: 'other', group: true },
    ],
  );
  assert.equal(
    JSON.stringify(choice),
    JSON.stringify({
      selected: ['account-a:10001@g.us'],
      saved: 2,
      missing: 1,
    }),
  );
  const withC = write(state, 'C', owner, ['10004@g.us']);
  assert.deepEqual(write(withC, 'C', owner, []), state);
  const cleared = write(withC, 'A', owner, []);
  assert.equal(cleared.accounts[0].C[0], '10004@g.us');
  assert.equal(cleared.accounts[0].B[0], '10003@g.us');
  assert.equal(cleared.accounts[1].A[0], '20001@g.us');
  assert.equal(
    presets.groupPresetSelection(
      state,
      'A',
      [{ ...owner, ownerId: '999999@c.us' }],
      [],
    ).saved,
    0,
  );
  const types = exported('features/groups/types.js');
  const text =
    '"\n222\nhttps://chat.whatsapp.com/Abcdefghijklmnopqrst\nuv -565\n263\nhttps://chat.whatsapp.com/Abcdefghijklmnopqrstuv\n"';
  assert.equal(
    JSON.stringify(types.parseGroupLinks(text)),
    JSON.stringify(['Abcdefghijklmnopqrstuv']),
  );
  const { groupGuest } = exported('features/groups/guest.js');
  let member = true;
  let mutations = 0;
  const mutation = () => {
    mutations += 1;
    throw new Error('Unexpected mutation');
  };
  const page = {
    WPP: {
      isReady: true,
      conn: { getMyUserWid: () => owner.ownerId },
      group: {
        iAmMember: async () => member,
        join: mutation,
        leave: mutation,
        getGroupInfoFromInviteCode: async () => ({
          id: '10001@g.us',
          subject: 'read-only match',
        }),
      },
      chat: { delete: mutation },
      whatsapp: {
        functions: {
          sendQueryGroupInvite: async () => ({
            groupInfo: { id: '10001@g.us', subject: 'read-only match' },
          }),
        },
      },
    },
  };
  const context = {
    window: page,
    location: { hostname: 'web.whatsapp.com' },
    setTimeout,
    clearTimeout,
  };
  const resolve = () =>
    vm.runInNewContext(
      `(${groupGuest.toString()})(${JSON.stringify({ ownerId: owner.ownerId, resolveInvite: 'Abcdefghijklmnopqrstuv' })})`,
      context,
    );
  const joined = await resolve();
  assert.equal(joined.resolvedGroup?.member, true);
  member = false;
  const nonMember = await resolve();
  assert.equal(nonMember.resolvedGroup?.member, false);
  assert.equal(mutations, 0);
  const GroupToolsFile = exported('electron/GroupToolsFile.js').default;
  const root = fs.mkdtempSync(join(tmpdir(), 'zl-test31-records-'));
  try {
    const path = join(root, 'group-tools.json');
    const original = Buffer.alloc(512);
    fs.writeFileSync(path, original);
    const file = new GroupToolsFile(path);
    assert.equal(file.load().recovery, 'zero-filled-rebuilt');
    const preserved = fs
      .readdirSync(root)
      .find(name => name.startsWith('group-tools.json.preserved-'));
    assert(
      preserved && fs.readFileSync(join(root, preserved)).equals(original),
    );
    file.save(types.defaultGroupState());
    assert(fs.existsSync(`${path}.bak`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  const ui = source('features/accountTools/BulkSend.js');
  assert(
    ui.includes('zl-group-presets') &&
      ui.includes('onContextMenu') &&
      ui.includes('account-tools-group-presets'),
  );
  console.log(
    JSON.stringify(
      {
        passed: true,
        commit: process.env.GITHUB_SHA || null,
        packagedModules: Boolean(asar),
        presetsAccountIsolated: true,
        slotsIsolated: true,
        unavailableGroupsExcluded: true,
        changedOwnerExcluded: true,
        numberedWrappedInvites: true,
        duplicateLinksMerged: true,
        leaveMatchingReadOnly: true,
        nonMemberNotSelected: true,
        zeroFilledOriginalPreserved: true,
        groupRecordRecovery: true,
        packagedButtonsIncluded: true,
        noRealGroupRequests: true,
        noRealMessagesSent: true,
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
