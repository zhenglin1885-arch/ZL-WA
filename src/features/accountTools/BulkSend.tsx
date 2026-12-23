/* eslint-disable no-void -- UI operations catch and display asynchronous errors. */
import { ipcRenderer } from 'electron';
import { observer } from 'mobx-react';
import { useEffect, useId, useRef, useState, type PointerEvent } from 'react';
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  IconButton,
  Menu,
  MenuItem,
} from '@mui/material';
import type { RealStores } from '../../stores';
import type { Recipient, BulkSpec, BulkMedia, BulkMessageType } from './config';
import { listRecipients } from './guest';
import { listWritableRecipients } from './writableRecipients';
import { listBulkContacts } from './bulkGuest';
import { ensureBulkLibrary, getBulkQueue } from './bulkRuntime';
import { validateBulkSpec } from './BulkQueue';
import { bottomUpGroupRecipients } from './bulkRecipientOrder';
import {
  groupPresetSelection,
  groupPresetSlots,
  type GroupPresetSlot,
  type GroupPresetOwner,
} from './groupPresets';
import GroupList from '../groups/GroupList';
import { createGroupSearch } from '../groups/search';
import BulkHistory from './BulkHistory';
import BulkMediaPreview from './BulkMediaPreview';
import { normalizeAccountConfig } from '../accounts/state';
import {
  normalizeBulkPreferences,
  normalizeReplyPreferences,
} from './bulkPreferences';

