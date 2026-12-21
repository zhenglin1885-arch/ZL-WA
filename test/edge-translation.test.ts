import {
  translateEdge,
  edgeLanguage,
  clearEdgeToken,
} from '../src/electron/edgeTranslation';

const jwt = 'aaa.bbb.ccc';
afterEach(() => clearEdgeToken());

it('maps WhatsApp/Google language codes to Microsoft codes', () => {
  expect(edgeLanguage('zh-CN')).toBe('zh-Hans');
  expect(edgeLanguage('zh-TW')).toBe('zh-Hant');
  expect(edgeLanguage('iw')).toBe('he');
  expect(edgeLanguage('en')).toBe('en');
});

it('authenticates once, caches the token and translates through the account transport', async () => {
  const transport = jest.fn(async (url: string, init: RequestInit) => {
    if (url.includes('/translate/auth')) return new Response(jwt);
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${jwt}`,
    );
    expect(new URL(url).searchParams.get('to')).toBe('zh-Hans');
    expect(new URL(url).searchParams.get('from')).toBeNull();
    return new Response(
      JSON.stringify([{ translations: [{ text: '你好', to: 'zh-Hans' }] }]),
    );
  });
  expect(await translateEdge(transport, 'hello', 'zh-CN', 'auto', 's')).toEqual(
    { text: '你好', error: false, provider: 'Microsoft' },
  );
  await translateEdge(transport, 'hello', 'zh-CN', 'auto', 's');
  expect(
    transport.mock.calls.filter(call => call[0].includes('/translate/auth')),
  ).toHaveLength(1);
});

it('isolates Microsoft credentials between account and proxy scopes', async () => {
  const request = (name: string) =>
    jest.fn(async (url: string, init: RequestInit) => {
      if (url.includes('/translate/auth'))
        return new Response(`aaa.${name}.ccc`);
      expect((init.headers as Record<string, string>).Authorization).toBe(
        `Bearer aaa.${name}.ccc`,
      );
      expect(init.redirect).toBe('error');
      return new Response(JSON.stringify([{ translations: [{ text: 'ok' }] }]));
    });
  const a = request('first');
  const b = request('second');
  const results = [
    await translateEdge(a, 'hello', 'en', 'auto', 'a:one'),
    await translateEdge(b, 'hello', 'en', 'auto', 'b:one'),
    await translateEdge(a, 'hello', 'en', 'auto', 'a:two'),
  ];
  expect(results.map(result => result.text)).toEqual(['ok', 'ok', 'ok']);
  expect(a).toHaveBeenCalledTimes(4);
  expect(b).toHaveBeenCalledTimes(2);
});

it('refreshes an expired token once and fails closed without leaking bodies', async () => {
  let translateCalls = 0;
  const transport = jest.fn(async (url: string) => {
    if (url.includes('/translate/auth')) return new Response(jwt);
    translateCalls += 1;
    return new Response('secret body', { status: 401 });
  });
  const result = await translateEdge(transport, 'hello', 'en', 'auto', 's');
  expect(result).toMatchObject({ error: true, text: '' });
  expect(JSON.stringify(result)).not.toContain('secret');
  expect(translateCalls).toBe(2);
  const offline = await translateEdge(
    async () => {
      throw new Error('proxy secret');
    },
    'hello',
    'en',
    'auto',
    'other',
  );
  expect(offline).toMatchObject({ error: true, provider: 'Microsoft' });
  expect(JSON.stringify(offline)).not.toContain('proxy secret');
});
