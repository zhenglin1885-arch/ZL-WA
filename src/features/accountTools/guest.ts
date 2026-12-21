/* eslint-disable no-continue -- Skip unsupported or already translated message nodes. */

// Self-contained guest functions; do not import host objects or expose host IPC.
import type { Recipient, TranslationConfig, BulkSendOutcome } from './config';

export interface TranslationRequest {
  id: number;
  token: string;
  text: string;
  direction: 'incoming' | 'outgoing';
  force?: boolean;
  sourceContext?: string;
  manual?: boolean;
}
export interface TranslationCacheBatch {
  token: string;
  signature: string;
  chat: string;
  items: { key: string; text: string; sourceContext?: string }[];
}
export function translationTick(
  config: TranslationConfig,
  drain = true,
): TranslationRequest[] {
  if (
    globalThis.location.hostname !== 'web.whatsapp.com' ||
    !document.body ||
    !document.head
  )
    return [];
  if (
    !document.querySelector('#main, #pane-side, #side') ||
    document.querySelector(
      '[data-ref] canvas, [data-testid="qrcode"], [data-testid="link-device-phone-number-code-screen"]',
    )
  )
    return [];
  const page = window as any;
  const nativeMenu =
    '[role="menu"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [data-animate-dropdown], [data-animate-dropdown-item]';
  const revision = 24;
  const previous = page.__zlTranslation;
  if (previous && (previous.revision !== revision || !previous.ready)) {
    // Long-lived webviews may outlive the host renderer. Retire old callbacks
    // before installing new ones, while retaining successful page translations.
    previous.config = {
      ...previous.config,
      incoming: false,
      outgoing: false,
      blockChinese: false,
    };
    previous.approved = null;
    previous.pending?.clear();
    previous.queue = [];
    previous.observer?.disconnect();
    previous.noticeResizeObserver?.disconnect();
    clearTimeout(previous.noticeTimer);
    cancelAnimationFrame(previous.scanFrame);
    for (const listener of previous.listeners || [])
      listener.target.removeEventListener(
        listener.type,
        listener.handler,
        listener.capture,
      );
    for (const container of document.querySelectorAll<HTMLElement>(
      '[data-zl-translation]',
    )) {
      if (container.closest(nativeMenu)) continue;
      const record = previous.controls?.get(container);
      if (
        record?.status === 'done' &&
        record.cacheKey &&
        record.label?.textContent?.trim()
      )
        previous.memo?.set(record.cacheKey, record.label.textContent);
      container.remove();
    }
    page.__zlTranslation = undefined;
  }
  if (!page.__zlTranslation) {
    const state: any = {
      revision,
      listeners: [],
      queue: [],
      pending: new Map(),
      sequence: 0,
      token: crypto.randomUUID(),
      approved: null,
      busy: false,
      config,
      incoming: new WeakMap(),
      incomingByBubble: new WeakMap(),
      controls: new WeakMap(),
      activeChat: '',
      memo: previous?.memo instanceof Map ? previous.memo : new Map(),
      dirty: true,
      lastScan: 0,
      settleUntil: 0,
      cacheChecked: new Set(),
    };
    page.__zlTranslation = state;
    while (state.memo.size > 800)
      state.memo.delete(state.memo.keys().next().value);
    const listen = (
      target: any,
      type: string,
      handler: any,
      options?: boolean | AddEventListenerOptions,
    ) => {
      target.addEventListener(type, handler, options);
      state.listeners.push({
        target,
        type,
        handler,
        capture:
          typeof options === 'boolean' ? options : Boolean(options?.capture),
      });
    };
    // Native menus may be portalled into a message, or clone its text/ID.
    // They belong to WhatsApp: never read their options as message content or
    // inject translation controls into them while the menu is opening.
    state.nativeMenu = nativeMenu;
    state.translationNodes = (root: ParentNode, selector: string) =>
      [...root.querySelectorAll<HTMLElement>(selector)].filter(
        node => !node.closest(nativeMenu),
      );
    state.nativeMenuVisible = () =>
      [...document.querySelectorAll<HTMLElement>(nativeMenu)].some(
        node =>
          node.getClientRects().length > 0 &&
          getComputedStyle(node).visibility !== 'hidden' &&
          !node.closest('[aria-hidden="true"]'),
      );

    // Emoji decorators can be IMG/contenteditable=false nodes. innerText alone
    // loses them, so read only message text and reconstruct emoji alt characters.
    state.readText = (root: Node): string => {
      const metadata = `${nativeMenu}, [data-zl-translation], [data-zl-translation-text], [data-zl-retranslate], [data-zl-translate], script, style, button, [data-testid*="quoted"], [data-testid*="link-preview"], [data-testid="msg-author"], [data-testid="msg-sender"], [data-testid="sender-name"], [data-testid="author"], [data-testid="msg-meta"], [data-testid="msg-time"], [data-testid="msg-info"], [data-testid="msg-status"], [data-icon^="msg-check"], [data-icon="msg-dblcheck"], time, blockquote`;
      const excluded = (element: Element) => {
        if (element.matches(metadata)) return true;
        const text = (element.textContent || '').trim();
        if (
          element.matches('[role="button"]') &&
          /^(?:read more|阅读更多|查看更多|ler mais|leia mais|leer más)$/i.test(
            text,
          )
        )
          return true;
        return (
          root.nodeType === 1 &&
          element !== root &&
          /^(?:(?:edited|已编辑|editado)\s*)?\d{1,2}:\d{2}(?:\s*[ap]m)?$/i.test(
            text,
          ) &&
          (!!element.querySelector(
            '[data-icon="msg-dblcheck"], [data-icon^="msg-check"]',
          ) ||
            (element.tagName === 'SPAN' &&
              !element.closest(
                '.selectable-text, [data-testid="msg-text"], [data-testid="selectable-text"], [data-lexical-text="true"], [contenteditable="true"]',
              )))
        );
      };
      const walk = (node: Node): string => {
        if (node.nodeType === 3) return node.textContent || '';
        if (node.nodeType !== 1 && node.nodeType !== 11) return '';
        const element = node as HTMLElement;
        if (node.nodeType === 1 && excluded(element)) return '';
        if (element.tagName === 'IMG') {
          const alt =
            element.getAttribute('alt') || element.dataset.plainText || '';
          return /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3]/u.test(
            alt,
          )
            ? alt
            : '';
        }
        if (element.tagName === 'BR') return '\n';
        let text = '';
        for (const child of node.childNodes) {
          if (child.nodeType === 1 && excluded(child as Element)) continue;
          if (
            text &&
            child.nodeType === 1 &&
            ['P', 'DIV', 'LI'].includes((child as Element).tagName) &&
            !text.endsWith('\n')
          )
            text += '\n';
          text += walk(child);
        }
        return text;
      };
      return walk(root).replaceAll('\u200B', '').replaceAll('\uFEFF', '');
    };
    // A media caption can have several internal data-id/row wrappers. Only
    // native message IDs identify separate messages; attachment IDs do not.
    const nativeMessage = '[data-id^="true_"], [data-id^="false_"]';
    const textMarker =
      '.selectable-text, [data-testid="msg-text"], [data-testid="selectable-text"], [data-lexical-text="true"]';
    const groupInformation =
      '[data-testid="group-info-card"], [data-testid="group-description"], [data-testid="group-description-card"], [data-testid="group-intro"], [data-testid="group-welcome"]';
    const incomingExcluded = `${nativeMenu}, footer, header, [contenteditable="true"], [data-zl-translation], [data-zl-translation-text], [data-zl-translate], [data-zl-retranslate], [data-testid*="quoted"], [data-testid*="link-preview"], blockquote, [data-testid="msg-author"], [data-testid="msg-sender"], [data-testid="sender-name"], [data-testid="author"], ${groupInformation}`;
    state.messageBubble = (node: HTMLElement): HTMLElement => {
      let keyed = node.closest<HTMLElement>(nativeMessage);
      if (keyed) {
        const { id } = keyed.dataset;
        for (
          let parent = keyed.parentElement;
          parent &&
          !parent.matches('#main, [data-testid="conversation-panel-messages"]');
          parent = parent.parentElement
        ) {
          if (parent.matches(nativeMessage)) {
            if (parent.dataset.id !== id) break;
            keyed = parent;
          }
        }
        return keyed;
      }
      return (
        node.closest<HTMLElement>('.message-in, .message-out') ||
        node.closest<HTMLElement>('[role="row"]') ||
        node.closest<HTMLElement>('[data-testid="msg-container"], [data-id]') ||
        node.parentElement ||
        node
      );
    };
    state.isNonTranslatableBubble = (bubble: HTMLElement): boolean => {
      // Exclude positively identified cards only. Modern WhatsApp can render
      // ordinary messages without the older message classes or native data-id.
      if (bubble.matches(groupInformation)) return true;
      try {
        const message = page.WPP?.whatsapp?.MsgStore?.get?.(bubble.dataset.id);
        if (
          message?.isNotification === true ||
          [
            'vcard',
            'multi_vcard',
            'gp2',
            'group_notification',
            'e2e_notification',
            'notification',
            'protocol',
          ].includes(message?.type)
        )
          return true;
      } catch {
        // The SDK may still be starting; native card markers remain usable.
      }
      const marker =
        '[data-testid="contact-card"], [data-testid="contact-card-container"], [data-testid="vcard"], [data-testid="msg-vcard"], [data-icon="vcard"], [data-icon="contact"], [data-icon="contact-group"]';
      return [
        ...(bubble.matches(marker) ? [bubble] : []),
        ...bubble.querySelectorAll<HTMLElement>(marker),
      ].some(
        node =>
          !node.closest(incomingExcluded) &&
          state.messageBubble(node) === bubble,
      );
    };
    state.incomingNodes = (bubble: HTMLElement): HTMLElement[] => {
      if (state.isNonTranslatableBubble(bubble)) return [];
      const owned = (node: HTMLElement) =>
        !node.closest(incomingExcluded) &&
        node.getClientRects().length > 0 &&
        getComputedStyle(node).visibility !== 'hidden' &&
        !node.closest('[aria-hidden="true"]') &&
        state.messageBubble(node) === bubble;
      let nodes = [
        ...(bubble.matches(textMarker) ? [bubble] : []),
        ...bubble.querySelectorAll<HTMLElement>(textMarker),
      ].filter(node => owned(node));
      if (nodes.length === 0)
        nodes = [
          ...(bubble.matches('[data-pre-plain-text]') ? [bubble] : []),
          ...bubble.querySelectorAll<HTMLElement>(
            '[data-pre-plain-text] [dir="auto"], [data-pre-plain-text]',
          ),
        ].filter(node => owned(node));
      const selected = new Set(nodes);
      return nodes.filter(node => {
        for (
          let parent = node.parentElement;
          parent && bubble.contains(parent);
          parent = parent.parentElement
        )
          if (selected.has(parent)) return false;
        return true;
      });
    };
    state.readIncoming = (bubble: HTMLElement): string =>
      state
        .incomingNodes(bubble)
        .map((node: HTMLElement) => state.readText(node))
        .filter((text: string) => text.trim())
        .join('\n')
        .trim();
    state.needsTranslation = (text: string) => {
      // Emoji, numbers, punctuation, URLs and stickers keep the normal send path.
      const withoutEmoji = text.replaceAll(
        /\p{Extended_Pictographic}(?:[\uFE0E\uFE0F]|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:[\uFE0E\uFE0F]|\p{Emoji_Modifier})?)*/gu,
        '',
      );
      return (
        /\p{L}/u.test(withoutEmoji) &&
        !/^(?:https?:\/\/|www\.)\S+$/i.test(text.trim())
      );
    };
    const sendSelector =
      'button[aria-label^="Send "][aria-label$=" selected"], [role="button"][aria-label^="Send "][aria-label$=" selected"], [aria-label="Send message"], [aria-label="发送消息"], [aria-label="Enviar"], [aria-label="Enviar mensagem"], [aria-label="Send"], [aria-label="发送"], [data-icon="send"], [data-icon="wds-ic-send"], [data-icon^="wds-ic-send-"], [data-icon^="send-"], [data-testid="compose-btn-send"], [data-testid="media-send"], [data-testid="media-editor-send"]';
    const editDialogSelector =
      '[data-testid="edit-message-dialog"], [data-testid="edit-message-modal"], [data-testid="edit-msg"], [role="dialog"], [data-animate-modal-popup="true"]';
    const editConfirmSelector =
      'button[aria-label="Send edited message"], [data-testid="edit-message-send"], [data-testid="edit-message-submit"], [data-icon="checkmark"], [data-icon="wds-ic-checkmark"], [data-icon="checkmark-large"], [data-icon="wds-ic-checkmark-large"], [data-icon="checkmark-medium"], [data-icon^="wds-ic-checkmark-"], [data-icon^="checkmark-"], [data-testid="edit-message-confirm"], [role="button"][aria-label="Save"], [role="button"][aria-label="Salvar"], [role="button"][aria-label="保存"], button[aria-label="Save"], button[aria-label="保存"], button[aria-label="Confirm"], button[aria-label="确认"], button[aria-label="Salvar"], button[aria-label="Guardar"], [aria-label="Save changes"], [aria-label="保存修改"]';
    const editSubmitSelector = `${sendSelector}, ${editConfirmSelector}`;
    const editorSelector =
      '[contenteditable="true"], [contenteditable="plaintext-only"], [contenteditable=""]';
    const documentSelector =
      '[data-testid="document-preview"], [data-testid="document-thumb"], [data-testid="document-preview-file"], [data-icon="document"], [data-icon="document-filled"], [data-icon^="document-"], [data-icon="wds-ic-document"], [data-icon^="wds-ic-document-"]';
    const visible = (node: HTMLElement) =>
      node.getClientRects().length > 0 &&
      getComputedStyle(node).visibility !== 'hidden' &&
      !node.closest('[aria-hidden="true"]');
    state.mediaRoots = new WeakMap();
    state.mediaSequence = 0;
    const composerContext = (preferred?: Element) => {
      const candidates: {
        input: HTMLElement;
        root: HTMLElement;
        key: string;
        submitSelector?: string;
        editing?: boolean;
      }[] = [];
      for (const input of document.querySelectorAll<HTMLElement>(
        editorSelector,
      )) {
        if (!visible(input)) continue;
        // WhatsApp also renders edit popups without dialog roles or modal
        // test IDs. Recognize their visible title and dismiss control together;
        // never treat message content or the normal chat composer as a title.
        const editTitle =
          /^(?:edit message|编辑消息|编辑信息|編輯訊息|編輯消息|editar mensagem|editar mensaje|modifier le message|nachricht bearbeiten|modifica messaggio|редактировать сообщение)$/i;
        const roots: HTMLElement[] = [];
        for (
          let root = input.parentElement;
          root && !root.matches('body, #app');
          root = root.parentElement
        ) {
          // New WhatsApp editors can live directly in #main with neither a
          // modal marker nor an identifiable close icon. Examine each local
          // ancestor; title + save control still distinguishes them from chat.
          roots.push(root);
        }
        const editRoot = roots.find(
          root =>
            root.matches(
              '[data-testid="edit-message-dialog"], [data-testid="edit-message-modal"], [data-testid="edit-msg"]',
            ) ||
            (Boolean(root.querySelector(editConfirmSelector)) &&
              [
                ...root.querySelectorAll<HTMLElement>(
                  'header, h1, h2, [role="heading"], [data-testid="dialog-title"], span, div',
                ),
              ].some(
                node =>
                  !node.closest(
                    `${editorSelector}, [data-id], .message-in, .message-out, [data-zl-translation]`,
                  ) && editTitle.test((node.textContent || '').trim()),
              )) ||
            (Boolean(root.querySelector(editConfirmSelector)) &&
              /(?:^|\n)\s*(?:edit message|编辑消息|编辑信息|編輯訊息|編輯消息|editar mensagem|editar mensaje|modifier le message|nachricht bearbeiten|modifica messaggio|редактировать сообщение)\s*(?:\n|$)/i.test(
                // eslint-disable-next-line unicorn/prefer-dom-node-text-content -- Visible heading line boundaries distinguish edit dialogs from other popups.
                root.innerText || '',
              )),
        );
        if (editRoot?.querySelector(editSubmitSelector)) {
          if (!state.mediaRoots.has(editRoot)) {
            state.mediaSequence += 1;
            state.mediaRoots.set(editRoot, state.mediaSequence);
          }
          const preview = editRoot.querySelector<HTMLElement>(
            '[data-id], .message-out .selectable-text, [data-testid="msg-text"]',
          );
          candidates.push({
            input,
            root: editRoot,
            submitSelector: editSubmitSelector,
            editing: true,
            key: JSON.stringify([
              'edit',
              state.mediaRoots.get(editRoot),
              preview && !input.contains(preview)
                ? preview.dataset.id || preview.textContent
                : '',
            ]),
          });
          continue;
        }

        const caption =
          input.closest(
            '[data-testid="media-caption-input-container"], [data-testid="media-caption-input"], [data-testid="media-editor-caption"]',
          ) ||
          /caption|添加说明|添加描述|添加文字|输入说明/i.test(
            input.getAttribute('aria-label') || '',
          );
        let root = input.parentElement;
        for (; root && !root.matches('body, #app'); root = root.parentElement) {
          const media =
            root.matches('[data-testid="media-editor"]') ||
            [
              ...root.querySelectorAll(
                `img[src], video, canvas, object[data], embed[src], [data-testid="media-preview"], [data-testid="media-editor"], ${documentSelector}`,
              ),
            ].some(
              node =>
                !input.contains(node) &&
                !node.closest(
                  'button, [role="button"], header, [data-id], .message-in, .message-out, [data-testid="msg-container"], [data-testid*="quoted"], [data-testid="reply-context"], [data-testid="reply-preview"], [data-testid="quoted-message"], blockquote',
                ),
            );
          if (
            root.querySelector(sendSelector) &&
            (media ||
              (caption &&
                (root.matches('[role="dialog"]') ||
                  Boolean(root.closest('[data-testid="drawer-middle"]')))))
          ) {
            if (!state.mediaRoots.has(root)) {
              state.mediaSequence += 1;
              state.mediaRoots.set(root, state.mediaSequence);
            }
            const sources = [
              ...root.querySelectorAll<HTMLImageElement | HTMLVideoElement>(
                'img[src], video',
              ),
            ]
              .filter(node => !input.contains(node))
              .map(
                node =>
                  node.getAttribute('src') ||
                  (node as HTMLVideoElement).currentSrc ||
                  '',
              );
            const selected = [
              ...root.querySelectorAll<HTMLElement>(
                '[aria-selected="true"], [data-selected="true"]',
              ),
            ].map(node => [
              node.dataset.id,
              node.getAttribute('aria-label'),
              node.querySelector('img')?.getAttribute('src'),
            ]);
            const files = [
              ...root.querySelectorAll<HTMLElement>(
                '[title], [data-filename], [data-testid="document-preview"], [data-testid="document-thumb"]',
              ),
            ]
              .filter(
                node =>
                  !node.contains(input) &&
                  !input.contains(node) &&
                  !node.closest('button, [role="button"]'),
              )
              .map(node => [
                node.dataset.filename,
                node.getAttribute('title'),
                node.dataset.id,
              ]);
            candidates.push({
              input,
              root,
              key: JSON.stringify([
                state.mediaRoots.get(root),
                sources,
                selected,
                files,
              ]),
            });
            break;
          }
        }
      }
      if (candidates.length > 0) {
        const exact =
          preferred &&
          candidates.find(
            item => item.input === preferred || item.input.contains(preferred),
          );
        if (exact) return exact;
        const focused = candidates.find(
          item =>
            item.input === document.activeElement ||
            item.input.contains(document.activeElement),
        );
        const targeted =
          preferred &&
          candidates
            .filter(item => item.root.contains(preferred))
            .sort((a, b) =>
              a.root === b.root ? 0 : a.root.contains(b.root) ? 1 : -1,
            );
        if (targeted?.length) {
          if (focused && targeted.includes(focused)) return focused;
          return targeted[0];
        }
        return focused || (candidates.length === 1 ? candidates[0] : undefined);
      }
      const inputs = [
        ...document.querySelectorAll<HTMLElement>(
          '#main footer :is([contenteditable="true"], [contenteditable="plaintext-only"], [contenteditable=""]), #main [data-testid="conversation-compose-box-input"] :is([contenteditable="true"], [contenteditable="plaintext-only"], [contenteditable=""]), #main [data-testid="conversation-compose-box"] :is([contenteditable="true"], [contenteditable="plaintext-only"], [contenteditable=""])',
        ),
      ].filter(node => visible(node));
      const input =
        inputs.find(
          node => node === preferred || node.contains(preferred || null),
        ) ||
        inputs.find(
          node =>
            node === document.activeElement ||
            node.contains(document.activeElement),
        ) ||
        (inputs.length === 1 ? inputs[0] : undefined);
      const root =
        input?.closest<HTMLElement>('footer') ||
        input?.closest<HTMLElement>(
          '[data-testid="conversation-compose-box"]',
        ) ||
        input?.parentElement;
      const quote = root?.querySelector<HTMLElement>(
        '[data-testid*="quoted"], [data-testid="reply-context"], [data-testid="reply-preview"], [data-testid="quoted-message"]',
      );
      return input && root
        ? {
            input,
            root,
            key: JSON.stringify([
              'text',
              quote?.dataset.id ||
                quote?.getAttribute('data-message-id') ||
                quote?.textContent ||
                '',
            ]),
            editing: false,
          }
        : undefined;
    };
    const composer = () => composerContext()?.input;
    state.inspectComposer = () => {
      const current = composerContext();
      return current
        ? {
            recognized: true,
            kind:
              current.editing === true
                ? 'edit'
                : current.editing === false
                  ? 'text'
                  : 'media',
            editor: current.input.tagName,
            root: current.root.tagName,
          }
        : { recognized: false };
    };
    state.contextKey = (input: HTMLElement) => {
      const context = composerContext();
      return context?.input === input ? context.key : undefined;
    };
    const chatKey = () => {
      if (
        !document.querySelector('#main, #pane-side, #side') ||
        document.querySelector(
          '[data-ref] canvas, [data-testid="qrcode"], [data-testid="link-device-phone-number-code-screen"]',
        )
      )
        return '';
      try {
        const chat = page.require('WAWebChatGetters').getActiveChat?.();
        if (chat?.id) return chat.id._serialized;
      } catch {
        /* Fall back to chat identity in the header. */
      }
      const messageId = document
        .querySelector('#main [data-id]')
        ?.getAttribute('data-id');
      const match = messageId?.match(/(?:true|false)_([^_]+)_/);
      if (match) return match[1];
      return (
        document
          .querySelector('#main header [data-id]')
          ?.getAttribute('data-id') ||
        document.querySelector('#main header [title]')?.getAttribute('title') ||
        ''
      );
    };
    const positionNotice = () => {
      const n = document.querySelector<HTMLElement>('#zl-translation-status');
      const input = state.noticeAnchor as HTMLElement | undefined;
      if (!n || !input || n.style.display === 'none') return;
      const anchor = input.closest('footer') || input;
      const bounds = anchor.getBoundingClientRect();
      if (!input.isConnected || !bounds.width || !bounds.height) {
        n.style.display = 'none';
        state.noticeAnchor = undefined;
        state.noticeResizeObserver?.disconnect();
        return;
      }
      const width = Math.max(1, Math.min(bounds.width, window.innerWidth - 16));
      n.style.boxSizing = 'border-box';
      n.style.maxWidth = `${width}px`;
      n.style.whiteSpace = 'normal';
      n.style.overflowWrap = 'anywhere';
      n.style.bottom = 'auto';
      n.style.left = `${Math.max(8, Math.min(bounds.left, window.innerWidth - n.offsetWidth - 8))}px`;
      n.style.top = `${Math.max(8, bounds.top - n.offsetHeight - 8)}px`;
    };
    state.positionNotice = positionNotice;
    if (typeof ResizeObserver !== 'undefined')
      state.noticeResizeObserver = new ResizeObserver(positionNotice);
    listen(window, 'resize', positionNotice);
    listen(document, 'scroll', positionNotice, true);
    const notice = (text: string, input?: HTMLElement) => {
      clearTimeout(state.noticeTimer);
      state.noticeTimer = undefined;
      let n = document.querySelector<HTMLElement>('#zl-translation-status');
      if (!n) {
        n = document.createElement('div');
        n.id = 'zl-translation-status';
        n.style.cssText =
          'position:fixed;bottom:86px;left:25%;max-width:65%;z-index:9999;padding:8px 14px;background:#17395e;color:white;border-radius:8px;pointer-events:none;height:auto;font:14px sans-serif';
        document.body.append(n);
      }
      n.textContent = text;
      n.style.display = text ? 'block' : 'none';
      state.noticeResizeObserver?.disconnect();
      state.noticeAnchor =
        text === '禁止发送中文' ? input || composer() : undefined;
      if (state.noticeAnchor) {
        positionNotice();
        state.noticeResizeObserver?.observe(
          state.noticeAnchor.closest('footer') || state.noticeAnchor,
        );
        state.noticeResizeObserver?.observe(n);
      } else {
        n.style.top = 'auto';
        n.style.bottom = '86px';
        n.style.left = '25%';
        n.style.maxWidth = '65%';
      }
      if (text === '禁止发送中文') {
        state.noticeTimer = setTimeout(() => {
          state.noticeTimer = undefined;
          if (
            page.__zlTranslation === state &&
            n.textContent === '禁止发送中文'
          )
            notice('');
        }, 5000);
      }
    };
    state.normalizeText = (text: string) =>
      text
        .replaceAll('\u00A0', ' ')
        .replaceAll('\r\n', '\n')
        .replaceAll('\u200B', '')
        .trim();
    state.notice = notice;
    state.composer = composer;
    state.chatKey = chatKey;
    state.incomingContext = (bubble: HTMLElement, text: string): string => {
      const chat = state.chatKey();
      let sourceContext = '';
      if (
        state.config.receiveSource === 'auto' &&
        text.length <= 80 &&
        /^\d+@(c\.us|lid)$/.test(chat)
      ) {
        const candidates = [
          ...document.querySelectorAll<HTMLElement>(
            '#main [data-id^="false_"]',
          ),
        ].filter(
          node =>
            node.dataset.id?.startsWith(`false_${chat}_`) &&
            !node.contains(bubble) &&
            !bubble.contains(node) &&
            node.compareDocumentPosition(bubble) ===
              Node.DOCUMENT_POSITION_FOLLOWING,
        );
        for (const candidate of candidates.slice(-8).reverse()) {
          const sample = state
            .readIncoming(state.messageBubble(candidate))
            .trim();
          if (
            sample.length <= 1000 &&
            (sample.match(/\p{L}/gu) || []).length >= 20
          ) {
            sourceContext = sample;
            break;
          }
        }
      }
      return sourceContext;
    };
    state.incomingKey = (text: string, bubble: HTMLElement, sample?: string) =>
      JSON.stringify([
        state.signature,
        text,
        ...(state.config.receiveSource === 'auto' && text.length <= 80
          ? [state.chatKey(), sample ?? state.incomingContext(bubble, text)]
          : []),
      ]);

    // Adjust only for our own added/removed translation height. Never force a
    // chat to the bottom if WhatsApp/user has selected an unread/history anchor.
    state.withScroll = (node: Element | null, mutate: () => void) => {
      // A native menu anchors to the current message. Render translations
      // immediately, but do not programmatically scroll its anchor out from
      // under it. Normal history/bottom anchoring is unchanged outside menus.
      if (state.nativeMenuVisible()) {
        mutate();
        return;
      }
      let scroller = node?.parentElement;
      while (
        scroller &&
        !(
          scroller.clientHeight > 100 &&
          /auto|scroll/.test(getComputedStyle(scroller).overflowY)
        )
      )
        scroller = scroller.parentElement;
      if (!scroller) {
        mutate();
        return;
      }
      const pinned =
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 8;
      const bounds = scroller.getBoundingClientRect();
      const anchor = [
        ...scroller.querySelectorAll<HTMLElement>(
          '[data-id], .message-in, .message-out, [data-pre-plain-text]',
        ),
      ].find(n => n.getBoundingClientRect().bottom > bounds.top + 1);
      const before = anchor?.getBoundingClientRect().top;
      mutate();
      if (pinned)
        scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
      else if (anchor?.isConnected && before !== undefined)
        scroller.scrollTop += anchor.getBoundingClientRect().top - before;
    };
    state.receiveKey = (c: TranslationConfig) =>
      JSON.stringify([
        c.receiveEngine,
        c.receiveSource,
        c.receiveTarget,
        c.cacheRevision,
      ]);
    state.signature = state.receiveKey(config);
    state.remember = (key: string, text: string) => {
      state.memo.delete(key);
      state.memo.set(key, text);
      if (state.memo.size > 800)
        state.memo.delete(state.memo.keys().next().value);
    };
    state.renderTranslation = (record: any, text: string) => {
      const current = record;
      const value = text.trimEnd();
      if (!current.refresh) {
        current.label.textContent = value;
        return;
      }
      const last = [
        ...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(
          value,
        ),
      ].at(-1);
      const index = last?.index || 0;
      current.label.textContent = value.slice(0, index);
      const tail = document.createElement('span');
      tail.dataset.zlTranslationTail = 'true';
      tail.style.cssText =
        'white-space:nowrap;overflow-wrap:normal;word-break:normal';
      tail.append(document.createTextNode(value.slice(index)), current.refresh);
      current.label.append(tail);
      current.refresh.style.color = state.color;
    };
    state.restore = (record: any, text: string) => {
      const current = record;
      state.withScroll(current.container, () => {
        current.status = 'done';
        state.renderTranslation(current, text);
        current.label.title = '';
        current.label.style.display = '';
        current.label.style.whiteSpace = 'pre-wrap';
        current.label.style.fontSize = '';
        current.label.style.overflow = '';
        current.label.style.textOverflow = '';
        current.button.title = '';
        current.container.style.borderTop = `1px dashed ${state.color || '#ffe45c'}`;
        current.button.disabled = false;
        current.button.hidden = true;
        current.button.style.display = 'none';
        current.container.style.minWidth = 'calc(1em + 34px)';
        if (current.refresh) {
          current.refresh.hidden = false;
          current.refresh.disabled = false;
          current.refresh.removeAttribute('aria-busy');
          current.refresh.title = '重新翻译（重新请求，不使用缓存）';
        }
      });
    };
    state.cancelPending = () => {
      for (const job of state.pending.values()) {
        const current = job.record;
        if (job.direction === 'incoming' && current?.status === 'pending') {
          current.status = 'idle';
          if (current.refresh) {
            current.refresh.disabled = false;
            current.refresh.removeAttribute('aria-busy');
          }
          current.button.disabled = false;
          current.button.textContent = '点击翻译';
          current.button.hidden = false;
          current.button.style.display = 'inline-flex';
          current.container.style.minWidth = '76px';
          current.autoAttempted = true;
        }
      }
      state.pending.clear();
      state.queue = [];
      state.busy = false;
    };
    state.expireIncoming = () => {
      for (const [id, job] of state.pending) {
        if (job.direction !== 'incoming' || Date.now() - job.createdAt < 60_000)
          continue;
        state.pending.delete(id);
        state.queue = state.queue.filter(request => request.id !== id);
        const current = job.record;
        if (current?.status === 'pending') {
          current.status = 'idle';
          // One quiet automatic retry before asking the user to click.
          const retry = !job.manual && (current.autoRetries || 0) < 1;
          current.autoRetries = (current.autoRetries || 0) + 1;
          current.autoAttempted = !retry;
          current.retryAt = Date.now() + 2000;
          current.button.disabled = false;
          current.button.hidden = false;
          current.button.textContent = '点击翻译';
          current.button.style.display = 'inline-flex';
          current.button.title = '翻译等待超时，请点击重试';
          if (current.refresh) {
            current.refresh.disabled = false;
            current.refresh.removeAttribute('aria-busy');
          }
        }
      }
    };
    const discardStaleOutgoing = (context?: {
      input: HTMLElement;
      key: string;
    }) => {
      for (const [id, job] of state.pending) {
        if (job.direction !== 'outgoing') continue;
        if (
          !job.input.isConnected ||
          (context &&
            (job.input !== context.input ||
              job.context !== context.key ||
              job.chat !== chatKey()))
        ) {
          state.pending.delete(id);
          state.queue = state.queue.filter(item => item.id !== id);
        }
      }
      state.busy = [...state.pending.values()].some(
        job => job.direction === 'outgoing',
      );
    };
    const submissionEvents = [
      'pointerdown',
      'mousedown',
      'pointerup',
      'mouseup',
      'click',
    ];
    let blockedSubmission: Element | null = null;
    const intercept = (event: Event) => {
      if (!state.config.outgoing && !state.config.blockChinese) return;
      const pointer = submissionEvents.includes(event.type);
      if (pointer && (event as MouseEvent).button !== 0) return;
      if (event.type === 'pointerdown') blockedSubmission = null;
      const context = composerContext(event.target as Element);
      const input = context?.input;
      // A cancelled edit/previous attachment must not keep a new composer busy
      // until its provider request finishes. Its late result is then ignored.
      discardStaleOutgoing(context);
      if (!input || !context) {
        const target = event.target as Element;
        const root = target?.closest?.(
          `footer, ${editDialogSelector}, #main, [data-testid="media-editor"]`,
        );
        if (
          root?.querySelector(editorSelector) &&
          ((pointer &&
            target.closest(`${sendSelector}, ${editSubmitSelector}`)) ||
            (event.type === 'keydown' &&
              (event as KeyboardEvent).key === 'Enter' &&
              !(event as KeyboardEvent).shiftKey))
        ) {
          event.preventDefault();
          event.stopImmediatePropagation();
          notice(
            '暂未识别到消息输入框，已阻止原文发送；请重新打开编辑窗口后重试',
          );
        }
        return;
      }
      const key = event as KeyboardEvent;
      const sendKey =
        event.type === 'keydown' &&
        key.key === 'Enter' &&
        !key.shiftKey &&
        !key.isComposing;
      const target = event.target as Element;
      const control = target?.closest('button, [role="button"]');
      const submitSelector = context.submitSelector || sendSelector;
      const sendNode =
        target?.closest(submitSelector) ||
        control?.querySelector(submitSelector);
      const sendClick =
        pointer && Boolean(sendNode && context.root.contains(sendNode));
      if (
        !(sendKey && (target === input || input.contains(target))) &&
        !sendClick
      )
        return;
      if (
        key.repeat ||
        (event.type === 'click' && (event as MouseEvent).detail > 1)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      const submissionControl = control || sendNode;
      if (
        pointer &&
        event.type !== 'pointerdown' &&
        blockedSubmission &&
        blockedSubmission === submissionControl
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.type === 'click') blockedSubmission = null;
        return;
      }
      const text = state.readText(input);
      if (!text.trim()) return;
      const approvedHere =
        state.approved?.input === input &&
        state.approved.chat === chatKey() &&
        state.approved.context === context.key &&
        !state.busy;
      if (
        state.config.blockChinese &&
        /\p{Script=Han}/u.test(text) &&
        (!state.config.outgoing ||
          !state.needsTranslation(text) ||
          approvedHere)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.type === 'pointerdown')
          blockedSubmission = submissionControl || null;
        notice('禁止发送中文', input);
        return;
      }
      if (!state.config.outgoing) {
        notice('');
        return;
      }
      if (!state.needsTranslation(text)) {
        state.approved = null;
        state.failedReplacement = null;
        for (const [id, job] of state.pending) {
          if (job.direction === 'outgoing') state.pending.delete(id);
        }
        state.queue = state.queue.filter(job => job.direction !== 'outgoing');
        state.busy = false;
        notice('');
        return;
      }
      if (
        state.failedReplacement?.input === input &&
        state.failedReplacement.chat === chatKey() &&
        state.failedReplacement.context === context.key &&
        state.failedReplacement.text === text
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        notice(
          '上次译文未完整替换，已暂停重试以防重复追加；请修改草稿或关闭发送翻译后发送',
        );
        return;
      }
      // Approval belongs to this composer and chat, and survives deliberate corrections.
      if (
        state.approved?.input === input &&
        state.approved.chat === chatKey() &&
        state.approved.context === context.key &&
        !state.busy
      ) {
        if (event.type === 'click' || event.type === 'keydown')
          state.approved = null;
        notice('');
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      // A fast cached result must not turn the remainder of this same mouse
      // gesture into confirmation. The user confirms with a separate gesture.
      if (event.type === 'pointerdown')
        blockedSubmission = submissionControl || null;
      if (state.busy) {
        notice(
          context.editing
            ? '正在翻译，请等待；修改尚未保存'
            : '正在翻译，请等待；消息尚未发送',
        );
        return;
      }
      if (text.length > 12_000) {
        notice('文本超过 12000 字符，消息尚未发送');
        return;
      }
      state.sequence += 1;
      const id = state.sequence;
      state.busy = true;
      state.pending.set(id, {
        input,
        text,
        chat: chatKey(),
        context: context.key,
        editing: context.editing === true,
        direction: 'outgoing',
      });
      state.queue.unshift({
        id,
        token: state.token,
        text,
        direction: 'outgoing',
      });
      notice(
        context.editing ? '正在翻译，修改尚未保存…' : '正在翻译，消息尚未发送…',
      );
    };
    const translationControl = (event: Event) => {
      const target = event.target as Element;
      const control = target?.closest<HTMLElement>(
        '[data-zl-retranslate], [data-zl-translate]',
      );
      const container = control?.closest('[data-zl-translation]');
      const record = container && state.controls.get(container);
      if (!control || !record) return;
      event.stopImmediatePropagation();
      if (event.type !== 'click') return;
      event.preventDefault();
      record.request(true, Object.hasOwn(control.dataset, 'zlRetranslate'));
    };
    for (const type of [
      'pointerdown',
      'mousedown',
      'pointerup',
      'mouseup',
      'click',
    ])
      listen(window, type, translationControl, true);
    for (const type of [...submissionEvents, 'keydown'])
      listen(window, type, intercept, true);
    const clearApproval = () => {
      state.approved = null;
      state.failedReplacement = null;
      notice('');
    };
    // A whole-draft replacement is a new message, even when Chromium emits a
    // single input event and the editor never has an observable empty value.
    // Partial corrections still keep the second-click confirmation flow.
    listen(
      window,
      'beforeinput',
      event => {
        const input = state.approved?.input as HTMLElement | undefined;
        if (!input?.contains(event.target as Node)) return;
        const selection = document.getSelection();
        const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
        if (
          ['historyUndo', 'historyRedo'].includes(event.inputType) ||
          (range &&
            !range.collapsed &&
            input.contains(range.startContainer) &&
            input.contains(range.endContainer) &&
            state.normalizeText(state.readText(range.cloneContents())) ===
              state.normalizeText(state.readText(input)))
        )
          clearApproval();
      },
      true,
    );
    listen(
      window,
      'input',
      event => {
        const input = state.approved?.input as HTMLElement | undefined;
        if (
          input?.contains(event.target as Node) &&
          !state.readText(input).trim()
        )
          clearApproval();
      },
      true,
    );
    // Restore cached text and controls in the guest's next frame; the host poll
    // only drains provider work, so it must not delay local cache presentation.
    state.scheduleScan = () => {
      if (state.scanFrame || !state.ready) return;
      state.scanFrame = requestAnimationFrame(() => {
        state.scanFrame = undefined;
        if (page.__zlTranslation !== state || !state.ready) return;
        translationTick(state.config, false);
      });
    };
    // Changing chats invalidates an approved composer, even if React reuses its node.
    state.observer = new MutationObserver(changes => {
      discardStaleOutgoing();
      if (
        state.approved &&
        (!state.approved.input.isConnected ||
          !state.readText(state.approved.input).trim())
      )
        clearApproval();
      if (
        changes.every(
          change =>
            (change.target as Element).closest?.('[data-zl-translation]') ||
            (change.type === 'childList' &&
              [...change.addedNodes, ...change.removedNodes].length > 0 &&
              [...change.addedNodes, ...change.removedNodes].every(
                n =>
                  n.nodeType === 1 &&
                  (n as Element).matches('[data-zl-translation]'),
              )),
        )
      )
        return;
      // Performance: WhatsApp constantly mutates the chat list, presence and
      // timers outside the open conversation. Only the conversation panel (or
      // its replacement when switching chats) can change translatable bubbles.
      const main = document.querySelector('#main');
      if (main !== state.mainNode) state.mainNode = main;
      else if (
        main &&
        !changes.some(change => main.contains(change.target as Node))
      )
        return;
      state.dirty = true;
      const next = chatKey();
      if (next !== state.activeChat) {
        if (state.approved || state.busy)
          notice('聊天已切换，消息未发送；请重新翻译');
        state.approved = null;
        state.cancelPending();
        state.activeChat = next;
        state.cacheChecked.clear();
        state.previewBlockedChat = undefined;
        state.settleUntil = Date.now() + 500;
      }
      state.scheduleScan();
    });
    state.mainNode = document.querySelector('#main');
    state.activeChat = chatKey();
    state.previewBlockedChat = config.preview ? state.activeChat : undefined;
    listen(
      document,
      'scroll',
      (event: Event) => {
        const main = document.querySelector('#main');
        const target = event.target as Node | null;
        if (main && target && target !== document && !main.contains(target))
          return;
        state.dirty = true;
        state.scheduleScan();
      },
      { capture: true, passive: true },
    );
    listen(document, 'visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        state.dirty = true;
        state.scheduleScan();
      }
    });
    state.observer.observe(document.body, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['title', 'data-id', 'aria-hidden'],
    });
    state.ready = true;
  }
  const state = page.__zlTranslation;
  state.expireIncoming();
  if (
    JSON.stringify({ ...state.config, textColor: config.textColor }) !==
    JSON.stringify(config)
  ) {
    state.approved = null;
    state.failedReplacement = null;
    state.cancelPending();
    if (state.signature !== state.receiveKey(config) || !config.incoming) {
      state.incoming = new WeakMap();
      state.incomingByBubble = new WeakMap();
      state.withScroll(document.querySelector('[data-zl-translation]'), () =>
        state
          .translationNodes(document, '[data-zl-translation]')
          .forEach((n: Element) => n.remove()),
      );
    }
    if (config.preview && (!state.config.preview || !state.config.incoming))
      state.previewBlockedChat = state.chatKey();
    state.signature = state.receiveKey(config);
    state.cacheChecked.clear();
    state.dirty = true;
    state.notice('');
  }
  state.config = config;
  state.positionNotice?.();
  const textColor =
    config.textColor && CSS.supports('color', config.textColor)
      ? config.textColor
      : '#ffe45c';
  if (state.color !== textColor) {
    state.color = textColor;
    for (const label of document.querySelectorAll<HTMLElement>(
      '[data-zl-translation-text], [data-zl-retranslate]',
    ))
      if (!label.closest(nativeMenu)) label.style.color = textColor;
    for (const container of document.querySelectorAll<HTMLElement>(
      '[data-zl-translation]',
    ))
      if (!container.closest(nativeMenu))
        container.style.borderTopColor = textColor;
  }
  const scan =
    config.incoming &&
    (state.dirty ||
      (state.autoDeferred && Date.now() >= state.settleUntil) ||
      Date.now() - state.lastScan > 2500);
  if (scan) {
    state.dirty = false;
    state.autoDeferred = false;
    state.lastScan = Date.now();
    // Prefer semantic body markers, not WhatsApp's changing generated classes.
    const bodies = new Set<HTMLElement>();
    const scope =
      '#main, [data-testid="conversation-panel-messages"], [data-testid="conversation-panel-wrapper"]';
    for (const root of document.querySelectorAll<HTMLElement>(scope)) {
      for (const body of root.querySelectorAll<HTMLElement>(
        '[data-pre-plain-text], .message-in, .message-out, [data-id], [data-testid="msg-container"], [role="row"]',
      )) {
        if (
          !body.closest(
            `${state.nativeMenu}, footer, header, [contenteditable="true"], [data-zl-translation]`,
          )
        )
          bodies.add(body);
      }
    }
    const seenBubbles = new Set<HTMLElement>();
    const seenIdentities = new Set<string>();
    let processed = 0;
    for (const body of bodies) {
      const rect = body.getBoundingClientRect();
      if (
        rect.bottom < 0 ||
        rect.top > window.innerHeight + 80 ||
        rect.height === 0
      )
        continue;
      const candidate = [
        body,
        ...body.querySelectorAll<HTMLElement>(
          '.selectable-text, [data-testid="msg-text"], [data-testid="selectable-text"], [data-pre-plain-text] [dir="auto"], [data-lexical-text="true"]',
        ),
      ].find(
        node =>
          (node.matches(
            '.selectable-text, [data-testid="msg-text"], [data-testid="selectable-text"], [data-lexical-text="true"]',
          ) ||
            (node.matches('[data-pre-plain-text]') &&
              !node.querySelector(
                '.selectable-text, [data-testid="msg-text"], [data-testid="selectable-text"], [dir="auto"]',
              )) ||
            (node.matches('[dir="auto"]') &&
              !!node.closest('[data-pre-plain-text]'))) &&
          !node.closest(
            `${state.nativeMenu}, footer, header, [contenteditable="true"], [data-zl-translation], [data-testid*="quoted"], [data-testid*="link-preview"], blockquote`,
          ),
      );
      if (!candidate) continue;
      const bubble = state.messageBubble(candidate) as HTMLElement;
      if (seenBubbles.has(bubble)) continue;
      seenBubbles.add(bubble);
      if (state.isNonTranslatableBubble(bubble)) {
        for (const decoration of state.translationNodes(
          bubble,
          '[data-zl-translation], [data-zl-translation-text], [data-zl-retranslate], [data-zl-translate]',
        ))
          decoration.remove();
        for (const [id, job] of state.pending)
          if (job.direction === 'incoming' && job.input === bubble) {
            state.pending.delete(id);
            state.queue = state.queue.filter(
              (request: TranslationRequest) => request.id !== id,
            );
          }
        state.incoming.delete(bubble);
        state.incomingByBubble.delete(bubble);
        continue;
      }
      const sourceNodes = state.incomingNodes(bubble) as HTMLElement[];
      const textNode = sourceNodes[0];
      if (!textNode) continue;
      const text = state.readIncoming(bubble);
      if (!text || text.length > 12_000 || !state.needsTranslation(text))
        continue;
      const messageId = bubble.matches(
        '[data-id^="true_"], [data-id^="false_"]',
      )
        ? bubble.dataset.id
        : '';
      const identity = `${state.chatKey()}:${messageId || ''}`;
      if (messageId && seenIdentities.has(identity)) {
        state
          .translationNodes(
            bubble,
            '[data-zl-translation], [data-zl-translation-text], [data-zl-retranslate], [data-zl-translate]',
          )
          .forEach((node: Element) => node.remove());
        continue;
      }
      if (processed >= 24) break;
      processed += 1;
      if (messageId) seenIdentities.add(identity);
      let record = state.incomingByBubble.get(bubble);
      if (!record && messageId) {
        for (const job of state.pending.values())
          if (
            job.direction === 'incoming' &&
            job.record?.identity === identity &&
            job.text === text
          ) {
            record = job.record;
            break;
          }
      }
      if (!record || record.text !== text || record.identity !== identity) {
        record?.container.remove();
        // A rebuilt bubble may carry a cloned decoration without its WeakMap
        // record. It is ours to replace; never append a second copy beside it.
        for (const decoration of state.translationNodes(
          bubble,
          '[data-zl-translation], [data-zl-translation-text], [data-zl-retranslate], [data-zl-translate]',
        ))
          decoration.remove();
        const container = document.createElement('div');
        container.dataset.zlTranslation = 'true';
        container.style.cssText =
          'height:auto;clear:both;min-width:76px;max-width:100%;box-sizing:border-box;contain:inline-size;padding:4px 0 1px;margin-top:3px;white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;line-height:inherit';
        const sourceStyle = getComputedStyle(textNode);
        container.style.font = sourceStyle.font;
        container.style.lineHeight = sourceStyle.lineHeight;
        container.style.letterSpacing = sourceStyle.letterSpacing;
        container.dir = 'auto';
        const label = document.createElement('span');
        container.setAttribute('aria-live', 'polite');
        label.dataset.zlTranslationText = 'true';
        label.style.cssText =
          'height:auto;white-space:pre-wrap;overflow-wrap:anywhere';
        label.style.color = state.color;
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.zlTranslate = 'true';
        button.textContent = '点击翻译';
        button.style.cssText =
          'display:inline-flex;align-items:center;justify-content:flex-start;flex:0 0 auto;width:auto;min-width:76px;max-width:none;height:24px;border:0;border-radius:6px;background:transparent;color:#53bdeb;padding:2px 0;margin:2px 0;box-sizing:border-box;white-space:nowrap;word-break:normal;overflow-wrap:normal;writing-mode:horizontal-tb;cursor:pointer;font:500 13px/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;opacity:.92;transition:opacity .15s ease';
        const refresh = document.createElement('button');
        refresh.type = 'button';
        refresh.dataset.zlRetranslate = 'true';
        refresh.setAttribute('aria-label', '重新翻译');
        refresh.title = '重新翻译（重新请求，不使用缓存）';
        refresh.innerHTML =
          '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M20 7a9 9 0 1 0 1 8M20 3v5h-5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M11.7 7.5l.8 1M8.4 10h7.2M14 10c-.9 2.8-2.6 4.6-5.8 6M10.2 10.8c1 2.2 2.9 4 5.9 5.2" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>';
        refresh.hidden = true;
        refresh.style.cssText =
          'border:0;background:transparent;color:inherit;vertical-align:middle;width:28px;height:28px;padding:2px;margin-left:4px;cursor:pointer;white-space:normal';
        refresh.style.color = state.color;
        // The refresh control moves into an unbreakable text tail on success.
        // Its SVG uses paths only, keeping label.textContent cache-safe.
        container.append(label, refresh, button);
        record = {
          input: bubble,
          text,
          identity,
          chat: state.chatKey(),
          cacheKey: state.incomingKey(text, bubble),
          container,
          label,
          button,
          refresh,
          status: 'idle',
          autoAttempted: false,
        };
        state.controls.set(container, record);
        const current = record;
        current.request = (manual: boolean, force = false) => {
          state.expireIncoming();
          if (
            !state.config.incoming ||
            current.chat !== state.chatKey() ||
            !current.input.isConnected
          ) {
            if (manual) state.notice('消息或翻译设置已变化，请在当前聊天重试');
            state.dirty = true;
            return;
          }
          if (current.status === 'pending') {
            if (manual) state.notice('正在翻译，请稍候');
            return;
          }
          const latestText = state.readIncoming(current.input).trim();
          if (!latestText.trim() || latestText.length > 12_000) {
            if (manual) state.notice('消息为空或超过 12000 字符，无法翻译');
            return;
          }
          if (
            (!manual && state.pending.size >= 8) ||
            state.pending.size >= 16
          ) {
            if (manual) state.notice('翻译队列繁忙，请稍后点击重试');
            return;
          }
          current.text = latestText;
          const sourceContext = state.incomingContext(
            current.input,
            latestText,
          );
          current.cacheKey = state.incomingKey(
            latestText,
            current.input,
            sourceContext,
          );
          if (force) state.memo.delete(current.cacheKey);
          const wasError = current.status === 'error';
          current.status = 'pending';
          if (wasError) {
            label.textContent = '';
            label.title = '';
            label.style.display = '';
            label.style.whiteSpace = 'pre-wrap';
            label.style.fontSize = '';
            label.style.overflow = '';
            label.style.textOverflow = '';
            button.title = '';
          }
          refresh.disabled = true;
          refresh.setAttribute('aria-busy', 'true');
          refresh.title = '正在重新翻译…';
          current.autoAttempted = true;
          button.disabled = true;
          button.textContent = '翻译中…';
          button.hidden = false;
          button.style.display = 'inline-flex';
          container.style.minWidth = '76px';
          if (!force) label.textContent = '';
          state.sequence += 1;
          const id = state.sequence;
          state.pending.set(id, {
            createdAt: Date.now(),
            direction: 'incoming',
            manual,
            input: current.input,
            text: current.text,
            bubble: current.input,
            record: current,
            chat: current.chat,
            cacheKey: current.cacheKey,
          });
          const request = {
            id,
            token: state.token,
            text: current.text,
            direction: 'incoming',
            manual,
            ...(sourceContext ? { sourceContext } : {}),
            ...(force ? { force: true } : {}),
          };
          if (manual) state.queue.unshift(request);
          else state.queue.push(request);
        };
      }
      // Move an existing controller after caption/whole-message replacement;
      // keep a single pending request and discard only our cloned decorations.
      for (const decoration of state.translationNodes(
        bubble,
        '[data-zl-translation]',
      ))
        if (decoration !== record.container) decoration.remove();
      for (const orphan of state.translationNodes(
        bubble,
        '[data-zl-translation-text], [data-zl-retranslate], [data-zl-translate]',
      ))
        if (!orphan.closest('[data-zl-translation]')) orphan.remove();
      const lastSource = sourceNodes.at(-1) || textNode;
      const mount = lastSource.closest('.copyable-text');
      // Native menus/reactions can be inserted after an existing translation.
      // Their insertion is not a reason to detach/reappend our container: that
      // changes the menu's anchor and can trigger repeated native re-layout.
      const target =
        mount && bubble.contains(mount)
          ? mount
          : lastSource === bubble
            ? bubble
            : lastSource.parentElement;
      const beforeSource =
        lastSource.compareDocumentPosition(record.container) ===
        Node.DOCUMENT_POSITION_PRECEDING;
      if (record.container.parentElement !== target || beforeSource)
        state.withScroll(textNode, () => {
          if (mount && bubble.contains(mount)) mount.append(record.container);
          else if (lastSource === bubble) bubble.append(record.container);
          else lastSource.after(record.container);
        });
      if (record.input !== bubble) {
        for (const job of state.pending.values())
          if (job.record === record) {
            job.input = bubble;
            job.bubble = bubble;
          }
        record.input = bubble;
      }
      state.incoming.set(bubble, record);
      state.incomingByBubble.set(bubble, record);
      const cached = state.memo.get(record.cacheKey);
      if (cached && record.status !== 'done' && record.status !== 'pending')
        state.restore(record, cached);
      if (
        config.preview &&
        state.previewBlockedChat !== state.chatKey() &&
        !record.autoAttempted &&
        record.status !== 'done' &&
        Date.now() >= (record.retryAt || 0)
      ) {
        if (
          Date.now() >= state.settleUntil &&
          (!state.cacheLookupEnabled || state.cacheChecked.has(record.cacheKey))
        )
          record.request(false);
        else state.autoDeferred = true;
      }
    }
  } else if (
    !config.incoming &&
    document.querySelector('[data-zl-translation]')
  )
    state.withScroll(document.querySelector('[data-zl-translation]'), () =>
      state
        .translationNodes(document, '[data-zl-translation]')
        .forEach((n: Element) => n.remove()),
    );
  return drain ? state.queue.splice(0, 8) : [];
}

