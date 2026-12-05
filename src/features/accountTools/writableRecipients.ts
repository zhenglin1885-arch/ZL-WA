/* eslint-disable no-await-in-loop, no-continue, unicorn/consistent-function-scoping -- Serialized read-only adapter, refreshing group permissions sequentially within each selected account. */
import type { Recipient } from './config';

// Read server membership, not just chats whose metadata happened to be opened.
// Local chat rows are retained only for private recipients and presentation.
export async function listWritableRecipients(
  ownerId: string,
  readLocal: () => Omit<Recipient, 'accountId'>[],
): Promise<{
  recipients: Omit<Recipient, 'accountId'>[];
  unconfirmedGroups: number;
}> {
  const page = window as any;
  if (globalThis.location.hostname !== 'web.whatsapp.com')
    throw new Error('当前会话不是 WhatsApp');
  const wpp = page.WPP;
  const idOf = (value: any): string => {
    const id =
      typeof value === 'string'
        ? value
        : value?._serialized ||
          (value?.user && value?.server ? `${value.user}@${value.server}` : '');
    return typeof id === 'string' ? id.replace(/:\d+@/, '@') : '';
  };
  const ownIds = () => {
    let prefs: any;
    try {
      prefs = page.require?.('WAWebUserPrefsMeUser');
    } catch {
      /* SDK identity below. */
    }
    const ids = new Set<string>();
    for (const read of [
      () => prefs?.getMaybeMePnUser?.(),
      () => prefs?.getMaybeMeLidUser?.(),
      () => wpp?.conn?.getMyUserWid?.(),
      () => wpp?.conn?.getMyUserLid?.(),
    ]) {
      try {
        const id = idOf(read());
        if (id) ids.add(id);
      } catch {
        /* Optional identity getter. */
      }
    }
    return ids;
  };
  const assertOwner = () => {
    if (!ownerId || !ownIds().has(idOf(ownerId)))
      throw new Error('账号登录身份已变化，请重新选择账号');
  };
  assertOwner();
  const query = wpp?.whatsapp?.functions?.queryAllGroups;
  if (!wpp?.isReady || typeof query !== 'function')
    throw new Error('群组权限读取接口尚未就绪，请重新读取');
  const deadline = Date.now() + 45_000;
  const bounded = async <T>(work: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('群组权限读取超时，请重新读取')),
            Math.max(1, Math.min(8000, deadline - Date.now())),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const inventory = await bounded(Promise.resolve(query()));
  assertOwner();
  if (!Array.isArray(inventory))
    throw new Error('群组列表返回异常，请重新读取');
  const local = readLocal();
  const chats = page.require?.('WAWebCollections')?.Chat;
  const loaded = chats?.getModelsArray?.() ?? chats?.models ?? [];
  const byId = new Map<string, any>(
    loaded.map((chat: any) => [idOf(chat.id), chat]),
  );
  const recipients = local.filter(row => !row.group);
  let unconfirmedGroups = 0;
  const seen = new Set<string>();
  for (const item of inventory) {
    const id = idOf(item.id);
    if (!id.endsWith('@g.us') || seen.has(id)) continue;
    seen.add(id);
    if (item.isParentGroup || item.suspended || item.terminated) continue;
    let allowed = item.announce === false;
    if (!allowed) {
      if (Date.now() >= deadline) {
        unconfirmedGroups += 1;
        continue;
      }
      try {
        const store = wpp.whatsapp.GroupMetadataStore;
        let metadata = item;
        if (typeof store?.update === 'function') {
          const wid =
            wpp.whatsapp.WidFactory?.createWid(id) || byId.get(id)?.id || id;
          metadata = await bounded(Promise.resolve(store.update(wid)));
          metadata ||= store.get?.(wid);
          if (!metadata || (metadata.id && idOf(metadata.id) !== id))
            throw new Error('群组权限未确认');
        }
        assertOwner();
        if (metadata.suspended || metadata.terminated || metadata.isParentGroup)
          continue;
        const { participants } = metadata;
        if (participants?.iAmMember?.() === false) continue;
        if (metadata.announce === false) allowed = true;
        else if (
          participants?.iAmAdmin?.() === true ||
          participants?.iAmSuperAdmin?.() === true
        )
          allowed = true;
        else {
          const rows =
            participants?.getModelsArray?.() ??
            participants?.models ??
            (Array.isArray(participants) ? participants : []);
          const self = rows.find((p: any) =>
            ownIds().has(idOf(p?.id || p?.wid || p)),
          );
          if (
            self &&
            (self.isAdmin === true ||
              self.isSuperAdmin === true ||
              ['admin', 'superadmin'].includes(self.type))
          )
            allowed = true;
          else if (
            (self?.isAdmin === false && self?.isSuperAdmin !== true) ||
            participants?.iAmAdmin?.() === false
          )
            allowed = false;
          else if (
            typeof wpp.group?.iAmMember === 'function' &&
            typeof wpp.group?.iAmAdmin === 'function'
          ) {
            if (!(await bounded(Promise.resolve(wpp.group.iAmMember(id)))))
              continue;
            allowed =
              (await bounded(Promise.resolve(wpp.group.iAmAdmin(id)))) === true;
          } else {
            unconfirmedGroups += 1;
            continue;
          }
        }
      } catch {
        assertOwner();
        unconfirmedGroups += 1;
        continue;
      }
    }
    assertOwner();
    if (!allowed) continue;
    const chat = byId.get(id);
    recipients.push({
      id,
      name: String(chat?.formattedTitle || chat?.name || item.subject || id),
      group: true,
      archived: Boolean(chat?.archive),
      contact: Boolean(chat?.contact?.isMyContact),
    });
  }
  assertOwner();
  return { recipients, unconfirmedGroups };
}
