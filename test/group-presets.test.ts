import {
  groupPresetSelection,
  type GroupPresetSlot,
  updateGroupPresets,
  validateGroupPresets,
} from '../src/features/accountTools/groupPresets';
import type { Recipient } from '../src/features/accountTools/config';

const alice = { accountId: 'account-a', ownerId: '111111@c.us' };
const bob = { accountId: 'account-b', ownerId: '222222@lid' };
const row = (id: string, owner = alice, group = true): Recipient => ({
  ...owner,
  id,
  name: id,
  group,
});
const save = (
  previous: unknown,
  slot: GroupPresetSlot,
  owner = alice,
  groups = ['10001@g.us'],
) => updateGroupPresets(previous, { slot, accounts: [{ ...owner, groups }] });

describe('per-account group selection presets', () => {
  it('patches one slot and owner without overwriting other accounts, slots or the previous snapshot', () => {
    const first = save(undefined, 'A');
    const second = save(save(first, 'B', alice, ['10002@g.us']), 'A', bob, [
      '10003@g.us',
    ]);
    expect(first.accounts).toEqual([
      { ...alice, A: ['10001@g.us'], B: [], C: [] },
    ]);
    expect(second.accounts).toEqual([
      { ...alice, A: ['10001@g.us'], B: ['10002@g.us'], C: [] },
      { ...bob, A: ['10003@g.us'], B: [], C: [] },
    ]);
    expect(save(second, 'A', alice, []).accounts).toEqual([
      { ...alice, A: [], B: ['10002@g.us'], C: [] },
      { ...bob, A: ['10003@g.us'], B: [], C: [] },
    ]);
  });
  it('keeps old A/B records on upgrade and scopes C to its own account and groups', () => {
    const old = { ...alice, A: ['10001@g.us'], B: ['10002@g.us'] };
    const legacy = { version: 1, accounts: [old] };
    expect(validateGroupPresets(legacy).accounts).toEqual([{ ...old, C: [] }]);
    const state = save(
      save(legacy, 'C', alice, ['10003@g.us', '10004@g.us']),
      'C',
      bob,
    );
    expect(
      groupPresetSelection(
        state,
        'C',
        [alice],
        [
          row('10003@g.us'),
          row('10004@g.us', alice, false),
          row('10001@g.us', bob),
        ],
      ),
    ).toEqual({ selected: ['account-a:10003@g.us'], saved: 2, missing: 1 });
    const cleared = save(state, 'C', alice, []);
    expect(cleared.accounts).toEqual([
      { ...old, C: [] },
      { ...bob, A: [], B: [], C: ['10001@g.us'] },
    ]);
    expect(save(cleared, 'C', bob, [])).toEqual(validateGroupPresets(legacy));
    expect(old).not.toHaveProperty('C');
  });
  it('restores only freshly available groups for selected accounts, counts unavailable ones, and never restores private chats', () => {
    const state = save(
      save(undefined, 'A', alice, ['10001@g.us', '10002@g.us']),
      'A',
      bob,
    );
    const available = [
      row('10001@g.us'),
      row('10002@g.us', alice, false),
      row('10001@g.us', bob),
      row('99999@c.us', alice, false),
    ];
    expect(groupPresetSelection(state, 'A', [alice], available)).toEqual({
      selected: ['account-a:10001@g.us'],
      saved: 2,
      missing: 1,
    });
    expect(
      groupPresetSelection(state, 'A', [alice, bob], available).selected,
    ).toEqual(['account-a:10001@g.us', 'account-b:10001@g.us']);
    expect(
      groupPresetSelection(state, 'B', [alice], available).selected,
    ).toEqual([]);
  });
  it('isolates login owners even when reusing the same sidebar account card', () => {
    const state = save(undefined, 'A');
    const otherOwner = { ...alice, ownerId: '999999@c.us' };
    expect(
      groupPresetSelection(
        state,
        'A',
        [otherOwner],
        [row('10001@g.us', otherOwner)],
      ).saved,
    ).toBe(0);
    expect(
      groupPresetSelection(state, 'A', [alice], [row('10001@g.us', otherOwner)])
        .selected,
    ).toEqual([]);
  });
  it('deduplicates group ids and removes empty owners without changing another owner', () => {
    const state = save(
      save(undefined, 'A', alice, ['10001@g.us', '10001@g.us']),
      'B',
      bob,
    );
    expect(state.accounts[0].A).toEqual(['10001@g.us']);
    expect(save(state, 'A', alice, []).accounts).toEqual([
      { ...bob, A: [], B: ['10001@g.us'], C: [] },
    ]);
  });
  it.each([
    { slot: 'D', accounts: [{ ...alice, groups: [] }] },
    { slot: 'A', accounts: [] },
    { slot: 'A', accounts: [{ ...alice, groups: ['12345@c.us'] }] },
    {
      slot: 'A',
      accounts: [{ ...alice, groups: ['https://chat.whatsapp.com/example'] }],
    },
    { slot: 'A', accounts: [{ ...alice, ownerId: '', groups: [] }] },
    {
      slot: 'A',
      accounts: [
        { ...alice, groups: [] },
        { ...alice, groups: [] },
      ],
    },
    {
      slot: 'A',
      accounts: [
        {
          ...alice,
          groups: Array.from({ length: 10_001 }, () => '10001@g.us'),
        },
      ],
    },
  ])('rejects invalid patches without changing existing records: %j', patch => {
    const state = save(undefined, 'A');
    const before = JSON.stringify(state);
    expect(() => updateGroupPresets(state, patch)).toThrow();
    expect(JSON.stringify(state)).toBe(before);
  });
  it('distinguishes first use from damaged or unsupported records', () => {
    expect(validateGroupPresets(undefined)).toEqual({
      version: 1,
      accounts: [],
    });
    for (const invalid of [
      null,
      {},
      { version: 2, accounts: [] },
      { version: 1, accounts: [{ ...alice, A: [], B: [], C: null }] },
      { version: 1, accounts: [{ ...alice, A: [], B: ['bad'] }] },
    ])
      expect(() => validateGroupPresets(invalid)).toThrow();
  });
});
