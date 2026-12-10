/* eslint-disable no-console, no-await-in-loop -- Native packaged-app smoke test on a disposable macOS runner. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyGroupPresets } from './verify-group-presets-native-test31.mjs';
import { verifyPackagedTools } from '../scripts/verify-packaged-tools.mjs';

import verifyMessageTranslation from '../scripts/verify-message-translation-native.cjs';
import verifyTranslationCache from '../scripts/verify-translation-cache-native.cjs';
import verifyMessageMenuTranslation from '../scripts/verify-message-menu-translation-native.cjs';
import verifyReactionVideo from '../scripts/verify-reaction-video-native.cjs';

const expectedVersion = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;
const [executable, arch, output] = process.argv.slice(2);
assert.equal(process.platform, 'darwin');
assert(['arm64', 'x64'].includes(arch));
const port = 9333;
const child = spawn(executable, [`--remote-debugging-port=${port}`], {
  detached: true,
  env: {
    ...process.env,
    ZL_WA_APPDATA_DIR: mkdtempSync(join(tmpdir(), 'zl-macos-smoke-')),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
const appendLog = chunk => {
  logs = (logs + chunk.toString()).slice(-16_000);
};
for (const stream of [child.stdout, child.stderr]) stream.on('data', appendLog);
let socket;
try {
  const until = Date.now() + 90_000;
  let page;
  while (Date.now() < until && child.exitCode === null) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const pages = await response.json();
      page = pages.find(
        item =>
          item.type === 'page' &&
          item.url.startsWith('file://') &&
          item.url.includes('app.asar/index.html'),
      );
      if (page) break;
    } catch {
      /* App/debugger is still starting. */
    }
    await new Promise(resolve => {
      setTimeout(resolve, 300);
    });
  }
  assert(page, `Packaged app did not create its window. ${logs}`);
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, 'open', { signal: AbortSignal.timeout(10_000) });
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const waiter = pending.get(message.id);
    if (waiter) {
      pending.delete(message.id);
      waiter(message);
    }
  });
  const evaluate = async expression => {
    sequence += 1;
    const id = sequence;
    const reply = new Promise(resolve => {
      pending.set(id, resolve);
    });
    socket.send(
      JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: true },
      }),
    );
    let timer;
    try {
      const message = await Promise.race([
        reply,
        new Promise((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('Renderer evaluation timed out')),
            10_000,
          );
        }),
      ]);
      assert(
        !message.error && !message.result.exceptionDetails,
        JSON.stringify(message),
      );
      return message.result.result.value;
    } finally {
      clearTimeout(timer);
    }
  };
  let state;
  while (Date.now() < until) {
    state = await evaluate(
      `(()=>{const stores=window.ferdium?.stores;return {version:require('@electron/remote').app.getVersion(),arch:process.arch,platform:process.platform,localSessionReady:Boolean(stores?.user.localSessionReady),settingsLoaded:Boolean(stores?.settings.loaded),servicesLoaded:Boolean(stores?.services.allServicesRequest.wasExecuted),rootElements:document.querySelector('#root')?.childElementCount||0,errorFallback:Boolean(document.querySelector('[role="alert"] h1'))}})()`,
    );
    if (
      state.localSessionReady &&
      state.settingsLoaded &&
      state.servicesLoaded &&
      state.rootElements > 0
    )
      break;
    await new Promise(resolve => {
      setTimeout(resolve, 500);
    });
  }
  assert.equal(state.version, expectedVersion);
  assert.equal(state.arch, arch);
  assert.equal(state.platform, 'darwin');
  assert(
    state.localSessionReady &&
      state.settingsLoaded &&
      state.servicesLoaded &&
      state.rootElements > 0,
    `Packaged UI did not initialize: ${JSON.stringify(state)} ${logs}`,
  );
  assert.equal(state.errorFallback, false);
  const appPath = await evaluate(
    "require('@electron/remote').app.getAppPath()",
  );
  const normalMessages = await evaluate(
    `require('@electron/remote').require('node:vm').runInThisContext(${JSON.stringify(
      `(${verifyMessageTranslation.toString()})(${JSON.stringify(appPath)})`,
    )})`,
  );
  assert.deepEqual(normalMessages, {
    normalMessagesTranslated: 3,
    nonMessageCardsExcluded: 2,
  });
  const translationCache = await evaluate(
    `require('@electron/remote').require('node:vm').runInThisContext(${JSON.stringify(
      `(${verifyTranslationCache.toString()})(${JSON.stringify(appPath)})`,
    )})`,
  );
  assert.deepEqual(translationCache, {
    warmCacheBeforeHostPoll: true,
    buttonsBeforeHostPoll: true,
    coldCacheWithoutProvider: true,
    staleResultsRejected: true,
    manualRefreshPreserved: true,
    automaticCacheMissPreserved: true,
  });
  const messageMenuTranslation = await evaluate(
    `require('@electron/remote').require('node:vm').runInThisContext(${JSON.stringify(
      `(${verifyMessageMenuTranslation.toString()})(${JSON.stringify(appPath)},${JSON.stringify({ html: verifyMessageMenuTranslation.html, check: verifyMessageMenuTranslation.check.toString() })})`,
    )})`,
  );
  assert.deepEqual(messageMenuTranslation, {
    menuOptionsExcluded: true,
    nativeMenuAndPreviewUnchanged: true,
    existingContainerMoves: 0,
    nativeMenuMutations: 0,
    currentTranslationImmediate: true,
    captionReplacementPreserved: true,
    otherMessageTranslationImmediate: true,
    arrowAndRightClickWithoutDelay: true,
    portalTranslationImmediate: true,
    nativeActionsReceived: 9,
    hiddenMenuUntouched: true,
    disableReceptionPreserved: true,
    originalMessageUnchanged: true,
  });
  const videoClips = Object.fromEntries(
    ['reference', 'resized', 'different', 'mp4'].map(name => [
      name,
      readFileSync(
        new URL(
          `../test/fixtures/reaction-video-${name === 'mp4' ? 'reference.mp4' : `${name}.webm`}`,
          import.meta.url,
        ),
      ).toString('base64'),
    ]),
  );
  const reactionVideo = await evaluate(
    `require('@electron/remote').require('node:vm').runInThisContext(${JSON.stringify(
      `(${verifyReactionVideo.toString()})(${JSON.stringify(appPath)},${JSON.stringify(videoClips)})`,
    )})`,
  );
  assert.deepEqual(reactionVideo, {
    threeFrames: true,
    sameVideoMatched: true,
    resizedVideoMatched: true,
    mp4VideoMatched: true,
    sameCoverDifferentMiddleRejected: true,
    durationMismatchRejected: true,
    invalidVideoRejected: true,
    previewIsJpeg: true,
    noRealMessagesSent: true,
  });
  const groupPresets = await verifyGroupPresets(evaluate);
  const tools = await verifyPackagedTools(evaluate);
  writeFileSync(
    output,
    `${JSON.stringify({ nativePackagedStartup: true, commit: process.env.GITHUB_SHA, normalMessages, translationCache, messageMenuTranslation, reactionVideo, tools, groupPresets, ...state }, null, 2)}\n`,
  );
  console.log(JSON.stringify(state));
} finally {
  socket?.close();
  if (child.pid) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      /* Already exited. */
    }
    await Promise.race([
      once(child, 'exit'),
      new Promise(resolve => {
        setTimeout(resolve, 1000);
      }),
    ]);
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* Already exited. */
    }
  }
}