// Read-only cache discovery: this never queues a provider request.
export function translationCacheRequests(): TranslationCacheBatch | null {
  if (globalThis.location.hostname !== 'web.whatsapp.com') return null;
  const state = (window as any).__zlTranslation;
  if (!state?.ready || !state.config.incoming) return null;
  state.cacheLookupEnabled = true;
  const chat = state.chatKey();
  const items: TranslationCacheBatch['items'] = [];
  const seen = new Set<string>();
  for (const container of document.querySelectorAll<HTMLElement>(
    '[data-zl-translation]',
  )) {
    const record = state.controls.get(container);
    if (
      !record ||
      record.chat !== chat ||
      record.status !== 'idle' ||
      record.autoAttempted
    )
      continue;
    const rect = container.getBoundingClientRect();
    if (!rect.height || rect.bottom < 0 || rect.top > window.innerHeight + 80)
      continue;
    const sourceContext = state.incomingContext(record.input, record.text);
    const key = state.incomingKey(record.text, record.input, sourceContext);
    record.cacheKey = key;
    if (
      state.cacheChecked.has(key) ||
      seen.has(key) ||
      [...state.pending.values()].some((job: any) => job.cacheKey === key)
    )
      continue;
    seen.add(key);
    items.push({
      key,
      text: record.text,
      ...(sourceContext ? { sourceContext } : {}),
    });
    if (items.length >= 24) break;
  }
  return { token: state.token, signature: state.signature, chat, items };
}

