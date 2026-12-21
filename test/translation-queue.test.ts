import TranslationQueue, {
  QUEUE_LIMITS,
} from '../src/features/accountTools/TranslationQueue';

const tick = () =>
  new Promise<void>(resolve => {
    setImmediate(resolve);
  });

describe('translation traffic queue', () => {
  it('promotes an already deduplicated automatic request when the user explicitly asks for it', async () => {
    const queue = new TranslationQueue();
    const releases: (() => void)[] = [];
    const started: string[] = [];
    const hold = () =>
      new Promise<void>(resolve => {
        releases.push(resolve);
      });
    // Fill the account's parallel slots so later jobs must wait.
    const active = Array.from({ length: QUEUE_LIMITS.perAccount }, () =>
      queue.enqueue('a', false, hold),
    );
    const older = queue.enqueue('a', false, async () => {
      started.push('older auto');
    });
    const chosen = queue.enqueue('a', false, async () => {
      started.push('chosen');
    });
    queue.prioritize(chosen);
    releases[0]();
    await active[0];
    await tick();
    releases[1]();
    await Promise.all([...active, older, chosen]);
    expect(started).toEqual(['chosen', 'older auto']);
    queue.dispose();
  });
  it('prioritizes manual incoming messages ahead of automatic history while retaining send-preview priority', async () => {
    const queue = new TranslationQueue();
    const started: string[] = [];
    const releases: (() => void)[] = [];
    const active = Array.from({ length: QUEUE_LIMITS.perAccount }, () =>
      queue.enqueue(
        'a',
        false,
        () =>
          new Promise<void>(resolve => {
            releases.push(resolve);
          }),
      ),
    );
    const auto = queue.enqueue('a', false, async () => {
      started.push('auto');
    });
    const manual = queue.enqueue(
      'a',
      false,
      async () => {
        started.push('manual');
      },
      false,
      undefined,
      true,
    );
    const outgoing = queue.enqueue('a', true, async () => {
      started.push('outgoing');
    });
    releases[0]();
    await active[0];
    releases[1]();
    await Promise.all([...active, auto, manual, outgoing]);
    expect(started).toEqual(['outgoing', 'manual', 'auto']);
    queue.dispose();
  });
  it('runs several accounts in parallel but bounds per-account and total concurrency', async () => {
    const queue = new TranslationQueue();
    const started: string[] = [];
    const releases: (() => void)[] = [];
    const run = (name: string) => () =>
      new Promise<void>(resolve => {
        started.push(name);
        releases.push(resolve);
      });
    const jobs = [
      queue.enqueue('a', false, run('a1')),
      queue.enqueue('a', false, run('a2')),
      queue.enqueue('a', false, run('a3')),
      queue.enqueue('b', false, run('b')),
      queue.enqueue('c', false, run('c')),
      queue.enqueue('d', false, run('d')),
      queue.enqueue('e', false, run('e')),
      queue.enqueue('f', false, run('f')),
    ];
    // a3 waits for an "a" slot; f waits for a global slot.
    expect(started).toEqual(['a1', 'a2', 'b', 'c', 'd', 'e']);
    expect(queue.diagnostics().active).toBe(QUEUE_LIMITS.maxActive);
    releases[0]();
    await jobs[0];
    await tick();
    expect(started).toEqual(['a1', 'a2', 'b', 'c', 'd', 'e', 'a3']);
    for (const release of releases.slice(1)) release();
    await tick();
    for (const release of releases) release();
    await Promise.all(jobs);
    expect(started).toContain('f');
    queue.dispose();
  });
  it('gives a send preview priority over queued incoming translations and recovers after errors', async () => {
    const queue = new TranslationQueue();
    const started: string[] = [];
    const releases: (() => void)[] = [];
    const active = Array.from({ length: QUEUE_LIMITS.perAccount }, () =>
      queue.enqueue(
        'a',
        false,
        () =>
          new Promise<void>(resolve => {
            releases.push(resolve);
          }),
      ),
    );
    const incoming = queue.enqueue('a', false, async () => {
      started.push('incoming');
      return 'in';
    });
    const outgoing = queue.enqueue('a', true, async () => {
      started.push('outgoing');
      throw new Error('synthetic');
    });
    const rejection = outgoing.catch(error => error.message);
    releases[0]();
    await active[0];
    expect(await rejection).toBe('synthetic');
    releases[1]();
    expect(await incoming).toBe('in');
    expect(started).toEqual(['outgoing', 'incoming']);
    queue.dispose();
  });
});

