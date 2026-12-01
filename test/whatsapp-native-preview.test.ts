import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

const prepareLibrary = require('../build-helpers/prepare-whatsapp-library.cjs');

const original = readFileSync(
  join(__dirname, '../node_modules/@wppconnect/wa-js/dist/wppconnect-wa.js'),
  'utf8',
);

// Run the actual SDK preview module, including its onFullReady registration.
// Only the native provider and blocked external service are fixtures.
function previews(source: string, nativeError?: Error) {
  const begin =
    source.indexOf('__webpack_modules__=') + '__webpack_modules__='.length;
  const end = source.indexOf(';const __webpack_module_cache__');
  const executorErrors: unknown[] = [];
  // Observe the upstream async-executor rejection without leaking an unhandled
  // rejection into Jest. Deliberately keep its outer Promise pending as shipped.
  class ObservedPromise extends Promise<unknown> {
    constructor(executor: any) {
      super((resolve, reject) => {
        const task = executor(resolve, reject);
        if (task?.catch)
          task.catch((error: unknown) => executorErrors.push(error));
      });
    }
  }
  const modules = runInNewContext(`(${source.slice(begin, end)})`, {
    Promise: ObservedPromise,
  });
  const entry: any = Object.values(modules).find((f: any) =>
    f.toString().includes('t.prepareLinkPreview='),
  );
  if (!entry) throw new Error('SDK preview module missing');
  const ready: (() => void)[] = [];
  const data = { data: { title: 'Native group invitation' } };
  const nativePreview = jest.fn<Promise<typeof data>, [unknown]>(async () => {
    if (nativeError) throw nativeError;
    return data;
  });
  const native = {
    genMinimalLinkPreview: nativePreview,
    getABPropConfigValue: jest.fn(() => 11),
    findFirstWebLink: jest.fn((value: string) => value),
    fetchLinkPreview: jest.fn((value: unknown) =>
      native.genMinimalLinkPreview(value),
    ),
  };
  const remote = {
    fetchRemoteLinkPreviewData: jest.fn<Promise<never>, [unknown]>(async () => {
      throw new Error('Synthetic CSP block');
    }),
    generateThumbnailLinkPreviewData: jest.fn(),
  };
  const wrapping = jest.fn((fn: any, wrapper: any) => {
    const key = Object.keys(native).find(name => (native as any)[name] === fn);
    if (!key) throw new Error('Unknown preview hook');
    (native as any)[key] = (...args: any[]) => wrapper(fn, ...args);
  });
  const deps: Record<number, any> = {
    7222: { onFullReady: (callback: () => void) => ready.push(callback) },
    73_113: remote,
    54_993: { wrapModuleFunction: wrapping },
    52_757: native,
  };
  const api: any = {};
  entry({}, api, (id: number) => deps[id] || {});
  ready.forEach(callback => callback());
  return { api, native, nativePreview, remote, wrapping, data, executorErrors };
}

it('reproduces the shipped global preview hook requesting an undefined URL for native draft arguments', async () => {
  const env = previews(original);
  const nativeArguments = { link: 'https://chat.whatsapp.com/fixture' };
  await env.native.genMinimalLinkPreview(nativeArguments);
  expect(env.remote.fetchRemoteLinkPreviewData).toHaveBeenCalledWith(undefined);
  expect(env.nativePreview).toHaveBeenCalledWith(nativeArguments);
  expect(env.native.getABPropConfigValue()).toBe(11);
});

it('reproduces the stuck outer Promise if the native fallback also rejects', async () => {
  const failure = new Error('Synthetic native draft failure');
  const env = previews(original, failure);
  let settled = false;
  env.native
    .genMinimalLinkPreview({ link: 'https://chat.whatsapp.com/fixture' })
    .then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
  for (let i = 0; i < 10; i += 1) {
    // eslint-disable-next-line no-await-in-loop -- Drain successive fallback and executor microtasks without timers.
    await Promise.resolve();
  }
  expect(env.nativePreview).toHaveBeenCalledTimes(1);
  expect(env.executorErrors).toEqual([failure]);
  expect(settled).toBe(false);
});

it.each([
  'https://chat.whatsapp.com/fixture',
  { url: 'https://example.test/' },
  { link: 'https://chat.whatsapp.com/fixture' },
  undefined,
])(
  'preserves native preview arguments and results without external requests: %p',
  async input => {
    const env = previews(prepareLibrary(original));
    expect(env.native.genMinimalLinkPreview).toBe(env.nativePreview);
    await expect(env.native.genMinimalLinkPreview(input)).resolves.toBe(
      env.data,
    );
    expect(env.nativePreview).toHaveBeenCalledTimes(1);
    expect(env.nativePreview).toHaveBeenCalledWith(input);
    expect(env.wrapping).not.toHaveBeenCalled();
    expect(env.remote.fetchRemoteLinkPreviewData).not.toHaveBeenCalled();
  },
);

it('lets the native caller observe fallback errors instead of leaving draft restoration pending', async () => {
  const error = new Error('Native preview rejected');
  const env = previews(prepareLibrary(original), error);
  await expect(
    env.native.genMinimalLinkPreview({ link: 'fixture' }),
  ).rejects.toBe(error);
  expect(env.executorErrors).toEqual([]);
  expect(env.remote.fetchRemoteLinkPreviewData).not.toHaveBeenCalled();
});

it('keeps explicit SDK text previews, custom metadata and preview-disabled sends available', async () => {
  const env = previews(prepareLibrary(original));
  const message = { type: 'chat', body: 'https://chat.whatsapp.com/fixture' };
  const disabled = { linkPreview: false };
  expect(await env.api.prepareLinkPreview(message, disabled)).toBe(message);
  expect(env.native.fetchLinkPreview).not.toHaveBeenCalled();
  const options = { linkPreview: { description: 'Custom caption' } };
  const result = await env.api.prepareLinkPreview(message, options);
  expect(result).toMatchObject({
    body: message.body,
    subtype: 'url',
    title: 'Native group invitation',
    description: 'Custom caption',
  });
  expect(env.native.fetchLinkPreview).toHaveBeenCalledWith(message.body);
  expect(env.remote.fetchRemoteLinkPreviewData).not.toHaveBeenCalled();
});

it('refuses to patch a changed upstream preview module silently', () => {
  expect(() =>
    prepareLibrary(
      original.replace('link_preview_wait_time', 'different_preview_prop'),
    ),
  ).toThrow('Unexpected WhatsApp preview module');
});