export function restoreTranslationCache(
  batch: TranslationCacheBatch,
  hits: { key: string; text: string }[],
): boolean {
  if (globalThis.location.hostname !== 'web.whatsapp.com') return false;
  const state = (window as any).__zlTranslation;
  if (
    !state?.config.incoming ||
    state.token !== batch.token ||
    state.signature !== batch.signature ||
    state.chatKey() !== batch.chat
  )
    return false;
  for (const item of batch.items) state.cacheChecked.add(item.key);
  while (state.cacheChecked.size > 800)
    state.cacheChecked.delete(state.cacheChecked.values().next().value);
  const values = new Map(hits.map(hit => [hit.key, hit.text]));
  for (const container of document.querySelectorAll<HTMLElement>(
    '[data-zl-translation]',
  )) {
    const record = state.controls.get(container);
    const text = values.get(record?.cacheKey);
    if (
      !record ||
      !text ||
      record.status !== 'idle' ||
      record.autoAttempted ||
      record.chat !== batch.chat ||
      !record.input.isConnected
    )
      continue;
    if (
      [...state.pending.values()].some(
        (job: any) => job.cacheKey === record.cacheKey,
      )
    )
      continue;
    if (state.readIncoming(record.input) !== record.text) continue;
    state.remember(record.cacheKey, text);
    state.restore(record, text);
  }
  state.dirty = true;
  state.scheduleScan?.();
  return true;
}