describe('translation queue lifetime', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });
  it('aborts a hung request within the shortened deadline, releases its slots and discards expired queued requests', async () => {
    const queue = new TranslationQueue();
    const signals: AbortSignal[] = [];
    const finishes: ((value: any) => void)[] = [];
    const hang = (s: AbortSignal) => {
      signals.push(s);
      return new Promise(resolve => {
        finishes.push(resolve);
      });
    };
    const hung = Array.from({ length: QUEUE_LIMITS.perAccount }, () =>
      queue.enqueue('a', false, hang, true).catch(error => error.message),
    );
    const stale = jest.fn(async () => ({ text: 'stale', error: false }));
    const waiting = queue
      .enqueue('a', false, stale, true)
      .catch(error => error.message);
    await jest.advanceTimersByTimeAsync(QUEUE_LIMITS.deadlineMs);
    for (const failure of await Promise.all(hung))
      expect(failure).toContain('超时');
    expect(await waiting).toContain('超时');
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(stale).not.toHaveBeenCalled();
    for (const finish of finishes)
      finish({ text: 'late result', error: false });
    const next = queue.enqueue(
      'a',
      true,
      async () => ({ text: 'fresh', error: false }),
      true,
    );
    await jest.advanceTimersByTimeAsync(QUEUE_LIMITS.googleSpacingMs);
    expect(await next).toEqual({ text: 'fresh', error: false });
    queue.dispose();
  });
  it('includes an unresponsive fallback in the deadline and aborts active jobs on disposal', async () => {
    const queue = new TranslationQueue();
    let fallbackSignal!: AbortSignal;
    const result = queue.enqueue(
      'a',
      false,
      async () => ({ error: true, rateLimited: true }),
      true,
      s => {
        fallbackSignal = s;
        return new Promise(() => {});
      },
    );
    const rejected = result.catch(error => error.message);
    await jest.advanceTimersByTimeAsync(0);
    queue.dispose();
    expect(await rejected).toContain('已停止');
    expect(fallbackSignal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('Google pacing and backoff', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });
  it('preserves Retry-After across an overlapping success and frees the Google lane during backup', async () => {
    const queue = new TranslationQueue();
    let finish!: () => void;
    const pending = queue.enqueue(
      'a',
      false,
      () =>
        new Promise(resolve => {
          finish = () => resolve({ text: 'ok', error: false });
        }),
      true,
    );
    let release!: () => void;
    const backup = queue.enqueue(
      'b',
      false,
      async () => ({ error: true, rateLimited: true, retryAfterMs: 10_000 }),
      true,
      () =>
        new Promise(resolve => {
          release = () => resolve({ text: 'backup', error: false });
        }),
    );
    await jest.advanceTimersByTimeAsync(QUEUE_LIMITS.googleSpacingMs);
    finish();
    await pending;
    await jest.advanceTimersByTimeAsync(0);
    expect(queue.diagnostics()).toMatchObject({
      googleCooldownMs: 10_000,
      googleActive: false,
      active: 1,
    });
    release();
    await backup;
    queue.dispose();
  });
  it('paces Google across accounts and lets outgoing previews pass queued history', async () => {
    const queue = new TranslationQueue();
    const started: string[] = [];
    const run = (name: string) => async () => {
      started.push(name);
      return { text: name, error: false };
    };
    const first = queue.enqueue('a', false, run('first'), true);
    const history = queue.enqueue('b', false, run('history'), true);
    const outgoing = queue.enqueue('c', true, run('outgoing'), true);
    await first;
    await jest.advanceTimersByTimeAsync(QUEUE_LIMITS.googleSpacingMs - 1);
    expect(started).toEqual(['first']);
    await jest.advanceTimersByTimeAsync(1);
    await outgoing;
    expect(started).toEqual(['first', 'outgoing']);
    await jest.advanceTimersByTimeAsync(QUEUE_LIMITS.googleSpacingMs);
    await history;
    expect(started).toEqual(['first', 'outgoing', 'history']);
    queue.dispose();
  });
  it('never runs more parallel Google requests than the lane allows', async () => {
    const queue = new TranslationQueue();
    const releases: ((value: any) => void)[] = [];
    const hold = () =>
      new Promise(resolve => {
        releases.push(resolve);
      });
    const lane = Array.from(
      { length: QUEUE_LIMITS.googleConcurrency },
      (_, i) => queue.enqueue(`account-${i}`, false, hold, true),
    );
    const next = jest.fn(async () => ({ text: 'next', error: false }));
    const waiting = queue.enqueue('other', false, next, true);
    await jest.advanceTimersByTimeAsync(5000);
    expect(releases).toHaveLength(QUEUE_LIMITS.googleConcurrency);
    expect(next).not.toHaveBeenCalled();
    releases[0]({ text: 'first', error: false });
    await lane[0];
    await jest.advanceTimersByTimeAsync(QUEUE_LIMITS.googleSpacingMs);
    await waiting;
    expect(next).toHaveBeenCalledTimes(1);
    releases[1]({ text: 'second', error: false });
    await lane[1];
    queue.dispose();
  });
  it('backs off exponentially, bounds automatic retries and retains a shared cooldown', async () => {
    const queue = new TranslationQueue();
    const base = QUEUE_LIMITS.backoffBaseMs;
    const limited = jest.fn(async () => ({
      text: '',
      error: true,
      rateLimited: true,
      retryAfterMs: 0,
    }));
    const job = queue.enqueue('a', true, limited, true);
    await jest.advanceTimersByTimeAsync(base - 1);
    expect(limited).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(limited).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(base * 2 - 1);
    expect(limited).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(limited).toHaveBeenCalledTimes(3);
    expect(await job).toMatchObject({
      error: true,
      retryAfterMs: base * 4,
      message: expect.stringContaining('自动重试 2 次'),
    });
    const next = jest.fn(async () => ({ text: 'ok', error: false }));
    const other = queue.enqueue('different-account', false, next, true);
    await jest.advanceTimersByTimeAsync(base * 4 - 1);
    expect(next).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(await other).toEqual({ text: 'ok', error: false });
    queue.dispose();
  });
  it('honors Retry-After, releases Google waiting slots for other providers and resets backoff after success', async () => {
    const queue = new TranslationQueue();
    const google = jest
      .fn()
      .mockResolvedValueOnce({
        text: '',
        error: true,
        rateLimited: true,
        retryAfterMs: 12_000,
      })
      .mockResolvedValue({ text: 'translated', error: false });
    const pending = queue.enqueue('a', false, google, true);
    await jest.advanceTimersByTimeAsync(0);
    const other = queue.enqueue('a', true, async () => 'other-provider');
    expect(await other).toBe('other-provider');
    await jest.advanceTimersByTimeAsync(11_999);
    expect(google).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ text: 'translated', error: false });
    const afterRecovery = jest
      .fn()
      .mockResolvedValueOnce({ text: '', error: true, rateLimited: true })
      .mockResolvedValue({ text: 'recovered', error: false });
    const recovered = queue.enqueue('b', true, afterRecovery, true);
    await jest.advanceTimersByTimeAsync(QUEUE_LIMITS.googleSpacingMs);
    expect(afterRecovery).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(QUEUE_LIMITS.backoffBaseMs - 1);
    expect(afterRecovery).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(await recovered).toEqual({ text: 'recovered', error: false });
    queue.dispose();
  });
  it('stops queued retries when disposed', async () => {
    const queue = new TranslationQueue();
    const google = jest.fn(async () => ({
      text: '',
      error: true,
      rateLimited: true,
    }));
    const pending = queue.enqueue('a', false, google, true);
    const rejected = pending.catch(error => error.message);
    await jest.advanceTimersByTimeAsync(0);
    queue.dispose();
    expect(await rejected).toContain('已停止');
    await jest.advanceTimersByTimeAsync(60_000);
    expect(google).toHaveBeenCalledTimes(1);
  });
});

