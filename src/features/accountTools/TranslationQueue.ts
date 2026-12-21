interface ProviderResult {
  text?: string;
  error?: boolean;
  rateLimited?: boolean;
  unavailable?: boolean;
  fromCache?: boolean;
  retryAfterMs?: number;
  httpStatus?: number;
  message?: string;
}
interface Job {
  accountId: string;
  outgoing: boolean;
  google: boolean;
  attempts: number;
  run: (signal: AbortSignal) => Promise<unknown>;
  fallback?: (signal: AbortSignal) => Promise<unknown>;
  manual: boolean;
  controller: AbortController;
  deadlineAt: number;
  promise?: Promise<unknown>;
  resolve: (value: any) => void;
  reject: (error: unknown) => void;
}
// Tuned so a burst of customer messages is translated within seconds instead of
// queuing behind one slow request: several requests may run in parallel, but
// Google traffic still shares one paced lane because many accounts can exit
// through the same public IP and changing accounts must not defeat 429.
export const QUEUE_LIMITS = {
  maxActive: 6,
  perAccount: 2,
  googleConcurrency: 2,
  googleSpacingMs: 250,
  deadlineMs: 45_000,
  backoffBaseMs: 3000,
  backoffMaxMs: 60_000,
  maxWaiting: 400,
} as const;
export default class TranslationQueue {
  private jobs = new Set<Job>();

  private active = new Map<string, number>();

  private activeCount = 0;

  private waiting: Job[] = [];

  private googleActive = 0;

  private googleNext = 0;

  private googleFailures = 0;

  private googleCooldown = 0;

  private googleFailure: {
    kind: 'rate-limited' | 'unavailable';
    httpStatus: number | null;
    at: number;
  } | null = null;

  private timer?: ReturnType<typeof setTimeout>;

  private disposed = false;

  enqueue<T, F = T>(
    accountId: string,
    outgoing: boolean,
    run: (signal: AbortSignal) => Promise<T>,
    google = false,
    fallback?: (signal: AbortSignal) => Promise<F>,
    manual = false,
  ): Promise<T | F> {
    if (this.disposed) return Promise.reject(new Error('翻译队列已停止'));
    if (this.waiting.length >= QUEUE_LIMITS.maxWaiting)
      return Promise.reject(new Error('翻译队列繁忙，请稍后重试'));
    let queued: Job | undefined;
    const request = new Promise<T | F>((resolve, reject) => {
      const controller = new AbortController();
      let settled = false;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let job: Job;
      const finish = () => {
        settled = true;
        clearTimeout(deadline);
        this.jobs.delete(job);
      };
      job = {
        accountId,
        outgoing,
        run,
        google,
        fallback,
        manual,
        controller,
        deadlineAt: Date.now() + QUEUE_LIMITS.deadlineMs,
        attempts: 0,
        resolve: value => {
          if (!settled) {
            finish();
            resolve(value);
          }
        },
        reject: error => {
          if (!settled) {
            finish();
            reject(error);
          }
        },
      };
      // Includes queue waiting, proxy preparation, provider calls and fallback.
      deadline = setTimeout(() => {
        controller.abort();
        this.waiting = this.waiting.filter(item => item !== job);
        job.reject(new Error('翻译等待超时，请稍后重试或切换翻译通道'));
        this.drain();
      }, QUEUE_LIMITS.deadlineMs);
      this.jobs.add(job);
      queued = job;
      this.waiting.push(job);
      this.drain();
    });
    if (queued) queued.promise = request;
    return request;
  }

  prioritize(request: Promise<unknown>): void {
    for (const job of this.jobs) if (job.promise === request) job.manual = true;
    this.drain();
  }

  googleUnavailable(): boolean {
    return Date.now() < this.googleCooldown;
  }

  diagnostics() {
    return {
      scope: 'application',
      waiting: this.waiting.length,
      active: this.activeCount,
      googleActive: this.googleActive > 0,
      googleCooldownMs: Math.max(0, this.googleCooldown - Date.now()),
      lastGoogleFailure: this.googleFailure ? { ...this.googleFailure } : null,
    };
  }

  private describeFallback(value: unknown): unknown {
    const result = value as ProviderResult | undefined;
    if (!result?.error || !this.googleFailure) return value;
    const { kind, httpStatus } = this.googleFailure;
    const primary = `Google${httpStatus ? ` HTTP ${httpStatus}` : ''}：${kind === 'rate-limited' ? '请求受限' : '连接或服务暂不可用'}`;
    return {
      ...result,
      message: `${primary}；备用通道：${result.message || '翻译失败'}`,
    };
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    for (const job of this.jobs) {
      job.controller.abort();
      job.reject(new Error('翻译队列已停止'));
    }
    this.waiting = [];
  }