// Prepare a selection for Electron's native insertText, then verify the editor
// after that trusted input event. DOM/execCommand mutation is insufficient for Lexical.
export function translationResult(
  id: number,
  token: string,
  result: {
    text: string;
    error: boolean;
    message?: string;
    provider?: 'MyMemory' | 'Microsoft';
  },
  phase: 'prepare' | 'selected' | 'complete' = 'prepare',
): boolean {
  if (globalThis.location.hostname !== 'web.whatsapp.com') return false;
  const state = (window as any).__zlTranslation;
  if (state?.token !== token) return false;
  const job = state.pending.get(id);
  if (!job) return false;
  if (job.direction === 'outgoing') {
    const valid =
      job.input.isConnected &&
      state.composer() === job.input &&
      state.chatKey() === job.chat &&
      state.contextKey(job.input) === job.context;
    if (phase === 'complete') {
      state.pending.delete(id);
      state.busy = false;
      if (
        valid &&
        state.normalizeText(state.readText(job.input)) ===
          state.normalizeText(result.text)
      ) {
        state.approved = {
          input: job.input,
          chat: job.chat,
          context: job.context,
        };
        state.notice(
          job.editing
            ? '译文已填入：请校正后再次保存修改'
            : '译文已填入：请校正后再次发送',
        );
      } else {
        if (valid)
          state.failedReplacement = {
            input: job.input,
            chat: job.chat,
            context: job.context,
            text: state.readText(job.input),
          };
        state.notice(
          '输入框或聊天已变化，译文未确认；消息尚未发送，请核查草稿',
        );
      }
      return false;
    }
    if (
      !valid ||
      state.readText(job.input) !== job.text ||
      result.error ||
      !result.text?.trim()
    ) {
      if (
        valid &&
        job.insertionStarted &&
        state.readText(job.input) !== job.text
      )
        state.failedReplacement = {
          input: job.input,
          chat: job.chat,
          context: job.context,
          text: state.readText(job.input),
        };
      state.pending.delete(id);
      state.busy = false;
      state.notice(
        result.error
          ? `${result.message || '翻译失败'}；消息尚未发送，请重试`
          : '输入内容或聊天已变化，本次译文已丢弃；消息尚未发送',
      );
      return false;
    }
    if (state.normalizeText(job.text) === state.normalizeText(result.text)) {
      state.pending.delete(id);
      state.busy = false;
      state.approved = {
        input: job.input,
        chat: job.chat,
        context: job.context,
      };
      state.notice(
        job.editing
          ? '内容无需改写，请确认后再次保存修改'
          : '内容无需改写，请确认后再次发送',
      );
      return false;
    }
    if (phase === 'selected') {
      const selection = document.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (
        !range ||
        (!job.input.contains(selection?.anchorNode || null) &&
          selection?.anchorNode !== job.input) ||
        state.normalizeText(state.readText(range.cloneContents())) !==
          state.normalizeText(job.text)
      ) {
        state.pending.delete(id);
        state.busy = false;
        state.notice('未完整选中输入内容，已停止替换，原文未发送');
        return false;
      }
      job.insertionStarted = true;
      return true;
    }
    job.input.focus();
    // Focus handlers may replace the editor; revalidate before selecting anything.
    if (
      state.composer() !== job.input ||
      state.contextKey(job.input) !== job.context ||
      state.chatKey() !== job.chat ||
      state.readText(job.input) !== job.text
    ) {
      state.pending.delete(id);
      state.busy = false;
      state.notice('输入框已变化，原文未发送；请重新翻译');
      return false;
    }
    const range = document.createRange();
    range.selectNodeContents(job.input);
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    if (
      !selection ||
      (selection.anchorNode !== job.input &&
        !job.input.contains(selection.anchorNode))
    ) {
      state.pending.delete(id);
      state.busy = false;
      state.notice('无法选中消息输入框，原文未发送；请重试');
      return false;
    }
    return true;
  }
  state.pending.delete(id);
  const { record } = job;
  if (record?.refresh) {
    record.refresh.disabled = false;
    record.refresh.removeAttribute('aria-busy');
  }
  if (!result.error && result.text?.trim() && job.cacheKey)
    state.remember(job.cacheKey, result.text);
  state.dirty = true;
  state.scheduleScan?.();
  if (
    !state.config.incoming ||
    (job.chat && state.chatKey() !== job.chat) ||
    !job.input.isConnected ||
    (state.readIncoming || state.readText)(job.input).trim() !== job.text ||
    !record?.container.isConnected ||
    state.incoming.get(job.input) !== record
  ) {
    if (record?.status === 'pending') {
      record.status = 'idle';
      record.button.disabled = false;
      record.button.textContent = '点击翻译';
      // The bubble was re-rendered while waiting: a successful result is in
      // memo and restores on the next scan; a failure retries automatically.
      if (!job.manual && (record.autoRetries || 0) < 1) {
        record.autoRetries = (record.autoRetries || 0) + 1;
        record.autoAttempted = false;
        record.retryAt = Date.now() + 1500;
      }
    }
    return false;
  }
  if (result.error || !result.text?.trim()) {
    const showError = () => {
      record.button.disabled = false;
      record.button.textContent = '点击翻译';
      record.status = 'error';
      const detail = `${result.message || '翻译失败'}；可点击重试`;
      record.label.textContent = '翻译失败';
      record.label.title = detail;
      record.label.style.display = 'block';
      record.label.style.whiteSpace = 'nowrap';
      record.label.style.fontSize = '12px';
      record.label.style.overflow = 'hidden';
      record.label.style.textOverflow = 'ellipsis';
      record.button.title = detail;
      record.button.hidden = false;
      record.button.style.display = 'inline-flex';
      record.container.style.minWidth = '76px';
    };
    if (state.withScroll) state.withScroll(record.container, showError);
    else showError();
    if (!job.manual && (record.autoRetries || 0) < 1) {
      record.autoRetries = (record.autoRetries || 0) + 1;
      record.autoAttempted = false;
      record.retryAt = Date.now() + 4000;
    }
  } else if (state.restore) state.restore(record, result.text);
  else {
    record.status = 'done';
    if (state.renderTranslation) state.renderTranslation(record, result.text);
    else record.label.textContent = result.text.trimEnd();
    record.label.title = '';
    record.label.style.display = '';
    record.label.style.whiteSpace = 'pre-wrap';
    record.label.style.fontSize = '';
    record.label.style.overflow = '';
    record.label.style.textOverflow = '';
    record.button.title = '';
    record.container.style.borderTop = `1px dashed ${state.color || '#ffe45c'}`;
    record.button.disabled = false;
    record.button.textContent = '点击翻译';
    record.button.hidden = true;
    record.button.style.display = 'none';
    record.container.style.minWidth = 'calc(1em + 34px)';
  }
  return false;
}

