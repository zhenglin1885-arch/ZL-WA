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
  const frame = () =>
    new Promise(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    });
  tick(config);
  document.querySelector('[data-zl-translate]').click();
  let [job] = tick(config);
  result(job.id, job.token, { text: '大家早上好', error: false });
  const container = document.querySelector('[data-zl-translation]');
  const initialTranslationRendered =
    container.querySelector('[data-zl-translation-text]').textContent ===
    '大家早上好';
  assert(initialTranslationRendered, 'Initial translation missing');
  document.querySelector('[data-zl-retranslate]').click();
  [job] = tick(config);
  // Reproduce semantic menu items nested in the same native message. This
  // used to change readIncoming and create translation controls in the menu.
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
        `<div role="menuitem"><span class="selectable-text">${
          text
        }</span></div>`,
    )
    .join('');
  bubble.querySelector('.copyable-text').append(menu);
  const menuBefore = menu.outerHTML;
  const read = window.__zlTranslation.readIncoming(bubble);
  assert(
    read === 'Bom dia, amigos',
    'Native menu options leaked into message text',
  );
  for (let i = 0; i < 8; i += 1) {
    window.__zlTranslation.dirty = true;
    tick(config);
  }
  assert(menu.outerHTML === menuBefore, 'Translation changed the native menu');
  assert(
    window.__zlTranslation.queue.length === 0,
    'Opening menu submitted translations',
  );
  result(job.id, job.token, { text: '更新的译文', error: false });
  assert(
    document.querySelector('[data-zl-translation-text]').textContent ===
      '大家早上好',
    'Async translation moved the bubble while native menu was open',
  );
  let nativeClicks = 0;
  const receiveNativeClick = () => {
    nativeClicks += 1;
  };
  for (const item of menu.querySelectorAll('[role="menuitem"]')) {
    item.addEventListener('click', receiveNativeClick);
    const down = new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    assert(item.dispatchEvent(down), 'Native menu pointerdown was intercepted');
    assert(
      item.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
      ),
      'Native menu click was intercepted',
    );
  }
  assert(
    nativeClicks === 9,
    'Native menu actions did not receive their clicks',
  );
  menu.remove();
  tick(config);
  assert(
    document.querySelector('[data-zl-translation-text]').textContent ===
      '更新的译文',
    'Deferred translation did not resume after closing menu',
  );
  assert(
    document.querySelectorAll('[data-zl-translation]').length === 1,
    'Duplicate translations after closing menu',
  );
  // Pause during the gap between the arrow event and React mounting its menu.
  document.querySelector('[data-zl-retranslate]').click();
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
    'Arrow input was cancelled',
  );
  result(job.id, job.token, { text: '延迟菜单测试', error: false });
  assert(
    document.querySelector('[data-zl-translation-text]').textContent ===
      '更新的译文',
    'Layout changed before lazy menu could mount',
  );
  await new Promise(resolve => {
    setTimeout(resolve, 450);
  });
  await frame();
  tick(config);
  assert(
    document.querySelector('[data-zl-translation-text]').textContent ===
      '延迟菜单测试',
    'Translation stayed paused after an unopened menu',
  );
  // A menu in a portal outside #main must also keep the current message stable.
  document.body.append(menu);
  document.querySelector('[data-zl-retranslate]').click();
  [job] = tick(config);
  result(job.id, job.token, { text: '不应显示的旧聊天译文', error: false });
  document.querySelector('header span').title = 'Chat B';
  source.textContent = 'Outro chat';
  await Promise.resolve();
  menu.remove();
  await frame();
  tick(config);
  assert(
    !document
      .querySelector('[data-zl-translation-text]')
      .textContent.includes('不应显示'),
    'Old chat deferred result leaked after switching chat',
  );
  // Hidden menus must remain untouched, without suspending normal translation.
  menu.hidden = true;
  bubble.append(menu);
  window.__zlTranslation.dirty = true;
  tick(config);
  assert(
    menu.outerHTML ===
      menuBefore.replace('<div role="menu">', '<div role="menu" hidden="">'),
    'Hidden native menu was decorated',
  );
  assert(
    document.querySelectorAll('[data-zl-translation]').length === 1,
    'Hidden menu acquired translation controls',
  );
  menu.hidden = false;
  tick({ ...config, incoming: false });
  assert(
    !document.querySelector('[data-zl-translation]'),
    'Turning off reception did not remove translations during a menu',
  );
  assert(source.textContent === 'Outro chat', 'Original message changed');
  return {
    menuOptionsExcluded: true,
    nativeMenuUnchanged: true,
    nativeActionsReceived: 9,
    asyncLayoutDeferred: true,
    translationResumed: true,
    lazyArrowPreserved: true,
    portalMenuCovered: true,
    staleChatDropped: true,
    hiddenMenuExcluded: true,
    disableReceptionPreserved: true,
    originalMessageUnchanged: true,
    initialTranslationRendered,
  };
}
module.exports = async function verifyMessageMenuTranslation(base) {
  const req = process
    .getBuiltinModule('module')
    .createRequire(process.execPath);
  const { BrowserWindow, session } = req('electron');
  const guest = req(`${base}/features/accountTools/guest.js`);
  const partition = `zl-menu-translation-${Date.now()}`;
  const isolated = session.fromPartition(partition);
  await isolated.protocol.handle(
    'https',
    () => new Response(html, { headers: { 'Content-Type': 'text/html' } }),
  );
  const win = new BrowserWindow({
    show: false,
    webPreferences: { partition, backgroundThrottling: false },
  });
  try {
    await win.loadURL('https://web.whatsapp.com/');
    return await win.webContents.executeJavaScript(
      `window.menuTestTick=${guest.translationTick.toString()};window.menuTestResult=${guest.translationResult.toString()};(${check.toString()})()`,
    );
  } finally {
    win.destroy();
    await isolated.protocol.unhandle('https');
  }
};
module.exports.html = html;
module.exports.check = check;
