// Send backup translation requests via the same account transport as Google.
type Transport = (url: string, init: RequestInit) => Promise<Response>;
export interface EdgeResult {
  text: string;
  error: boolean;
  provider: 'Microsoft';
  message?: string;
}
const AUTH_URL = 'https://edge.microsoft.com/translate/auth';
const TRANSLATE_URL =
  'https://api-edge.cognitive.microsofttranslator.com/translate';
// Tokens are valid for ~10 minutes. Cache them per account transport scope.
const tokens = new Map<string, { value: string; expiresAt: number }>();

export function edgeLanguage(code: string): string {
  const value = code.trim();
  const lower = value.toLowerCase();
  if (lower === 'zh-cn' || lower === 'zh' || lower === 'zh-hans')
    return 'zh-Hans';
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-hant')
    return 'zh-Hant';
  if (lower === 'iw') return 'he';
  if (lower === 'tl') return 'fil';
  if (lower === 'no') return 'nb';
  if (lower === 'jw') return 'jv';
  return value.split('-')[0].toLowerCase() === 'pt' ? 'pt' : value;
}

export function clearEdgeToken(scope?: string) {
  if (scope === undefined) tokens.clear();
  else tokens.delete(scope);
}

async function token(
  transport: Transport,
  scope: string,
  force = false,
): Promise<string> {
  const now = Date.now();
  const cached = tokens.get(scope);
  if (!force && cached && cached.expiresAt > now) return cached.value;
  // Retire stale proxy scopes when refreshing authentication.
  for (const [key, entry] of tokens)
    if (entry.expiresAt <= now) tokens.delete(key);
  const response = await transport(AUTH_URL, {
    method: 'GET',
    headers: { Accept: '*/*' },
    signal: AbortSignal.timeout(8000),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('Microsoft auth failed');
  const body = await response.text();
  const value = body.trim();
  if (!/^(?:[\w-]+\.){2}[\w-]+$/.test(value))
    throw new Error('Microsoft auth invalid');
  tokens.set(scope, { value, expiresAt: Date.now() + 8 * 60_000 });
  return value;
}

export async function translateEdge(
  transport: Transport,
  text: string,
  target: string,
  source: string,
  scope = 'default',
): Promise<EdgeResult> {
  const failure = (message: string): EdgeResult => ({
    text: '',
    error: true,
    provider: 'Microsoft',
    message,
  });
  try {
    const url = new URL(TRANSLATE_URL);
    url.searchParams.set('api-version', '3.0');
    url.searchParams.set('to', edgeLanguage(target));
    if (source && source !== 'auto')
      url.searchParams.set('from', edgeLanguage(source));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      const bearer = await token(transport, scope, attempt > 0);
      // eslint-disable-next-line no-await-in-loop
      const response = await transport(url.href, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify([{ Text: text }]),
        signal: AbortSignal.timeout(9000),
        cache: 'no-store',
      });
      if (response.status === 401 && attempt === 0) {
        tokens.delete(scope);
        // eslint-disable-next-line no-continue
        continue;
      }
      if (!response.ok)
        return failure(
          response.status === 429
            ? '备用翻译（微软）请求过于频繁，请稍后重试'
            : `备用翻译（微软）HTTP ${response.status}`,
        );
      // eslint-disable-next-line no-await-in-loop
      const data = await response.json();
      const translated = data?.[0]?.translations?.[0]?.text;
      if (typeof translated !== 'string' || !translated.trim())
        return failure('备用翻译（微软）未返回有效译文');
      return { text: translated, error: false, provider: 'Microsoft' };
    }
    return failure('备用翻译（微软）认证失败');
  } catch {
    // Never surface provider bodies or transport errors.
    return failure('备用翻译（微软）连接失败或超时');
  }
}