// Read structural metadata only: never copy text, URLs, filenames, contact IDs
// or credentials into the diagnostic report.
/* eslint-disable unicorn/consistent-function-scoping -- This function is serialized into the guest and must not capture module helpers. */
export function translationSurfaceDiagnostics() {
  const state = (window as any).__zlTranslation;
  const layout = (window as any).__zlChatListLayout;
  const describe = (node: Element) => ({
    tag: node.tagName,
    role: node.getAttribute('role'),
    attributes: node
      .getAttributeNames()
      .filter(name => name.startsWith('data-')),
    classes: [...node.classList],
  });
  const bounds = (node?: Element) => {
    if (!node) return null;
    const r = node.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  const visible = (node: Element) =>
    node.getClientRects().length > 0 &&
    getComputedStyle(node).visibility !== 'hidden' &&
    !node.closest('[aria-hidden="true"]');
  const editors = [
    ...document.querySelectorAll<HTMLElement>('[contenteditable]'),
  ]
    .filter(node => node.isContentEditable && visible(node))
    .slice(0, 12)
    .map(node => {
      const ancestors: (ReturnType<typeof describe> & {
        bounds: ReturnType<typeof bounds>;
      })[] = [];
      for (
        let parent: Element | null = node, depth = 0;
        parent && depth < 18;
        parent = parent.parentElement, depth += 1
      )
        ancestors.push({ ...describe(parent), bounds: bounds(parent) });
      return {
        ...describe(node),
        editable: node.getAttribute('contenteditable'),
        focused: node === document.activeElement,
        ancestors,
      };
    });
  const controls = [
    ...document.querySelectorAll<HTMLElement>(
      'button,[role="button"],[type="submit"]',
    ),
  ]
    .filter(node => visible(node))
    // Popups precede the chat in WhatsApp's DOM. Taking the last controls
    // alone drops the save/send button when a long conversation is open.
    .sort((a, b) => {
      const popup = (node: HTMLElement) =>
        Boolean(
          node.closest(
            '[role="dialog"], [data-testid="edit-message-modal"], [data-testid="media-editor"], [data-testid="confirm-popup"], [data-testid="drawer-middle"]',
          ),
        );
      return Number(popup(b)) - Number(popup(a));
    })
    .slice(0, 60)
    .map(node => ({
      ...describe(node),
      bounds: bounds(node),
      icons: [...node.querySelectorAll<HTMLElement>('[data-icon]')].map(
        icon => icon.dataset.icon,
      ),
      iconTestIds: [...node.querySelectorAll<HTMLElement>('[data-testid]')].map(
        icon => icon.dataset.testid,
      ),
      testId: node.dataset.testid,
      sendLabel:
        /^(?:send(?: \d+ selected)?|send message|发送|发送消息|enviar|enviar mensagem)$/i.test(
          node.getAttribute('aria-label') || '',
        ),
      saveLabel:
        /^(?:send edited message|save|save changes|confirm|保存|确认|保存修改|salvar|guardar)$/i.test(
          node.getAttribute('aria-label') || '',
        ),
    }));
  const pane = layout?.pane as HTMLElement | undefined;
  const height = pane?.getBoundingClientRect().height || window.innerHeight;
  // Native drawer layers can be siblings of the resized pane, so include
  // them explicitly rather than inspecting only descendants of the pane.
  const structural = [
    ...document.querySelectorAll<HTMLElement>('[data-testid="drawer-middle"]'),
    ...(pane
      ? [pane, ...pane.querySelectorAll<HTMLElement>('div,section,main')]
      : []),
  ];
  const seams = structural
    .filter(node => node.getBoundingClientRect().height >= height * 0.7)
    .slice(0, 40)
    .map(node => {
      const style = getComputedStyle(node);
      const paint = (css: CSSStyleDeclaration) => ({
        borderLeft: [css.borderLeftWidth, css.borderLeftColor],
        borderRight: [css.borderRightWidth, css.borderRightColor],
        boxShadow: css.boxShadow,
        outline: [css.outlineWidth, css.outlineStyle, css.outlineColor],
        background: css.backgroundColor,
        hasBackgroundImage: css.backgroundImage !== 'none',
        width: css.width,
        height: css.height,
        left: css.left,
        right: css.right,
      });
      return {
        ...describe(node),
        bounds: bounds(node),
        paint: paint(style),
        before: paint(getComputedStyle(node, '::before')),
        after: paint(getComputedStyle(node, '::after')),
      };
    });
  return {
    format: 1,
    injectedRevision: state?.revision ?? null,
    outgoing: state?.config?.outgoing ?? null,
    blockChinese: state?.config?.blockChinese === true,
    incoming: state?.config?.incoming ?? null,
    source: state?.config?.source ?? null,
    target: state?.config?.sendTarget ?? null,
    composer: state?.inspectComposer?.() ?? null,
    adapterReady: Boolean(state?.ready),
    audioUpload: {
      revision: (window as any).__zlAudioUpload?.revision ?? null,
      last: (window as any).__zlAudioUpload?.last ?? null,
    },
    reactionLookup: (window as any).__zlReactionLookup
      ? {
          revision: (window as any).__zlReactionLookup.revision,
          phase: (window as any).__zlReactionLookup.phase,
          indexAvailable: (window as any).__zlReactionLookup.indexAvailable,
          indexScanned: (window as any).__zlReactionLookup.indexScanned,
          historyScanned: (window as any).__zlReactionLookup.historyScanned,
          historyLimited: (window as any).__zlReactionLookup.historyLimited,
        }
      : null,
    bulkReply: (window as any).__zlBulkReply
      ? {
          revision: (window as any).__zlBulkReply.revision,
          phase: (window as any).__zlBulkReply.phase,
          historyScanned: (window as any).__zlBulkReply.historyScanned,
          indexScanned: (window as any).__zlBulkReply.indexScanned,
          indexAvailable: (window as any).__zlBulkReply.indexAvailable,
          historyLimited: (window as any).__zlBulkReply.historyLimited,
        }
      : null,
    bulkVoice: (window as any).__zlBulkVoice
      ? {
          phase: (window as any).__zlBulkVoice.phase,
          channels: (window as any).__zlBulkVoice.channels,
          waveformSamples: (window as any).__zlBulkVoice.waveformSamples,
          messageType: (window as any).__zlBulkVoice.messageType,
          storedWaveformSamples: (window as any).__zlBulkVoice
            .storedWaveformSamples,
          storedWaveformMatches: (window as any).__zlBulkVoice
            .storedWaveformMatches,
        }
      : null,
    downloads: {
      bridge: typeof (window as any).ferdium?.downloadMedia === 'function',
      savePickerType: typeof (window as any).showSaveFilePicker,
      savePickerPresent: 'showSaveFilePicker' in window,
    },
    voice: {
      revision: (window as any).__zlVoiceMessages?.revision ?? null,
      ready: Boolean((window as any).__zlVoiceMessages?.ready),
      unavailable: (window as any).__zlVoiceMessages?.unavailable ?? null,
      last: (window as any).__zlVoiceMessages?.last
        ? {
            stage: (window as any).__zlVoiceMessages.last.stage,
            sourceType: (window as any).__zlVoiceMessages.last.sourceType,
            preparedType: (window as any).__zlVoiceMessages.last.preparedType,
            finalType: (window as any).__zlVoiceMessages.last.finalType,
            waveformSamples: (window as any).__zlVoiceMessages.last
              .waveformSamples,
            duration: (window as any).__zlVoiceMessages.last.duration,
            failed: Boolean((window as any).__zlVoiceMessages.last.error),
          }
        : null,
    },
    listenerCount: state?.listeners?.length ?? null,
    editorCount: editors.length,
    editors,
    controls,
    layout: {
      revision: layout?.revision ?? null,
      column: bounds(layout?.column),
      pane: bounds(pane),
      seams,
    },
  };
}

/* eslint-enable unicorn/consistent-function-scoping */

export function translationDiagnostics() {
  const state = (window as any).__zlTranslation;
  const selectors = [
    '#main',
    '#main [data-pre-plain-text]',
    '#main .selectable-text',
    '#main [data-id]',
    '#main [role="row"]',
    '#main .message-in',
    '#main .message-out',
    '[data-testid="conversation-panel-messages"]',
    '[data-zl-translate]',
    '[data-zl-translation-text]',
  ];
  return {
    version: 9,
    audioUpload: {
      revision: (window as any).__zlAudioUpload?.revision ?? null,
      last: (window as any).__zlAudioUpload?.last ?? null,
    },
    reactionLookup: (window as any).__zlReactionLookup
      ? {
          revision: (window as any).__zlReactionLookup.revision,
          phase: (window as any).__zlReactionLookup.phase,
          indexAvailable: (window as any).__zlReactionLookup.indexAvailable,
          indexScanned: (window as any).__zlReactionLookup.indexScanned,
          historyScanned: (window as any).__zlReactionLookup.historyScanned,
          historyLimited: (window as any).__zlReactionLookup.historyLimited,
        }
      : null,
    bulkReply: (window as any).__zlBulkReply
      ? {
          revision: (window as any).__zlBulkReply.revision,
          phase: (window as any).__zlBulkReply.phase,
          historyScanned: (window as any).__zlBulkReply.historyScanned,
          indexScanned: (window as any).__zlBulkReply.indexScanned,
          indexAvailable: (window as any).__zlBulkReply.indexAvailable,
          historyLimited: (window as any).__zlBulkReply.historyLimited,
        }
      : null,
    bulkVoice: (window as any).__zlBulkVoice
      ? {
          phase: (window as any).__zlBulkVoice.phase,
          channels: (window as any).__zlBulkVoice.channels,
          waveformSamples: (window as any).__zlBulkVoice.waveformSamples,
          messageType: (window as any).__zlBulkVoice.messageType,
          storedWaveformSamples: (window as any).__zlBulkVoice
            .storedWaveformSamples,
          storedWaveformMatches: (window as any).__zlBulkVoice
            .storedWaveformMatches,
        }
      : null,
    downloads: {
      bridge: typeof (window as any).ferdium?.downloadMedia === 'function',
      savePickerType: typeof (window as any).showSaveFilePicker,
      savePickerPresent: 'showSaveFilePicker' in window,
    },
    voice: {
      revision: (window as any).__zlVoiceMessages?.revision ?? null,
      ready: Boolean((window as any).__zlVoiceMessages?.ready),
      unavailable: (window as any).__zlVoiceMessages?.unavailable ?? null,
      last: (window as any).__zlVoiceMessages?.last
        ? {
            stage: (window as any).__zlVoiceMessages.last.stage,
            sourceType: (window as any).__zlVoiceMessages.last.sourceType,
            preparedType: (window as any).__zlVoiceMessages.last.preparedType,
            finalType: (window as any).__zlVoiceMessages.last.finalType,
            waveformSamples: (window as any).__zlVoiceMessages.last
              .waveformSamples,
            duration: (window as any).__zlVoiceMessages.last.duration,
            failed: Boolean((window as any).__zlVoiceMessages.last.error),
          }
        : null,
    },
    cachedEntries: state?.memo?.size ?? 0,
    deferredPreview: Boolean(
      state?.config?.preview &&
        state?.previewBlockedChat === state?.chatKey?.(),
    ),
    visibleOnly: true,
    whatsapp: globalThis.location.hostname === 'web.whatsapp.com',
    enabled: Boolean(state?.config?.incoming),
    preview: Boolean(state?.config?.preview),
    structure: [
      ...document.querySelectorAll(
        '#main [dir="auto"], #main [data-pre-plain-text]',
      ),
    ]
      .slice(0, 12)
      .map(node => {
        const path: {
          tag: string;
          role: string | null;
          attributes: string[];
          classes: string[];
        }[] = [];
        let current: Element | null = node;
        for (let depth = 0; current && depth < 4; depth += 1) {
          path.push({
            tag: current.tagName,
            role: current.getAttribute('role'),
            attributes: current
              .getAttributeNames()
              .filter(name => name.startsWith('data-')),
            classes: [...current.classList],
          });
          current = current.parentElement;
        }
        return path;
      }),
    pending: state?.pending?.size || 0,
    counts: Object.fromEntries(
      selectors.map(selector => [
        selector,
        document.querySelectorAll(selector).length,
      ]),
    ),
    translated: [
      ...document.querySelectorAll('[data-zl-translation-text]'),
    ].filter(
      n =>
        n.textContent?.trim() &&
        n.parentElement?.querySelector<HTMLButtonElement>('[data-zl-translate]')
          ?.hidden,
    ).length,
  };
}

export function listRecipients(
  writableGroupsOnly = false,
): Omit<Recipient, 'accountId'>[] {
  if (globalThis.location.hostname !== 'web.whatsapp.com')
    throw new Error('当前会话不是 WhatsApp');
  const page = window as any;
  const collection = page.require?.('WAWebCollections')?.Chat;
  const chats = collection?.getModelsArray?.() ?? collection?.models;
  if (!Array.isArray(chats))
    throw new Error('聊天列表尚未就绪，或 WhatsApp 网页接口已变化');
  // eslint-disable-next-line unicorn/consistent-function-scoping -- Serialized into the isolated account page with this adapter.
  const idOf = (value: any): string => {
    const id =
      typeof value === 'string'
        ? value
        : value?._serialized || value?.toString?.();
    return typeof id === 'string' && id !== '[object Object]'
      ? id.replace(/:\d+@/, '@')
      : '';
  };
  // Read only this page's native participant collection. Do not initialize
  // an SDK, fetch other accounts or share administrator state between pages.
  const canSpeak = (chat: any): boolean => {
    const metadata = chat.groupMetadata;
    const participants = metadata?.participants;
    try {
      if (participants?.iAmMember?.() === false) return false;
    } catch {
      // An unavailable membership accessor does not imply administrator access.
    }
    if (metadata?.announce === false) return true;
    for (const method of ['iAmAdmin', 'iAmSuperAdmin']) {
      try {
        if (participants?.[method]?.() === true) return true;
      } catch {
        // Fall back to the current user's own participant, never other admins.
      }
    }
    // Newer native collections can expose rows before their admin accessors.
    // Match both phone and LID identities, including device-qualified WIDs.
    const ownIds = new Set<string>();
    let prefs: any;
    try {
      prefs = page.require?.('WAWebUserPrefsMeUser');
    } catch {
      /* Optional native export. */
    }
    for (const read of [
      () => prefs?.getMaybeMePnUser?.(),
      () => prefs?.getMaybeMeLidUser?.(),
    ]) {
      try {
        const id = idOf(read());
        if (id) ownIds.add(id);
      } catch {
        /* Identity not ready. */
      }
    }
    try {
      const rows =
        participants?.getModelsArray?.() ??
        participants?.models ??
        (Array.isArray(participants) ? participants : []);
      return (
        Array.isArray(rows) &&
        rows.some(
          participant =>
            ownIds.has(idOf(participant?.id)) &&
            (participant.isAdmin === true || participant.isSuperAdmin === true),
        )
      );
    } catch {
      // Incomplete group metadata must not prevent other writable groups
      // from being listed, or silently grant an unknown account permission.
      return false;
    }
  };
  return chats
    .filter(
      c =>
        c.id &&
        !c.isReadOnly &&
        !c.isPSA &&
        (!writableGroupsOnly || c.id.server !== 'g.us' || canSpeak(c)) &&
        ['g.us', 'c.us', 'lid'].includes(c.id.server),
    )
    .map(c => ({
      id: c.id._serialized,
      name: String(
        c.formattedTitle || c.name || c.contact?.pushname || c.id.user,
      ),
      group: c.id.server === 'g.us',
      archived: Boolean(c.archive),
      contact: Boolean(c.contact?.isMyContact),
    }));
}

export async function sendTextToChat(
  chatId: string,
  text: string,
): Promise<BulkSendOutcome> {
  if (globalThis.location.hostname !== 'web.whatsapp.com')
    throw new Error('当前会话不是 WhatsApp');
  if (!text.trim() || text.length > 12_000)
    throw new Error('请输入 1–12000 字符的文字内容');
  const page = window as any;
  if (
    page.__zlTranslation?.config?.blockChinese &&
    /\p{Script=Han}/u.test(text)
  )
    throw new Error('禁止发送中文');
  const req = (name: string) => page.require(name);
  const chat = req('WAWebCollections').Chat.get(chatId);
  if (
    !chat ||
    !['g.us', 'c.us', 'lid'].includes(chat.id.server) ||
    chat.isReadOnly
  )
    throw new Error('所选聊天不可用或没有发送权限');
  let socketState = page.__zlWaNativeConnection?.read()?.socket;
  if (!socketState) {
    try {
      socketState = req('WAWebBackendEventBus')?.BackendEventBus?.socketState;
    } catch {
      /* Optional compatibility probes and notifications stay best-effort. */
    }
  }
  if (!socketState) socketState = req('WAWebSocketModel').Socket.state;
  if (
    socketState !== 'CONNECTED' ||
    (await page.__zlWaNativeConnection?.ready?.()) === false
  )
    throw new Error('账号未连接');
  const prefs = req('WAWebUserPrefsMeUser');
  const lidMode =
    chat.id.server === 'lid' ||
    (chat.id.server === 'g.us' && chat.groupMetadata?.isLidAddressingMode);
  const me = lidMode ? prefs.getMaybeMeLidUser() : prefs.getMaybeMePnUser();
  const MsgKey = req('WAWebMsgKey');
  const id = new MsgKey({
    from: me,
    to: chat.id,
    id: await MsgKey.newId(),
    participant:
      chat.id.server === 'g.us'
        ? req('WAWebWidFactory').asUserWidOrThrow(me)
        : undefined,
    selfDir: 'out',
  });
  const message = {
    ...req('WAWebGetEphemeralFieldsMsgActionsUtils').getEphemeralFields(chat),
    id,
    ack: 0,
    body: text,
    from: me,
    to: chat.id,
    local: true,
    self: 'out',
    t: Math.floor(Date.now() / 1000),
    isNewMsg: true,
    type: 'chat',
  };
  const [created, sent] = req('WAWebSendMsgChatAction').addAndSendMsgToChat(
    chat,
    message,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    Promise.allSettled([created, sent]),
    new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), 30_000);
    }),
  ]);
  clearTimeout(timer);
  const outcome: any =
    settled?.[1].status === 'fulfilled' ? settled[1].value : undefined;
  const model: any =
    settled?.[0].status === 'fulfilled' ? settled[0].value : undefined;
  // eslint-disable-next-line unicorn/consistent-function-scoping -- This guest function is serialized without host closures.
  const serializeKey = (key: any): string => {
    if (typeof key === 'string') return key;
    if (typeof key?._serialized === 'string' && key._serialized)
      return key._serialized;
    const value = key?.toString?.();
    return typeof value === 'string' && value !== '[object Object]'
      ? value
      : '';
  };
  const messageId =
    serializeKey(id) || serializeKey(model?.id) || serializeKey(outcome?.id);
  let ack = model?.ack ?? message.ack;
  try {
    ack = req('WAWebCollections').Msg?.get(messageId)?.ack ?? ack;
  } catch {
    /* Receipt lookup is optional. */
  }
  const confirmed =
    ack >= 1 ||
    ['OK', 'success'].includes(outcome) ||
    ['OK', 'success'].includes(outcome?.messageSendResult) ||
    ['OK', 'success'].includes(outcome?.sendMsgResult?.messageSendResult);
  return {
    messageId,
    confirmed: confirmed && Boolean(messageId),
    ...(settled === null ? { timedOut: true } : {}),
    ...(confirmed && messageId
      ? {}
      : {
          error: messageId
            ? '发送结果待确认，请核对发送结果；请勿直接重发'
            : '消息已提交但未取得消息编号，请核对发送结果；请勿直接重发',
        }),
  };
}
