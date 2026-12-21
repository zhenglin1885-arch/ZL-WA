import type { Recipient } from './config';

export const groupPresetSlots = ['A', 'B', 'C'] as const;
export type GroupPresetSlot = (typeof groupPresetSlots)[number];
export type GroupPresetMode = 'bulk' | 'reply';
export interface GroupPresetOwner {
  accountId: string;
  ownerId: string;
}
interface GroupPresetAccount extends GroupPresetOwner {
  A: string[];
  B: string[];
  C: string[];
}
export interface GroupPresets {
  version: 1;
  accounts: GroupPresetAccount[];
}
export interface GroupPresetUpdate {
  slot: GroupPresetSlot;
  accounts: (GroupPresetOwner & { groups: string[] })[];
}
const validOwner = (value: GroupPresetOwner) =>
  value &&
  typeof value.accountId === 'string' &&
  /^[\da-z-]{1,100}$/i.test(value.accountId) &&
  typeof value.ownerId === 'string' &&
  /^\d{5,30}@(c\.us|lid)$/.test(value.ownerId);
const ownerKey = (value: GroupPresetOwner) =>
  `${value.accountId}:${value.ownerId}`;
const groups = (value: unknown): string[] => {
  if (
    !Array.isArray(value) ||
    value.length > 10_000 ||
    value.some(
      id =>
        typeof id !== 'string' || !/^\d{1,40}(?:-\d{1,30})?@g\.us$/.test(id),
    )
  )
    throw new Error('群组方案包含无效群组');
  return [...new Set<string>(value)];
};

export function validateGroupPresets(input: unknown): GroupPresets {
  if (input === undefined) return { version: 1, accounts: [] };
  const value = input as GroupPresets;
  if (
    value?.version !== 1 ||
    !Array.isArray(value.accounts) ||
    value.accounts.length > 1000
  )
    throw new Error('群组方案记录无效');
  const seen = new Set<string>();
  let count = 0;
  const accounts = value.accounts.map(account => {
    if (!validOwner(account) || seen.has(ownerKey(account)))
      throw new Error('群组方案账号无效或重复');
    seen.add(ownerKey(account));
    const A = groups(account.A);
    const B = groups(account.B);
    // Version 1 records saved before 7.4 only contain A and B.
    const C = account.C === undefined ? [] : groups(account.C);
    count += A.length + B.length + C.length;
    return { accountId: account.accountId, ownerId: account.ownerId, A, B, C };
  });
  if (count > 100_000)
    throw new Error('群组方案记录过多，请先清空不再使用的方案');
  return { version: 1, accounts };
}

// A scoped host-side patch preserves other accounts and the other slots, including
// when several dialogs have been opened since the last save.
export function updateGroupPresets(
  previous: unknown,
  input: unknown,
): GroupPresets {
  const state = validateGroupPresets(previous);
  const update = input as GroupPresetUpdate;
  if (
    !update ||
    !groupPresetSlots.includes(update.slot) ||
    !Array.isArray(update.accounts) ||
    update.accounts.length === 0 ||
    update.accounts.length > 1000
  )
    throw new Error('请选择有效的账号及 A/B/C 方案');
  const accounts = new Map(
    state.accounts.map(account => [ownerKey(account), account]),
  );
  const seen = new Set<string>();
  for (const account of update.accounts) {
    if (!validOwner(account) || seen.has(ownerKey(account)))
      throw new Error('群组方案账号无效或重复');
    const key = ownerKey(account);
    seen.add(key);
    const record = accounts.get(key) || {
      accountId: account.accountId,
      ownerId: account.ownerId,
      A: [],
      B: [],
      C: [],
    };
    accounts.set(key, { ...record, [update.slot]: groups(account.groups) });
  }
  return validateGroupPresets({
    version: 1,
    accounts: [...accounts.values()].filter(account =>
      groupPresetSlots.some(slot => account[slot].length > 0),
    ),
  });
}

export function groupPresetSelection(
  input: unknown,
  slot: GroupPresetSlot,
  owners: GroupPresetOwner[],
  available: Recipient[],
): { selected: string[]; saved: number; missing: number } {
  const state = validateGroupPresets(input);
  const wanted = new Set<string>();
  for (const account of state.accounts) {
    if (owners.some(owner => ownerKey(owner) === ownerKey(account)))
      for (const id of account[slot]) wanted.add(`${account.accountId}:${id}`);
  }
  const selected = available
    .filter(
      row =>
        row.group &&
        wanted.has(`${row.accountId}:${row.id}`) &&
        owners.some(
          owner =>
            owner.accountId === row.accountId &&
            (!row.ownerId || row.ownerId === owner.ownerId),
        ),
    )
    .map(row => `${row.accountId}:${row.id}`);
  return {
    selected: [...new Set(selected)],
    saved: wanted.size,
    missing: wanted.size - new Set(selected).size,
  };
}
