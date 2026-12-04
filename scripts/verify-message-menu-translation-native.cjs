/* eslint-disable unicorn/consistent-function-scoping -- Guest assertions are serialized without their outer module scope. */
const html = `<!doctype html><meta charset="utf-8"><style>body{font:16px sans-serif}.message-out{padding:10px;width:460px} [role="menu"]{background:#222;color:white;padding:8px} [role="menuitem"]{padding:6px}</style><div id="main"><header><span title="Chat A">Chat A</span></header><div class="message-out" data-id="true_100@c.us_m"><div class="copyable-text" data-pre-plain-text="message"><span class="selectable-text">Bom dia, amigos</span></div><button id="arrow"><span data-icon="down-context">⌄</span></button></div></div>`;
async function check() {
  const assert = (ok, message) => {
    if (!ok) throw new Error(message);
  };
  const tick = window.menuTestTick;
  const result = window.menuTestResult;
  const config = {
    incoming: true,
    outgoing: false,
    preview: false,
    receiveEngine: 'Google',
    receiveSource: 'pt',
    receiveTarget: 'zh-CN',
  };
  const bubble = document.querySelector('.message-out');
  const source = document.querySelector('.selectable-text');
  const mount = bubble.querySelector('.copyable-text');
  const frame = () =>
    new Promise(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    });
  tick(config);
  document.querySelector('[data-zl-translate]').click();
  let [job] = tick(config);
  result(job.id, job.token, { text: '大家早上好', error: false });
  const container = bubble.querySelector('[data-zl-translation]');
  assert(
    container.querySelector('[data-zl-translation-text]').textContent ===
      '大家早上好',
    'Initial translation missing',
  );
  container.querySelector('[data-zl-retranslate]').click();
  [job] = tick(config);
  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  menu.innerHTML = [
    'Message info',
    'Reply',
    'Copy',
    'React',
    'Download',
    'Forward',
    'Pin',
    'Star',
    'Delete',
  ]
    .map(
      text =>
        `<div role="menuitem"><span class="selectable-text">${text}</span></div>`,
    )
    .join('');
  // Native menu previews can also clone our translation attributes. Those
  // clones are WhatsApp-owned DOM and must never be treated as our controller.
  menu.append(container.cloneNode(true));
  mount.append(menu);
  const menuBefore = menu.outerHTML;
  const mutations = [];
  const observer = new MutationObserver(changes => {
    mutations.push(...changes);
  });
  observer.observe(mount, { childList: true });
  const menuChanges = [];
  const menuObserver = new MutationObserver(changes => {
    menuChanges.push(...changes);
  });
  menuObserver.observe(menu, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  for (let i = 0; i < 8; i += 1) {
    window.__zlTranslation.dirty = true;
    tick(config);
  }
  await frame();
  assert(
    window.__zlTranslation.readIncoming(bubble) === 'Bom dia, amigos',
    'Menu options leaked into message text',
  );
  assert(
    menu.outerHTML === menuBefore,
    'Translation changed the native menu or its cloned preview',
  );
  assert(
    mutations.length === 0,
    'An unchanged translation was detached/reappended while menu opened',
  );
  assert(menuChanges.length === 0, 'Translation mutated native menu DOM');
  assert(
    window.__zlTranslation.queue.length === 0,
    'Menu options started provider work',
  );
  result(job.id, job.token, {
    text: '菜单打开时立即显示的新译文',
    error: false,
  });
  assert(
    container.querySelector('[data-zl-translation-text]').textContent ===
      '菜单打开时立即显示的新译文',
    'Translation waited for menu close',
  );
  assert(
    menu.isConnected && menu.outerHTML === menuBefore,
    'Receiving translation changed the native menu',
  );
  // A second message must also be discovered and translated while the first
  // message's menu is open. No global scanning or rendering pause is allowed.
  const other = document.createElement('div');
  other.className = 'message-in';
  other.dataset.id = 'false_100@c.us_other';
  other.innerHTML =
    '<div class="copyable-text"><span class="selectable-text">Outra mensagem</span></div>';
  document.querySelector('#main').append(other);
  window.__zlTranslation.dirty = true;
  tick(config);
  assert(
    other.querySelector('[data-zl-translate]'),
    'Menu prevented scanning other messages',
  );
  other.querySelector('[data-zl-translate]').click();
  [job] = tick(config);
  result(job.id, job.token, { text: '其他消息也立即显示', error: false });
  assert(
    other.querySelector('[data-zl-translation-text]').textContent ===
      '其他消息也立即显示',
    'Menu delayed another message translation',
  );
  let nativeClicks = 0;
  const receiveNativeClick = () => {
    nativeClicks += 1;
  };
  for (const item of menu.querySelectorAll('[role="menuitem"]')) {
    item.addEventListener('click', receiveNativeClick);
    assert(
      item.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
        }),
      ),
      'Native pointerdown intercepted',
    );
    assert(
      item.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
      ),
      'Native click intercepted',
    );
  }
  assert(nativeClicks === 9, 'Native menu actions did not receive clicks');
  // Opening arrow and right-click events must not impose a timer or pause.
  container.querySelector('[data-zl-retranslate]').click();
  [job] = tick(config);
  const arrow = document.querySelector('[data-icon="down-context"]');
  assert(
    arrow.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
      }),
    ),
    'Arrow input cancelled',
  );
  assert(
    bubble.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
      }),
    ),
    'Right click cancelled',
  );
  result(job.id, job.token, { text: '点击箭头也不延迟译文', error: false });
  assert(
    container.querySelector('[data-zl-translation-text]').textContent ===
      '点击箭头也不延迟译文',
    'Arrow or right click delayed rendering',
  );
  await frame();
  assert(
    mutations.length === 0,
    'Translation updates moved the existing container',
  );
  assert(
    menuChanges.length === 0,
    'Translation updates changed the native menu',
  );
  observer.disconnect();
  menuObserver.disconnect();
  // A portal outside the conversation gets the same immediate behavior.
  document.body.append(menu);
  container.querySelector('[data-zl-retranslate]').click();
  [job] = tick(config);
  result(job.id, job.token, { text: '外部菜单也不延迟译文', error: false });
  assert(
    container.querySelector('[data-zl-translation-text]').textContent ===
      '外部菜单也不延迟译文',
    'Portal menu delayed translation',
  );
  menu.hidden = true;
  window.__zlTranslation.dirty = true;
  tick(config);
  assert(
    menu.outerHTML ===
      menuBefore.replace('<div role="menu">', '<div role="menu" hidden="">'),
    'Hidden native menu modified',
  );
  menu.hidden = false;
  tick({ ...config, incoming: false });
  assert(
    window.__zlTranslation.translationNodes(document, '[data-zl-translation]')
      .length === 0,
    'Disabling incoming did not remove own translations',
  );
  assert(
    menu.outerHTML === menuBefore,
    'Disabling incoming modified native preview',
  );
  assert(source.textContent === 'Bom dia, amigos', 'Original message changed');
  // Rebuilt captions still need a genuine reattachment, while retaining the
  // existing translated text and controller rather than requesting it again.
  tick(config);
  const retained = bubble.querySelector('[data-zl-translation]');
  const retainedText = retained.querySelector(
    '[data-zl-translation-text]',
  ).textContent;
  const replacement = document.createElement('div');
  replacement.className = 'copyable-text';
  replacement.innerHTML =
    '<img alt="media"><span class="selectable-text">Bom dia, amigos</span>';
  mount.replaceWith(replacement);
  window.__zlTranslation.dirty = true;
  tick(config);
  assert(
    replacement.querySelector('[data-zl-translation]') === retained,
    'Rebuilt caption lost its controller',
  );
  assert(
    retained.querySelector('[data-zl-translation-text]').textContent ===
      retainedText,
    'Rebuilt caption lost its translation',
  );
  assert(
    menu.outerHTML === menuBefore,
    'Caption rebuilding modified the native menu',
  );

  return {
    menuOptionsExcluded: true,
    nativeMenuAndPreviewUnchanged: true,
    existingContainerMoves: mutations.length,
    nativeMenuMutations: menuChanges.length,
    currentTranslationImmediate: true,
    captionReplacementPreserved: true,
    otherMessageTranslationImmediate: true,
    arrowAndRightClickWithoutDelay: true,
    portalTranslationImmediate: true,
    nativeActionsReceived: 9,
    hiddenMenuUntouched: true,
    disableReceptionPreserved: true,
    originalMessageUnchanged: true,
  };
}
module.exports = async function verifyMessageMenuTranslation(
  base,
  fixture = { html, check: check.toString() },
) {
  const req = process
    .getBuiltinModule('module')
    .createRequire(process.execPath);
  const { BrowserWindow, session } = req('electron');
  const guest = req(`${base}/features/accountTools/guest.js`);
  const partition = `zl-menu-translation-${Date.now()}`;
  const isolated = session.fromPartition(partition);
  await isolated.protocol.handle(
    'https',
    () =>
      new Response(fixture.html, { headers: { 'Content-Type': 'text/html' } }),
  );
  const win = new BrowserWindow({
    show: false,
    webPreferences: { partition, backgroundThrottling: false },
  });
  try {
    await win.loadURL('https://web.whatsapp.com/');
    return await win.webContents.executeJavaScript(
      `window.menuTestTick=${guest.translationTick.toString()};window.menuTestResult=${guest.translationResult.toString()};(${fixture.check})()`,
    );
  } finally {
    win.destroy();
    await isolated.protocol.unhandle('https');
  }
};
module.exports.html = html;
module.exports.check = check;