  private execute(job: Job, fallback: boolean): Promise<unknown> {
    const { signal } = job.controller;
    if (signal.aborted) return Promise.reject(new Error('翻译请求已取消'));
    let abort!: () => void;
    const canceled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(new Error('翻译请求已取消'));
      signal.addEventListener('abort', abort, { once: true });
    });
    let task: Promise<unknown>;
    try {
      task = (fallback ? job.fallback! : job.run)(signal);
    } catch (error) {
      task = Promise.reject(error);
    }
    return Promise.race([task, canceled]).finally(() =>
      signal.removeEventListener('abort', abort),
    );
  }

  private usesGoogleLane(job: Job): boolean {
    // During a cooldown a job with a backup goes straight to the backup and
    // does not occupy the paced Google lane.
    return job.google && !(job.fallback && this.googleUnavailable());
  }

  private eligible(job: Job): boolean {
    if (Date.now() >= job.deadlineAt) return false;
    if ((this.active.get(job.accountId) || 0) >= QUEUE_LIMITS.perAccount)
      return false;
    if (!job.google) return true;
    if (!job.fallback && this.googleUnavailable()) return false;
    if (!this.usesGoogleLane(job)) return true;
    return (
      this.googleActive < QUEUE_LIMITS.googleConcurrency &&
      Date.now() >= this.googleNext
    );
  }

  private drain(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed) return;
    while (this.activeCount < QUEUE_LIMITS.maxActive) {
      const priority = this.waiting.findIndex(
        job => job.outgoing && this.eligible(job),
      );
      const manual =
        priority >= 0
          ? -1
          : this.waiting.findIndex(job => job.manual && this.eligible(job));
      const index =
        priority >= 0
          ? priority
          : manual >= 0
            ? manual
            : this.waiting.findIndex(job => this.eligible(job));
      if (index < 0) break;
      const [job] = this.waiting.splice(index, 1);
      this.start(job);
    }
    if (this.activeCount >= QUEUE_LIMITS.maxActive) return;
    const blocked = this.waiting.filter(
      job =>
        job.google &&
        (this.active.get(job.accountId) || 0) < QUEUE_LIMITS.perAccount,
    );
    if (blocked.length === 0) return;
    if (
      this.googleActive >= QUEUE_LIMITS.googleConcurrency &&
      blocked.every(job => this.usesGoogleLane(job))
    )
      return; // A finishing Google request drains again.
    const wakeAt = Math.min(
      ...blocked.map(job =>
        Math.max(this.googleNext, job.fallback ? 0 : this.googleCooldown),
      ),
    );
    this.timer = setTimeout(
      () => this.drain(),
      Math.min(2_147_483_647, Math.max(1, wakeAt - Date.now())),
    );
  }

  private start(job: Job): void {
    this.active.set(job.accountId, (this.active.get(job.accountId) || 0) + 1);
    this.activeCount += 1;
    // eslint-disable-next-line no-param-reassign -- queue-owned job record
    job.attempts += 1;
    const usingFallback =
      job.google && Boolean(job.fallback) && this.googleUnavailable();
    let lane = job.google && !usingFallback;
    if (lane) {
      this.googleActive += 1;
      this.googleNext = Date.now() + QUEUE_LIMITS.googleSpacingMs;
    }
    const task = this.execute(job, usingFallback);
    task
      .then(async value => {
        if (job.controller.signal.aborted) return;
        const result = value as ProviderResult | undefined;
        if (lane && (result?.rateLimited || result?.unavailable)) {
          this.googleFailure = {
            kind: result.rateLimited ? 'rate-limited' : 'unavailable',
            httpStatus:
              Number.isInteger(result.httpStatus) &&
              result.httpStatus! >= 100 &&
              result.httpStatus! <= 599
                ? result.httpStatus!
                : null,
            at: Date.now(),
          };
          this.googleFailures += 1;
          const backoff = Math.min(
            QUEUE_LIMITS.backoffMaxMs,
            QUEUE_LIMITS.backoffBaseMs *
              2 ** Math.min(5, this.googleFailures - 1),
          );
          const delay = Math.max(backoff, result.retryAfterMs || 0);
          this.googleCooldown = Math.max(
            this.googleCooldown,
            Date.now() + delay,
          );
          // A slow backup still counts against its account and global limits.
          // It must not hold up the next Google probe or queued backups.
          lane = false;
          this.googleActive -= 1;
          this.drain();
          if (job.fallback && !this.disposed) {
            try {
              job.resolve(this.describeFallback(await this.execute(job, true)));
            } catch (error) {
              job.reject(error);
            }
            return;
          }
          if (job.attempts < 3 && !this.disposed) {
            this.waiting.unshift(job);
            return;
          }
          job.resolve({
            ...result,
            retryAfterMs: delay,
            message: `Google ${result.rateLimited ? '请求过于频繁' : '连接或服务暂不可用'}，已自动重试 ${job.attempts - 1} 次；请约 ${Math.ceil(delay / 1000)} 秒后重试`,
          });
        } else {
          // The other Google request may have received Retry-After meanwhile.
          if (
            lane &&
            !this.googleUnavailable() &&
            result?.error === false &&
            !result.fromCache
          ) {
            this.googleFailures = 0;
            this.googleCooldown = 0;
            this.googleFailure = null;
          }
          job.resolve(usingFallback ? this.describeFallback(value) : value);
        }
      }, job.reject)
      .finally(() => {
        const count = (this.active.get(job.accountId) || 1) - 1;
        if (count > 0) this.active.set(job.accountId, count);
        else this.active.delete(job.accountId);
        this.activeCount -= 1;
        if (lane) this.googleActive -= 1;
        this.drain();
      });
  }
}