describe('automatic backup fallback lane', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });
  it.each([429, 503])(
    'retains Google HTTP %s when the backup also fails, including during cooldown',
    async status => {
      const queue = new TranslationQueue();
      const google = jest.fn(async () => ({
        text: '',
        error: true,
        httpStatus: status,
        rateLimited: status === 429,
        unavailable: status === 503,
        message: 'do-not-copy-provider-details',
      }));
      const backup = jest.fn(async () => ({
        text: '',
        error: true,
        provider: 'MyMemory',
        message: '备用翻译额度已用完',
      }));
      const first = await queue.enqueue(
        'private-account',
        false,
        google,
        true,
        backup,
      );
      expect(first).toMatchObject({
        error: true,
        provider: 'MyMemory',
        message: expect.stringContaining(`Google HTTP ${status}`),
      });
      expect((first as any).message).toContain('备用翻译额度已用完');
      expect((first as any).message).not.toContain('do-not-copy');
      expect(queue.diagnostics()).toMatchObject({
        scope: 'application',
        googleCooldownMs: QUEUE_LIMITS.backoffBaseMs,
        lastGoogleFailure: {
          kind: status === 429 ? 'rate-limited' : 'unavailable',
          httpStatus: status,
        },
      });
      expect(JSON.stringify(queue.diagnostics())).not.toMatch(
        /private-account|provider-details|额度/,
      );
      const duringCooldown = queue.enqueue(
        'another-account',
        false,
        google,
        true,
        backup,
      );
      await jest.advanceTimersByTimeAsync(QUEUE_LIMITS.googleSpacingMs);
      expect(await duringCooldown).toMatchObject({
        message: expect.stringContaining(`Google HTTP ${status}`),
      });
      expect(google).toHaveBeenCalledTimes(1);
      expect(backup).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(QUEUE_LIMITS.backoffBaseMs);
      expect(
        await queue.enqueue(
          'another-account',
          false,
          async () => ({ text: 'Google recovered', error: false }),
          true,
          backup,
        ),
      ).toEqual({ text: 'Google recovered', error: false });
      expect(queue.diagnostics()).toMatchObject({
        googleCooldownMs: 0,
        lastGoogleFailure: null,
      });
      queue.dispose();
    },
  );

  it('switches immediately on Google 429, skips Google during cooldown, then probes Google first and recovers', async () => {
    const queue = new TranslationQueue();
    const google = jest
      .fn()
      .mockResolvedValueOnce({ text: '', error: true, rateLimited: true })
      .mockResolvedValue({ text: 'Google result', error: false });
    const fallback = jest.fn(async () => ({
      text: 'Backup result',
      error: false,
      provider: 'Microsoft',
    }));
    const first = queue.enqueue('a', true, google, true, fallback);
    expect(await first).toMatchObject({
      text: 'Backup result',
      error: false,
    });
    expect(google).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(queue.googleUnavailable()).toBe(true);
    const next = queue.enqueue('b', false, google, true, fallback);
    await jest.advanceTimersByTimeAsync(QUEUE_LIMITS.googleSpacingMs);
    await next;
    expect(google).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(QUEUE_LIMITS.backoffBaseMs);
    const recovered = queue.enqueue('c', true, google, true, fallback);
    expect(await recovered).toEqual({ text: 'Google result', error: false });
    expect(google).toHaveBeenCalledTimes(2);
    expect(fallback).toHaveBeenCalledTimes(2);
    expect(queue.googleUnavailable()).toBe(false);
    queue.dispose();
  });
  it('also switches on temporary unavailability and respects longer server Retry-After', async () => {
    const queue = new TranslationQueue();
    const google = jest.fn(async () => ({
      text: '',
      error: true,
      unavailable: true,
      retryAfterMs: 20_000,
    }));
    const fallback = jest.fn(async () => ({ text: 'backup', error: false }));
    await queue.enqueue('a', false, google, true, fallback);
    await jest.advanceTimersByTimeAsync(10_000);
    await queue.enqueue('b', true, google, true, fallback);
    expect(google).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(10_000);
    await queue.enqueue('c', true, google, true, fallback);
    expect(google).toHaveBeenCalledTimes(2);
    queue.dispose();
  });
  it('does not use the backup when Google works or for a non-temporary error', async () => {
    const queue = new TranslationQueue();
    const backup = jest.fn();
    await queue.enqueue(
      'a',
      true,
      async () => ({ text: 'primary', error: false }),
      true,
      backup,
    );
    const invalid = queue.enqueue(
      'b',
      true,
      async () => ({ text: '', error: true, message: 'invalid language' }),
      true,
      backup,
    );
    await jest.advanceTimersByTimeAsync(QUEUE_LIMITS.googleSpacingMs);
    expect(await invalid).toMatchObject({ error: true });
    expect(backup).not.toHaveBeenCalled();
    queue.dispose();
  });
  it('surfaces backup failure without repeated Google attempts or leaked pending jobs', async () => {
    const queue = new TranslationQueue();
    const google = jest.fn(async () => ({
      text: '',
      error: true,
      rateLimited: true,
    }));
    const backup = jest.fn(async () => ({
      text: '',
      error: true,
      message: 'both unavailable',
    }));
    expect(await queue.enqueue('a', true, google, true, backup)).toMatchObject({
      text: '',
      error: true,
    });
    expect(google).toHaveBeenCalledTimes(1);
    expect(backup).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(0);
    expect(queue.diagnostics()).toMatchObject({ active: 0, waiting: 0 });
    queue.dispose();
  });
});