const messageTypes: [BulkMessageType, string][] = [
  ['text', '文本'],
  ['image', '图片'],
  ['caption', '图文'],
  ['video', '视频'],
  ['audio', '语音'],
  ['contact', '名片'],
  ['document', '文件'],
  ['gif', 'GIF'],
];
const EMPTY_RECIPIENTS: Recipient[] = [];
const BulkSend = observer(
  ({
    stores,
    onClose,
    replyMode = false,
    initialRecipients = EMPTY_RECIPIENTS,
  }: {
    stores: RealStores;
    onClose: () => void;
    replyMode?: boolean;
    initialRecipients?: Recipient[];
  }) => {
    const uid = useId();
    const presetMode = replyMode ? 'reply' : 'bulk';
    const preferencesChannel = replyMode
      ? 'account-tools-reply-preferences'
      : 'account-tools-bulk-preferences';
    const [replyText, setReplyText] = useState('');
    const [replyMatch, setReplyMatch] = useState<
      'exact' | 'contains' | 'normalized'
    >('exact');
    const queue = getBulkQueue(stores);
    const [, render] = useState(0);
    const [historyHeader, setHistoryHeader] = useState<HTMLSpanElement | null>(
      null,
    );
    const [creating, setCreating] = useState(
      replyMode || initialRecipients.length > 0,
    );
    const [accounts, setAccounts] = useState<string[]>(() => [
      ...new Set(initialRecipients.map(row => row.accountId)),
    ]);
    const [recipients, setRecipients] =
      useState<Recipient[]>(initialRecipients);
    const [selected, setSelected] = useState<string[]>(() =>
      initialRecipients.map(row => `${row.accountId}:${row.id}`),
    );
    const [kind, setKind] = useState('all');
    const [search, setSearch] = useState('');
    const [accountSearch, setAccountSearch] = useState('');
    const [recipientAccount, setRecipientAccount] = useState('all');
    const [text, setText] = useState('');
    const [type, setType] = useState<BulkMessageType>('text');
    const [media, setMedia] = useState<BulkMedia>();
    const [readyGifId, setReadyGifId] = useState<string>();
    const gifPending = type === 'gif' && (!media || media.id !== readyGifId);
    const [contactName, setContactName] = useState('');
    const [contactPhone, setContactPhone] = useState('');
    const [scheduled, setScheduled] = useState(false);
    const [scheduledAt, setScheduledAt] = useState('');
    const [randomInterval, setRandomInterval] = useState(false);
    const [intervalMin, setIntervalMin] = useState(1.5);
    const [intervalMax, setIntervalMax] = useState(3);
    const [typingSeconds, setTypingSeconds] = useState(0);
    const [mentionAll, setMentionAll] = useState(false);
    const [failure, setFailure] = useState<'stop' | 'continue'>('stop');
    const [notice, setNotice] = useState('');
    const [loading, setLoading] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [confirm, setConfirm] = useState<BulkSpec>();
    const generation = useRef(0);
    const [presetBusy, setPresetBusy] = useState(false);
    const [activePreset, setActivePreset] = useState<GroupPresetSlot>();
    const [presetMenu, setPresetMenu] = useState<{
      slot: GroupPresetSlot;
      anchor: HTMLButtonElement;
    }>();
    const [preferencesReady, setPreferencesReady] = useState(false);
    const pendingPreferences =
      useRef<ReturnType<typeof normalizeBulkPreferences>>();
    useEffect(() => {
      let mounted = true;
      void ipcRenderer
        .invoke(preferencesChannel)
        .then(value => {
          if (!mounted) return;
          const reply = replyMode
            ? normalizeReplyPreferences(value)
            : undefined;
          const prefs = reply ?? normalizeBulkPreferences(value);
          setType(prefs.type);
          setScheduled(prefs.scheduled);
          setRandomInterval(prefs.randomInterval);
          setIntervalMin(prefs.intervalMin);
          setIntervalMax(prefs.intervalMax);
          setTypingSeconds(prefs.typingSeconds);
          setMentionAll(prefs.mentionAll);
          setFailure(prefs.failure);
          setKind(prefs.kind);
          if (reply) {
            setReplyText(reply.replyText);
            setReplyMatch(reply.replyMatch);
          }
          setPreferencesReady(true);
        })
        .catch(() => {
          if (mounted) {
            setPreferencesReady(true);
            setNotice('群发设置读取失败，暂时使用默认值');
          }
        });
      return () => {
        mounted = false;
        if (pendingPreferences.current)
          void ipcRenderer
            .invoke(preferencesChannel, pendingPreferences.current)
            .catch(() => {});
      };
    }, [preferencesChannel, replyMode]);
    useEffect(() => {
      if (!preferencesReady) return () => {};
      const prefs = (
        replyMode ? normalizeReplyPreferences : normalizeBulkPreferences
      )({
        replyText,
        replyMatch,
        type,
        scheduled,
        randomInterval,
        intervalMin,
        intervalMax,
        typingSeconds,
        mentionAll,
        failure,
        kind,
      });
      pendingPreferences.current = prefs;
      const timer = setTimeout(() => {
        void ipcRenderer
          .invoke(preferencesChannel, prefs)
          .then(() => {
            if (pendingPreferences.current === prefs)
              pendingPreferences.current = undefined;
          })
          .catch(() => setNotice('群发设置保存失败，请检查数据目录后重试'));
      }, 300);
      return () => clearTimeout(timer);
    }, [
      preferencesReady,
      type,
      scheduled,
      randomInterval,
      intervalMin,
      intervalMax,
      typingSeconds,
      mentionAll,
      failure,
      kind,
      replyText,
      replyMatch,
      replyMode,
      preferencesChannel,
    ]);
    const profiles = normalizeAccountConfig(
      stores.settings.app.accountSidebar,
    ).accounts;
    const records = queue.records.filter(
      record => Boolean(record.spec?.reply) === replyMode,
    );
    const activeIds = new Set(
      [...queue.activeIds].filter(id =>
        records.some(record => record.id === id),
      ),
    );
    const running = activeIds.size > 0;
    const disabled = loading || presetBusy || submitting || !preferencesReady;
    const online = stores.services.all.filter(
      s =>
        s.recipe.id === 'whatsapp' &&
        s.isEnabled &&
        !s.isHibernating &&
        s.accountSnapshot.status === 'online' &&
        s.webview,
    );
    const presetOwners: GroupPresetOwner[] = online
      .filter(service => accounts.includes(service.id))
      .map(service => ({
        accountId: service.id,
        ownerId: service.accountSnapshot.ownerId || '',
      }));
    const identityKey = JSON.stringify([presetMode, presetOwners]);
    const previousIdentity = useRef(identityKey);
    useEffect(() => {
      setPresetMenu(undefined);
      if (previousIdentity.current === identityKey) return;
      previousIdentity.current = identityKey;
      setConfirm(undefined);
      generation.current += 1;
      setLoading(false);
      setPresetBusy(false);
      setActivePreset(undefined);
      setRecipients([]);
      setSelected([]);
    }, [identityKey]);
    const displayName = (s: (typeof online)[number]) =>
      profiles[s.id]?.nickname || s.accountSnapshot.nickname || s.name;
    const visibleAccounts = online.filter(s =>
      `${s.id} ${displayName(s)} ${s.accountSnapshot.phone} ${profiles[s.id]?.remark ?? ''}`
        .toLowerCase()
        .includes(accountSearch.trim().toLowerCase()),
    );
    const key = (r: Recipient) => `${r.accountId}:${r.id}`;
    const accountMap = new Map(online.map(service => [service.id, service]));
    const eligible = recipients.filter(
      r => accounts.includes(r.accountId) && accountMap.has(r.accountId),
    );
    const [includeIds, setIncludeIds] = useState(false);
    const selectedSet = new Set(selected);
    const recipientSearch = createGroupSearch(search, includeIds);
    const visible = recipientSearch.filterRows(
      eligible.filter(
        r =>
          (recipientAccount === 'all' || r.accountId === recipientAccount) &&
          (kind === 'all' ||
            kind === 'contact' ||
            (kind === 'archived'
              ? r.archived
              : r.group === (kind === 'group'))),
      ),
      r => ({ name: r.name, id: r.id, isGroup: r.group }),
    );
    const visibleIds = new Set(visible.map(r => key(r)));
    const visibleSelected = visible.filter(r => selectedSet.has(key(r))).length;
    const [orderLimit, setOrderLimit] = useState(0);
    const chosen = eligible.filter(r => selectedSet.has(key(r)));
    useEffect(() => {
      const changed = () => render(n => n + 1);
      queue.listeners.add(changed);
      queue.start();
      void queue
        .load()
        .then(changed)
        .catch(error => setNotice(String(error)));
      return () => {
        queue.listeners.delete(changed);
        generation.current += 1;
      };
    }, [queue]);
    const refresh = async (
      source = kind,
      preset?: GroupPresetSlot,
      history?: Recipient[],
    ) => {
      const accountIds = history
        ? [...new Set(history.map(row => row.accountId))]
        : accounts;
      generation.current += 1;
      const { current } = generation;
      setLoading(true);
      setNotice('');
      setActivePreset(undefined);
      if (!preset) {
        setRecipients([]);
        setSelected([]);
      }
      try {
        const saved = preset
          ? await ipcRenderer.invoke('account-tools-group-presets', presetMode)
          : undefined;
        if (generation.current !== current) return;
        if (
          preset &&
          groupPresetSelection(saved, preset, presetOwners, []).saved === 0
        ) {
          setNotice(
            `${preset}方案暂无这些账号的群组记录，请先勾选群组后右键保存`,
          );
          return;
        }
        const results = await Promise.all(
          accountIds.map(async id => {
            const service = online.find(s => s.id === id);
            if (!service?.webview) throw new Error('账号已离线，请重新选择');
            const { ownerId } = service.accountSnapshot;
            if (!ownerId) throw new Error('账号身份未就绪，请稍后重新读取');
            const view = service.webview;
            await ensureBulkLibrary(view);
            const result = await view.executeJavaScript(
              source === 'contact'
                ? `(${listBulkContacts.toString()})()`
                : `(${listWritableRecipients.toString()})(${JSON.stringify(service.accountSnapshot.ownerId)},${listRecipients.toString()})`,
            );
            if (
              service.webview !== view ||
              service.accountSnapshot.ownerId !== ownerId
            )
              throw new Error('账号登录身份已变化，请重新选择账号');
            const items = source === 'contact' ? result : result.recipients;
            if (history?.some(r => r.accountId === id && r.contactOnly)) {
              const contacts = await view.executeJavaScript(
                `(${listBulkContacts.toString()})()`,
              );
              if (
                service.webview !== view ||
                service.accountSnapshot.ownerId !== ownerId
              )
                throw new Error('账号身份已变化');
              const known = new Set(items.map(r => r.id));
              items.push(...contacts.filter(r => !known.has(r.id)));
            }
            return {
              unconfirmed: source === 'contact' ? 0 : result.unconfirmedGroups,
              items: items.map(r => ({
                ...r,
                accountId: id,
                ownerId,
              })),
            };
          }),
        );
        if (generation.current === current) {
          const items: Recipient[] = results.flatMap(result => result.items);
          if (history) {
            const available = new Map(items.map(row => [key(row), row]));
            const restored = bottomUpGroupRecipients(history).flatMap(old => {
              const fresh = available.get(key(old));
              const snapshot = accountMap.get(old.accountId)?.accountSnapshot;
              return fresh &&
                (!old.ownerId ||
                  fresh.ownerId === old.ownerId ||
                  snapshot?.ownerIds?.includes(old.ownerId))
                ? [fresh]
                : [];
            });
            setRecipients(restored);
            setSelected(restored.map(row => key(row)));
            setNotice(
              `已带入原任务，已核验 ${restored.length}/${history.length} 个对象。请核对账号、对象和内容${history.some(row => !row.ownerId) ? '（旧记录未保存原登录号码）' : ''}`,
            );
          } else setRecipients(items);
          if (preset) {
            const restored = groupPresetSelection(
              saved,
              preset,
              presetOwners,
              items,
            );
            setSelected(restored.selected);
            setActivePreset(restored.selected.length > 0 ? preset : undefined);
            setRecipientAccount('all');
            setSearch('');
            setKind('group');
            setNotice(
              `已恢复${preset}方案的 ${restored.selected.length} 个群组${restored.missing ? `，${restored.missing} 个群组当前未读取到或不可发言，未勾选` : ''}`,
            );
          }
          const unconfirmed = results.reduce(
            (sum, result) => sum + result.unconfirmed,
            0,
          );
          if (unconfirmed)
            setNotice(
              previous =>
                `${previous ? `${previous}。` : ''}${unconfirmed} 个群的发言权限未确认，暂未列出，请稍后重新读取`,
            );
        }
      } catch (error) {
        if (generation.current === current) setNotice(String(error));
      } finally {
        if (generation.current === current) setLoading(false);
      }
    };
    const toggleAccount = (id: string, checked: boolean) => {
      setActivePreset(undefined);
      setPresetMenu(undefined);
      generation.current += 1;
      setLoading(false);
      setAccounts(current =>
        checked ? [...current, id] : current.filter(a => a !== id),
      );
      setRecipients([]);
      setSelected([]);
      setRecipientAccount('all');
    };
    const usePreset = (slot: GroupPresetSlot) => {
      if (activePreset === slot) {
        const groupIds = new Set(
          eligible.filter(row => row.group).map(row => key(row)),
        );
        setSelected(current => current.filter(id => !groupIds.has(id)));
        setActivePreset(undefined);
        return;
      }
      void refresh('group', slot);
    };
    const writePreset = async (slot: GroupPresetSlot, clear: boolean) => {
      setPresetMenu(undefined);
      const { current } = generation;
      setPresetBusy(true);
      try {
        await ipcRenderer.invoke('account-tools-group-presets', presetMode, {
          slot,
          accounts: presetOwners
            .map(owner => ({
              ...owner,
              groups: clear
                ? []
                : chosen
                    .filter(
                      row =>
                        row.group &&
                        row.accountId === owner.accountId &&
                        (!row.ownerId || row.ownerId === owner.ownerId),
                    )
                    .map(row => row.id),
            }))
            .filter(row => clear || row.groups.length > 0),
        });
        if (generation.current !== current) return;
        if (clear) {
          if (activePreset === slot) setActivePreset(undefined);
          setNotice(`已清空所选账号的${slot}方案，当前勾选保持不变`);
        } else {
          setActivePreset(slot);
          setNotice(
            `已保存所选账号的${slot}方案（${chosen.filter(row => row.group).length} 个群组），未选群的账号保留原方案。仅用于${replyMode ? '回复' : '群发'}`,
          );
        }
      } catch (error) {
        if (generation.current === current)
          setNotice(`方案保存失败：${String(error)}`);
      } finally {
        if (generation.current === current) setPresetBusy(false);
      }
    };
    const pickMedia = async () => {
      try {
        const value = await ipcRenderer.invoke(
          'account-tools-media-pick',
          type,
        );
        if (value) setMedia(value);
      } catch (error) {
        setNotice(String(error));
      }
    };
    const prepare = () => {
      try {
        const spec: BulkSpec = {
          type,
          ...(replyMode
            ? { reply: { text: replyText, match: replyMatch } }
            : {}),
          text: ['image', 'audio', 'contact'].includes(type) ? '' : text,
          media,
          contactName,
          contactPhone: contactPhone.replace(/^\+/, ''),
          targets: bottomUpGroupRecipients(chosen),
          scheduledAt: scheduled
            ? scheduledAt
              ? new Date(scheduledAt).toISOString()
              : ''
            : undefined,
          intervalMin,
          intervalMax: randomInterval ? intervalMax : intervalMin,
          typingSeconds,
          mentionAll,
          failure,
        };
        if (scheduled && !scheduledAt) throw new Error('请选择发送时间');
        validateBulkSpec(spec);
        setConfirm(spec);
        setNotice('');
      } catch (error) {
        setNotice(String(error));
      }
    };
    const submit = async () => {
      if (!confirm || submitting) return;
      const spec = confirm;
      setConfirm(undefined);
      setSubmitting(true);
      setNotice('');
      setCreating(false);
      try {
        await queue.submit(spec, true);
      } catch (error) {
        setNotice(String(error));
      } finally {
        setSubmitting(false);
      }
    };
    // Close on the primary mouse press as well as click/keyboard activation.
    // Regaining window focus (for example after a Windows toast) can interrupt
    // the later click event; this dismissal must not depend on that event.
    const closeFromPointer = (event: PointerEvent<HTMLButtonElement>) => {
      if (event.pointerType !== 'mouse' || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    return (
      <Dialog
        open
        maxWidth={false}
        fullWidth
        scroll="paper"
        aria-labelledby="bulk-dialog-title"
        className="account-tools-dialog bulk-dialog zl-dialog"
        onClose={onClose}
      >
        <Menu
          anchorEl={presetMenu?.anchor}
          open={Boolean(presetMenu)}
          onClose={() => setPresetMenu(undefined)}
          className="account-context-menu bulk-group-preset-menu"
          anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
          transformOrigin={{ vertical: 'top', horizontal: 'left' }}
          slotProps={{ paper: { sx: { mt: '6px' } } }}
          MenuListProps={{
            'aria-label': presetMenu
              ? `${presetMenu.slot}方案菜单`
              : '群组方案菜单',
          }}
        >
          <MenuItem
            disabled={disabled || !chosen.some(row => row.group)}
            onClick={() =>
              presetMenu && void writePreset(presetMenu.slot, false)
            }
          >
            保存
          </MenuItem>
          <MenuItem
            disabled={disabled}
            onClick={() =>
              presetMenu && void writePreset(presetMenu.slot, true)
            }
          >
            清空
          </MenuItem>
        </Menu>
        <DialogTitle id="bulk-dialog-title" className="bulk-dialog__header">
          <span className="bulk-dialog__heading">
            {replyMode
              ? creating
                ? '创建引用回复'
                : '批量回复'
              : creating
                ? '创建群发'
                : '批量发送'}
            <span className="tools-muted">
              {creating
                ? replyMode
                  ? '选择账号和对象，再设置要回复的消息'
                  : '选择账号和对象，再配置要发送的消息'
                : ''}
            </span>
          </span>
          {!creating && (
            <span
              className="bulk-history__header-tabs"
              ref={setHistoryHeader}
            />
          )}
          <span className="bulk-dialog__header-actions">
            {!creating && (
              <Button
                className="zl-btn zl-btn--primary"
                title={submitting ? '正在提交，请稍候' : undefined}
                variant="contained"
                disabled={submitting}
                onClick={() => {
                  setCreating(true);
                  setNotice('');
                }}
              >
                + {replyMode ? '新建回复' : '新建转发'}
              </Button>
            )}
            <IconButton
              className="bulk-dialog__close-icon zl-btn zl-btn--icon"
              aria-label={replyMode ? '关闭回复窗口' : '关闭转发窗口'}
              title="关闭转发窗口（任务继续后台执行）"
              onPointerDown={closeFromPointer}
              onClick={onClose}
            >
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                aria-hidden="true"
              >
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </IconButton>
          </span>
        </DialogTitle>
        <DialogContent>
          {creating ? (
            <div className="bulk-columns">
              <fieldset className="zl-compose-accounts" disabled={disabled}>
                <h3>选择账号</h3>
                <p className="tools-muted">仅显示在线账号，支持多选</p>
                <input
                  aria-label="搜索账号"
                  placeholder="搜索 ID / 名称 / 手机号 / 备注"
                  value={accountSearch}
                  onChange={e => setAccountSearch(e.target.value)}
                />
                <p className="tools-muted">
                  已选{' '}
                  {accounts.filter(id => online.some(s => s.id === id)).length}{' '}
                  / {online.length} 个账号
                </p>
                <div className="bulk-account-list zl-account-list">
                  {visibleAccounts.map(s => (
                    <label
                      htmlFor={`bulk-account-${s.id}`}
                      className="tools-check"
                      key={s.id}
                    >
                      <input
                        id={`bulk-account-${s.id}`}
                        type="checkbox"
                        checked={accounts.includes(s.id)}
                        onChange={e => toggleAccount(s.id, e.target.checked)}
                      />
                      {s.accountSnapshot.avatar ? (
                        <img
                          className="bulk-avatar"
                          src={s.accountSnapshot.avatar}
                          alt=""
                        />
                      ) : (
                        <span className="bulk-avatar bulk-avatar--placeholder">
                          W
                        </span>
                      )}
                      <span>
                        {displayName(s)}
                        <small>
                          {s.accountSnapshot.phone || '未读取到手机号'} ·{' '}
                          {profiles[s.id]?.remark || '暂无备注'}
                        </small>
                      </span>
                    </label>
                  ))}
                </div>
                {online.length === 0 && (
                  <div className="zl-empty">
                    <strong>暂无在线账号</strong>
                    <p>请先登录 WhatsApp，再选择账号。</p>
                  </div>
                )}
                <Button
                  className={`zl-btn ${chosen.length === 0 ? 'zl-btn--primary' : ''} zl-read-targets`}
                  title={
                    accounts.length === 0
                      ? '先选择至少一个账号'
                      : disabled
                        ? '正在读取或提交，请稍候'
                        : undefined
                  }
                  disabled={accounts.length === 0 || disabled}
                  onClick={() => void refresh()}
                >
                  {loading ? '读取中…' : '读取聊天对象'}
                </Button>
                {accounts.length === 0 && (
                  <small className="zl-read-hint">先选择至少一个账号</small>
                )}
              </fieldset>
              <fieldset className="zl-compose-targets" disabled={disabled}>
                <h3>
                  {replyMode ? '回复对象' : '群发对象'}{' '}
                  <small className="zl-inline-count">
                    已选 {chosen.length}
                  </small>
                </h3>
                <div className="zl-recipient-filters">
                  {' '}
                  <select
                    aria-label="筛选对象所属账号"
                    value={recipientAccount}
                    onChange={e => setRecipientAccount(e.target.value)}
                  >
                    <option value="all">全部所选账号</option>
                    {online
                      .filter(s => accounts.includes(s.id))
                      .map(s => (
                        <option key={s.id} value={s.id}>
                          {displayName(s)}
                        </option>
                      ))}
                  </select>
                  <input
                    aria-label="搜索聊天对象"
                    placeholder="搜索名称或 ID"
                    value={search}
                    onChange={e => {
                      setIncludeIds(false);
                      setSearch(e.target.value);
                    }}
                  />
                </div>
                {recipientSearch.shortNumber && (
                  <label className="zl-id-option" htmlFor={`${uid}-short-id`}>
                    <input
                      type="checkbox"
                      id={`${uid}-short-id`}
                      checked={includeIds}
                      onChange={event => setIncludeIds(event.target.checked)}
                    />
                    同时匹配群 ID
                  </label>
                )}{' '}
                <div
                  className="bulk-type-tabs zl-segmented"
                  role="group"
                  aria-label="聊天类型"
                >
                  {[
                    ['all', '全部'],
                    ['group', '群聊'],
                    ['private', '私聊'],
                    ['contact', '通讯录'],
                    ['archived', '已归档'],
                  ].map(([value, label]) => (
                    <button
                      title={disabled ? '正在读取或提交，请稍候' : undefined}
                      type="button"
                      aria-pressed={kind === value}
                      key={value}
                      onClick={() => {
                        const reload =
                          kind === 'contact' || value === 'contact';
                        setKind(value);
                        if (reload && accounts.length > 0) void refresh(value);
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="zl-group-selection-toolbar">
                  <label htmlFor="zl-BulkSend-2" className="tools-check">
                    <input
                      id="zl-BulkSend-2"
                      type="checkbox"
                      checked={
                        visible.length > 0 && visibleSelected === visible.length
                      }
                      onChange={e => {
                        setActivePreset(undefined);
                        setSelected(current =>
                          e.target.checked
                            ? [
                                ...new Set([
                                  ...current,
                                  ...visible.map(r => key(r)),
                                ]),
                              ]
                            : current.filter(id => !visibleIds.has(id)),
                        );
                      }}
                    />
                    全选当前列表（
                    {visibleSelected}/{visible.length}）
                  </label>
                  {chosen.length > visibleSelected && (
                    <small>
                      另有 {chosen.length - visibleSelected} 个已选对象被隐藏
                    </small>
                  )}
                  <div
                    className="zl-group-presets zl-segmented"
                    role="group"
                    aria-label="群组方案"
                  >
                    {groupPresetSlots.map(slot => (
                      <button
                        type="button"
                        key={slot}
                        aria-pressed={activePreset === slot}
                        disabled={
                          disabled ||
                          presetOwners.length === 0 ||
                          presetOwners.some(owner => !owner.ownerId)
                        }
                        title="点击恢复群组选择；右键保存或清空方案"
                        onClick={() => usePreset(slot)}
                        onContextMenu={event => {
                          event.preventDefault();
                          event.stopPropagation();
                          if (!disabled && presetOwners.length > 0)
                            setPresetMenu({
                              slot,
                              anchor: event.currentTarget,
                            });
                        }}
                      >
                        {slot}方案
                      </button>
                    ))}
                  </div>
                </div>
                <GroupList
                  bulk
                  rows={visible}
                  resetKey={JSON.stringify([
                    search,
                    kind,
                    recipientAccount,
                    includeIds,
                    identityKey,
                  ])}
                >
                  {r => (
                    <label
                      htmlFor={`bulk-recipient-${key(r)}`}
                      className="tools-check"
                      key={key(r)}
                      title={r.id}
                    >
                      <input
                        id={`bulk-recipient-${key(r)}`}
                        type="checkbox"
                        checked={selectedSet.has(key(r))}
                        onChange={e => {
                          setActivePreset(undefined);
                          setSelected(current =>
                            e.target.checked
                              ? [...current, key(r)]
                              : current.filter(id => id !== key(r)),
                          );
                        }}
                      />
                      <span>
                        {r.name}
                        <small>
                          {r.group ? '群聊' : '私聊'}
                          {r.group ? '' : ` · ${r.id}`}
                        </small>
                        <small>
                          来自账号：
                          {accountMap.get(r.accountId)?.accountSnapshot
                            .nickname || accountMap.get(r.accountId)?.name}
                        </small>
                      </span>
                    </label>
                  )}
                </GroupList>
                {visible.length === 0 && (
                  <div className="zl-empty">
                    <strong>暂无{replyMode ? '回复对象' : '群发对象'}</strong>
                    <p>
                      在左边选好账号，点“读取聊天对象”，这里会列出它们的群聊和私聊。
                    </p>
                  </div>
                )}
              </fieldset>
              <fieldset className="zl-compose-settings" disabled={disabled}>
                <h3>{replyMode ? '回复设置' : '群发设置'}</h3>
                {replyMode && (
                  <>
                    <label htmlFor="bulk-reply-match">
                      要引用的消息
                      <textarea
                        id="bulk-reply-match"
                        aria-label="回复匹配内容"
                        rows={3}
                        maxLength={20_000}
                        value={replyText}
                        onChange={e => setReplyText(e.target.value)}
                        placeholder="输入要引用的目标消息内容"
                      />
                    </label>
                    <div className="zl-match-rule">
                      {' '}
                      <select
                        aria-label="回复匹配规则"
                        value={replyMatch}
                        onChange={e =>
                          setReplyMatch(e.target.value as typeof replyMatch)
                        }
                      >
                        <option value="exact">完全相同</option>
                        <option value="contains">包含文字</option>
                        <option value="normalized">
                          忽略标点和空格后完全相同
                        </option>
                      </select>
                      <p className="tools-muted">
                        执行时查找每个会话最新一条匹配消息，带原消息引用框回复。未找到时记录失败原因，不发送普通消息。
                      </p>
                    </div>{' '}
                  </>
                )}
                <h4>{replyMode ? '回复内容' : '消息内容'}</h4>
                <div className="bulk-type-tabs bulk-message-types zl-segmented">
                  {messageTypes
                    .filter(([value]) => !replyMode || value !== 'gif')
                    .map(([value, label]) => (
                      <button
                        title={disabled ? '正在读取或提交，请稍候' : undefined}
                        type="button"
                        key={value}
                        aria-pressed={type === value}
                        onClick={() => {
                          setType(value);
                          setMedia(undefined);
                          if (['image', 'audio', 'contact'].includes(value))
                            setMentionAll(false);
                        }}
                      >
                        {label}
                      </button>
                    ))}
                </div>
                {!['text', 'contact'].includes(type) && (
                  <div className="bulk-media">
                    <Button
                      className="zl-btn zl-upload"
                      onClick={() => void pickMedia()}
                    >
                      选择
                      {type === 'gif'
                        ? '短视频'
                        : messageTypes.find(
                            ([value]) => value === type,
                          )?.[1]}{' '}
                      · 单个文件最大 50 MB
                    </Button>
                    {type === 'gif' && (
                      <p className="tools-muted">
                        按 WhatsApp GIF 模式发送，预览静音循环。支持
                        MP4、MOV、WebM，建议使用 6 秒以内的 MP4 短视频。
                      </p>
                    )}
                    {media && (
                      <BulkMediaPreview
                        media={media}
                        type={type}
                        onGifReady={setReadyGifId}
                      />
                    )}
                    {media ? (
                      <p>
                        {media.name}
                        <small>
                          {(media.size / 1024 / 1024).toFixed(2)} MB ·
                          已复制到软件数据目录
                        </small>
                        <Button
                          className="zl-btn zl-btn--small"
                          onClick={() => setMedia(undefined)}
                        >
                          移除附件
                        </Button>
                      </p>
                    ) : (
                      type !== 'gif' && (
                        <p className="tools-muted">
                          暂无附件，单个文件最大 50 MB
                        </p>
                      )
                    )}
                  </div>
                )}
                {type === 'contact' ? (
                  <>
                    <label htmlFor="bulk-contact-name">
                      名片名称
                      <input
                        id="bulk-contact-name"
                        type="text"
                        value={contactName}
                        maxLength={100}
                        onChange={e => setContactName(e.target.value)}
                      />
                    </label>
                    <label htmlFor="bulk-contact-phone">
                      手机号码（含国家区号）
                      <input
                        id="bulk-contact-phone"
                        type="text"
                        placeholder="例如 8613800000000"
                        value={contactPhone}
                        onChange={e => setContactPhone(e.target.value)}
                      />
                    </label>
                  </>
                ) : (
                  !['image', 'audio'].includes(type) && (
                    <>
                      <label htmlFor="bulk-text">
                        {type === 'text' ? '文本内容' : '说明文字'}
                      </label>
                      <textarea
                        id="bulk-text"
                        aria-label="发送内容"
                        rows={6}
                        maxLength={12_000}
                        value={text}
                        onChange={e => setText(e.target.value)}
                        placeholder="请输入自定义文字"
                      />
                      <small>{text.length}/12000</small>
                    </>
                  )
                )}
                <div className="zl-compose-grid">
                  <section className="zl-compose-time">
                    {' '}
                    <h4>发送时间</h4>
                    <div className="bulk-type-tabs zl-segmented">
                      <button
                        title={disabled ? '正在读取或提交，请稍候' : undefined}
                        type="button"
                        aria-pressed={!scheduled}
                        onClick={() => setScheduled(false)}
                      >
                        立即发送
                      </button>
                      <button
                        title={disabled ? '正在读取或提交，请稍候' : undefined}
                        type="button"
                        aria-pressed={scheduled}
                        onClick={() => setScheduled(true)}
                      >
                        定时发送
                      </button>
                    </div>
                    {scheduled && (
                      <>
                        <input
                          type="datetime-local"
                          aria-label="定时发送时间"
                          value={scheduledAt}
                          onChange={e => setScheduledAt(e.target.value)}
                        />
                        <p className="tools-muted">
                          按本机时间执行。软件须保持运行、账号在线；关闭后错过的任务不会自动补发。
                        </p>
                      </>
                    )}
                  </section>
                  <section className="zl-compose-gap">
                    {' '}
                    <h4>每个会话间隔（秒）</h4>
                    <div className="bulk-interval">
                      <label htmlFor="bulk-min">
                        {randomInterval ? '最小间隔' : '固定间隔'}
                        <input
                          id="bulk-min"
                          type="number"
                          min="0.5"
                          max="3600"
                          step="0.5"
                          value={intervalMin}
                          onChange={e => setIntervalMin(Number(e.target.value))}
                        />
                      </label>
                      {randomInterval && (
                        <label htmlFor="bulk-max">
                          最大间隔
                          <input
                            id="bulk-max"
                            type="number"
                            min={intervalMin}
                            max="3600"
                            step="0.5"
                            value={intervalMax}
                            onChange={e =>
                              setIntervalMax(Number(e.target.value))
                            }
                          />
                        </label>
                      )}
                    </div>
                  </section>
                  <section className="zl-compose-random">
                    {' '}
                    <label className="tools-check" htmlFor="bulk-random">
                      <input
                        id="bulk-random"
                        type="checkbox"
                        checked={randomInterval}
                        onChange={e => setRandomInterval(e.target.checked)}
                      />
                      间隔用随机范围
                    </label>
                  </section>
                  <section className="zl-compose-typing">
                    {' '}
                    <label htmlFor="bulk-typing">
                      发送前显示“正在输入”（秒，0 为关闭）
                      <input
                        id="bulk-typing"
                        type="number"
                        min="0"
                        max="30"
                        value={typingSeconds}
                        onChange={e => setTypingSeconds(Number(e.target.value))}
                      />
                    </label>
                  </section>
                </div>{' '}
                <label htmlFor="bulk-mention" className="tools-check">
                  <input
                    id="bulk-mention"
                    type="checkbox"
                    title={
                      ['image', 'audio', 'contact'].includes(type)
                        ? '当前消息类型不支持提及所有成员'
                        : undefined
                    }
                    disabled={['image', 'audio', 'contact'].includes(type)}
                    checked={mentionAll}
                    onChange={e => setMentionAll(e.target.checked)}
                  />
                  提及所有成员{' '}
                  <small className="zl-inline-count">
                    · 仅群聊可用，含管理员，正文不显示名单
                  </small>
                </label>
                <label htmlFor="bulk-failure">
                  失败时
                  <select
                    id="bulk-failure"
                    value={failure}
                    onChange={e =>
                      setFailure(e.target.value as 'stop' | 'continue')
                    }
                  >
                    <option value="stop">遇到失败立即停止</option>
                    <option value="continue">跳过失败，继续后续对象</option>
                  </select>
                </label>
                <p className="tools-muted">
                  选择继续时，有消息编号的待确认项保留记录、不重发，继续后续对象；发送超时或缺少编号时停止。群发正文按原样发送，不使用聊天输入框翻译。
                </p>
              </fieldset>
            </div>
          ) : (
            <BulkHistory
              header={historyHeader}
              records={records}
              activeIds={activeIds}
              onCompose={record => {
                const previous = record.spec;
                setType(previous?.type ?? 'text');
                setText(
                  record.editedText ||
                    (previous?.type === 'gif'
                      ? previous.text
                      : previous?.text || record.text),
                );
                setMedia(previous?.media);
                setContactName(previous?.contactName ?? '');
                setContactPhone(previous?.contactPhone ?? '');
                setScheduled(false);
                setScheduledAt('');
                if (previous) {
                  if (replyMode) {
                    setReplyText(previous.reply?.text || '');
                    setReplyMatch(previous.reply?.match || 'exact');
                  }
                  const ids = new Set(previous.targets.map(r => r.accountId));
                  previousIdentity.current = JSON.stringify([
                    presetMode,
                    online
                      .filter(s => ids.has(s.id))
                      .map(s => ({
                        accountId: s.id,
                        ownerId: s.accountSnapshot.ownerId || '',
                      })),
                  ]);
                  setAccounts([...ids]);
                  void refresh('all', undefined, previous.targets);
                  setIntervalMin(previous.intervalMin);
                  setIntervalMax(previous.intervalMax);
                  setRandomInterval(
                    previous.intervalMax !== previous.intervalMin,
                  );
                  setTypingSeconds(previous.typingSeconds);
                  setMentionAll(previous.mentionAll);
                  setFailure(previous.failure);
                }
                setKind('all');
                setSearch('');
                setRecipientAccount('all');
                setCreating(true);
                if (!previous) {
                  setSelected([]);
                  setNotice('请重新选择账号和对象');
                }
              }}
              onDelete={ids => queue.remove(ids)}
              onReconcile={id => queue.reconcile(id)}
              onEdit={(id, text, targets) => queue.edit(id, text, targets)}
              onStop={id => queue.stop(id)}
              onRevoke={(id, targets) => queue.revoke(id, targets)}
            />
          )}
          {running && (
            <p role="status">
              当前 {activeIds.size}{' '}
              个任务执行中，可继续新建群发或关闭窗口；可在对应记录中单独停止。
            </p>
          )}
          <p role="status" className="tools-notice">
            {notice || queue.error}
          </p>
        </DialogContent>
        <DialogActions>
          {creating && (
            <span className="zl-footer-hint">
              {disabled
                ? '正在读取设置或提交，请稍候'
                : [
                      accounts.length === 0 && '选择账号',
                      chosen.length === 0 &&
                        (replyMode ? '选择回复对象' : '选择群发对象'),
                      replyMode && !replyText.trim() && '填写要引用的消息',
                      !['text', 'contact'].includes(type) &&
                        !media &&
                        '添加附件',
                      type === 'text' && !text.trim() && '填写消息内容',
                    ].some(Boolean)
                  ? `还差：${[accounts.length === 0 && '选择账号', chosen.length === 0 && (replyMode ? '选择回复对象' : '选择群发对象'), replyMode && !replyText.trim() && '填写要引用的消息', !['text', 'contact'].includes(type) && !media && '添加附件', type === 'text' && !text.trim() && '填写消息内容'].filter(Boolean).join('、')}`
                  : ''}
            </span>
          )}
          <Button
            className="bulk-dialog__close zl-btn"
            onPointerDown={closeFromPointer}
            onClick={onClose}
          >
            关闭
          </Button>
          {activeIds.size === 1 &&
            ['send', 'revoke'].includes(queue.activeOperation) && (
              <Button
                className="zl-btn"
                onClick={() =>
                  void queue
                    .stop(queue.activeId)
                    .catch(error => setNotice(String(error)))
                }
              >
                {queue.activeOperation === 'revoke' ? '停止撤回' : '停止发送'}
              </Button>
            )}
          {creating && (
            <>
              <Button className="zl-btn" onClick={() => setCreating(false)}>
                返回记录
              </Button>
              <Button
                className={`zl-btn ${chosen.length > 0 ? 'zl-btn--primary' : ''} zl-btn--action`}
                title={
                  disabled
                    ? '正在读取或提交，请稍候'
                    : chosen.length === 0
                      ? '先选择回复或群发对象'
                      : undefined
                }
                variant="contained"
                disabled={disabled || chosen.length === 0 || gifPending}
                onClick={prepare}
              >
                检查并发送
              </Button>
            </>
          )}
        </DialogActions>
        <Dialog
          open={Boolean(confirm)}
          className="account-tools-dialog"
          onClose={() => setConfirm(undefined)}
        >
          <DialogTitle>
            确认{confirm?.scheduledAt ? '定时' : ''}发送
          </DialogTitle>
          <DialogContent>
            将通过 {new Set(confirm?.targets.map(r => r.accountId)).size}{' '}
            个账号向 {confirm?.targets.length} 个聊天发送
            {messageTypes.find(([value]) => value === confirm?.type)?.[1]}消息：
            {confirm?.targets.some(target => target.group) && (
              <p>群组按每个账号的原始列表从下往上发送。搜索排序不改变顺序。</p>
            )}
            {confirm && (
              <details
                onToggle={event =>
                  setOrderLimit(event.currentTarget.open ? 100 : 0)
                }
              >
                <summary>
                  核对发送顺序（含筛选隐藏项） · {confirm.targets[0]?.name} →{' '}
                  {confirm.targets.at(-1)?.name}
                </summary>
                <ol className="zl-order-list">
                  {confirm.targets.slice(0, orderLimit).map(row => (
                    <li key={key(row)}>
                      {accountMap.get(row.accountId)?.name} · {row.name}
                    </li>
                  ))}
                </ol>
                {orderLimit > 0 && orderLimit < confirm.targets.length && (
                  <Button onClick={() => setOrderLimit(limit => limit + 100)}>
                    继续显示（{orderLimit}/{confirm.targets.length}）
                  </Button>
                )}
              </details>
            )}
            <p className="bulk-record-text">{confirm?.text}</p>
            {confirm?.media && <p>附件：{confirm.media.name}</p>}
            {confirm?.reply && (
              <p>
                引用匹配内容：{confirm.reply.text}（
                {
                  {
                    exact: '完全相同',
                    contains: '包含文字',
                    normalized: '忽略标点和空格后完全相同',
                  }[confirm.reply.match]
                }
                ）
              </p>
            )}
            {confirm?.type === 'contact' && (
              <p>
                名片：{confirm.contactName} · {confirm.contactPhone}
              </p>
            )}
            {confirm?.scheduledAt && (
              <p>发送时间：{new Date(confirm.scheduledAt).toLocaleString()}</p>
            )}
            <p>
              间隔 {confirm?.intervalMin}–{confirm?.intervalMax} 秒；
              {confirm?.failure === 'continue'
                ? '跳过失败继续'
                : '遇到失败停止'}
              {confirm?.mentionAll ? '；群聊 @所有人' : ''}。
            </p>
            此操作会实际发送 WhatsApp 消息。
          </DialogContent>
          <DialogActions>
            <Button className="zl-btn" onClick={() => setConfirm(undefined)}>
              返回修改
            </Button>
            <Button
              className="zl-btn zl-btn--primary"
              title={disabled ? '正在读取或提交，请稍候' : undefined}
              variant="contained"
              disabled={submitting}
              onClick={() => void submit()}
            >
              确认发送
            </Button>
          </DialogActions>
        </Dialog>
      </Dialog>
    );
  },
);
export default BulkSend;
