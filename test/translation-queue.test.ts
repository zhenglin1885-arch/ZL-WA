import TranslationQueue from '../src/features/accountTools/TranslationQueue';

describe('translation traffic queue', () => {
  it('promotes an already deduplicated automatic request when the user explicitly asks for it', async () => {
    const queue = new TranslationQueue();
    let release!: () => void;
    const started: string[] = [];
    const active = queue.enqueue(
      'a',
      false,
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        }),
    );
    const older = queue.enqueue('a', false, async () => {
      started.push('older auto');
    });
    const chosen = queue.enqueue('a', false, async () => {
      started.push('chosen');
    });
    queue.prioritize(chosen);
    release();
    await Promise.all([active, older, chosen]);
    expect(started).toEqual(['chosen', 'older auto']);
    queue.dispose();
  });
  it('prioritizes manual incoming messages ahead of automatic history while retaining send-preview priority', async () => {
    const queue = new TranslationQueue();
    const started: string[] = [];
    let release!: () => void;
    const first = queue.enqueue(
      'a',
      false,
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        }),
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
    release();
    await Promise.all([first, auto, manual, outgoing]);
    expect(started).toEqual(['outgoing', 'manual', 'auto']);
    queue.dispose();
  });
  it('limits total concurrency to three accounts and one request per account', async () => {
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
      queue.enqueue('b', false, run('b')),
      queue.enqueue('c', false, run('c')),
      queue.enqueue('d', false, run('d')),
    ];
    expect(started).toEqual(['a1', 'b', 'c']);
    releases[0]();
    await jobs[0];
    await new Promise<void>(resolve => {
      setImmediate(resolve);
    });
    expect(started).toEqual(['a1', 'b', 'c', 'a2']);
    releases[1]();
    releases[2]();
    releases[3]();
    await new Promise<void>(resolve => {
      setImmediate(resolve);
    });
    releases[4]();
    await Promise.all(jobs);
  });
  it('gives a send preview priority over queued incoming translations and recovers after errors', async () => {
    const queue = new TranslationQueue();
    const started: string[] = [];
    let release!: () => void;
    const first = queue.enqueue(
      'a',
      false,
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        }),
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
    release();
    await first;
    expect(await rejection).toBe('synthetic');
    expect(await incoming).toBe('in');
    expect(started).toEqual(['outgoing', 'incoming']);
  });
});

describe('translation queue lifetime', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });
  it('aborts a hung request, releases its account and Google lane, and discards expired queued requests', async () => {
    const queue = new TranslationQueue();
    let signal!: AbortSignal;
    let finish!: (value: any) => void;
    const hung = queue.enqueue(
      'a',
      false,
      s => {
        signal = s;
        return new Promise(resolve => {
          finish = resolve;
        });
      },
      true,
    );
    const failure = hung.catch(error => error.message);
    const stale = jest.fn(async () => ({ text: 'stale', error: false }));
    const waiting = queue
      .enqueue('a', false, stale, true)
      .catch(error => error.message);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(await failure).toContain('超时');
    expect(await waiting).toContain('超时');
    expect(signal.aborted).toBe(true);
    expect(stale).not.toHaveBeenCalled();
    finish({ text: 'late result', error: false });
    const next = queue.enqueue(
      'a',
      true,
      async () => ({ text: 'fresh', error: false }),
      true,
    );
    await jest.advanceTimersByTimeAsync(1000);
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
    await jest.advanceTimersByTimeAsync(999);
    expect(started).toEqual(['first']);
    await jest.advanceTimersByTimeAsync(1);
    await outgoing;
    expect(started).toEqual(['first', 'outgoing']);
    await jest.advanceTimersByTimeAsync(1000);
    await history;
    queue.dispose();
  });
  it('never overlaps Google requests even after the pacing interval has elapsed', async () => {
    const queue = new TranslationQueue();
    let release!: (value: any) => void;
    const first = queue.enqueue(
      'a',
      false,
      () =>
        new Promise(resolve => {
          release = resolve;
        }),
      true,
    );
    const next = jest.fn(async () => ({ text: 'second', error: false }));
    const second = queue.enqueue('b', false, next, true);
    await jest.advanceTimersByTimeAsync(5000);
    expect(next).not.toHaveBeenCalled();
    release({ text: 'first', error: false });
    await first;
    await second;
    expect(next).toHaveBeenCalledTimes(1);
    queue.dispose();
  });
  it('backs off 5 then 10 seconds, bounds automatic retries and retains a shared cooldown', async () => {
    const queue = new TranslationQueue();
    const limited = jest.fn(async () => ({
      text: '',
      error: true,
      rateLimited: true,
      retryAfterMs: 0,
    }));
    const job = queue.enqueue('a', true, limited, true);
    await jest.advanceTimersByTimeAsync(4999);
    expect(limited).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(limited).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(9999);
    expect(limited).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(limited).toHaveBeenCalledTimes(3);
    expect(await job).toMatchObject({
      error: true,
      retryAfterMs: 20_000,
      message: expect.stringContaining('自动重试 2 次'),
    });
    const next = jest.fn(async () => ({ text: 'ok', error: false }));
    const other = queue.enqueue('different-account', false, next, true);
    await jest.advanceTimersByTimeAsync(19_999);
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
    await jest.advanceTimersByTimeAsync(1000);
    expect(afterRecovery).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(4999);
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

describe('automatic MyMemory fallback lane', () => {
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
        googleCooldownMs: 5000,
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
      await jest.advanceTimersByTimeAsync(1000);
      expect(await duringCooldown).toMatchObject({
        message: expect.stringContaining(`Google HTTP ${status}`),
      });
      expect(google).toHaveBeenCalledTimes(1);
      expect(backup).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(4000);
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
      text: 'MyMemory result',
      error: false,
      provider: 'MyMemory',
    }));
    const first = queue.enqueue('a', true, google, true, fallback);
    expect(await first).toMatchObject({
      text: 'MyMemory result',
      error: false,
    });
    expect(google).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(queue.googleUnavailable()).toBe(true);
    const next = queue.enqueue('b', false, google, true, fallback);
    await jest.advanceTimersByTimeAsync(1000);
    await next;
    expect(google).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(4000);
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
    await jest.advanceTimersByTimeAsync(1000);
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
    queue.dispose();
  });
});
