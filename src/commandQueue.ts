/**
 * Account-wide priority queue for MySubaru remote commands.
 *
 * Why: MySubaru handles one remote command at a time. When two arrive together
 * (e.g. a HomeKit automation that starts the engine and unlocks the doors),
 * the second gets `ServiceAlreadyStarted`, which subarulink answers by sleeping
 * 10 s and retrying, or it runs back to back with no breathing room.
 *
 * How it works:
 * - One command at a time. Each is sent only after the previous one has fully
 *   finished (including completion polling), plus `minGapMs`.
 * - When the queue is idle, the first command waits `batchWindowMs` before it is
 *   sent, so commands fired together by one automation are all queued and can
 *   be ordered (HomeKit delivers them milliseconds apart in no fixed order).
 * - The next command is the waiting one with the highest priority; ties go in
 *   arrival order. Remote start uses a higher priority than unlock because
 *   remote start locks the car: start-then-unlock leaves the doors unlocked.
 *
 * The queue never drops work: duplicate suppression lives in IntentRunner, one
 * level up. A failed task does not block the tasks behind it.
 */
export interface CommandQueueOptions {
  /** Minimum time between one command finishing and the next being sent. */
  minGapMs: number;
  /** How long an idle queue waits for more commands before sending the first. */
  batchWindowMs?: number;
  /** Called when a command has to wait behind others. */
  onQueued?: (label: string, ahead: number) => void;
  /** Called when a higher-priority command is sent ahead of earlier ones. */
  onPrioritized?: (label: string, overtaken: Array<string>) => void;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface RunOptions {
  /** Higher runs first among waiting commands. Default 0. */
  priority?: number;
}

interface Entry {
  label: string;
  priority: number;
  seq: number;
  run: () => Promise<void>;
  reject: (err: unknown) => void;
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  const err = new Error("Command queue aborted");
  err.name = "AbortError";
  return err;
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class CommandQueue {
  private waiting: Array<Entry> = [];
  private draining = false;
  private executing = false;
  private disposed = false;
  private seq = 0;
  private lastFinishedAt = Number.NEGATIVE_INFINITY;
  private idle: Promise<void> = Promise.resolve();
  private readonly abortController = new AbortController();
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(private readonly options: CommandQueueOptions) {
    this.now = options.now ?? (() => performance.now());
    this.sleep = options.sleep ?? defaultAbortableSleep;
  }

  /** True while any command is running, waiting, or the queue is pausing between them. */
  public get busy(): boolean {
    return this.draining;
  }

  /** Number of commands running or waiting. */
  public get size(): number {
    return this.waiting.length + (this.executing ? 1 : 0);
  }

  /**
   * Adds a command to the queue. The returned promise settles with the task's
   * own result once it has run.
   */
  public run<T>(label: string, task: () => Promise<T>, runOptions: RunOptions = {}): Promise<T> {
    if (this.disposed) {
      return Promise.reject(createAbortError());
    }
    return new Promise<T>((resolve, reject) => {
      const ahead = this.size;
      this.waiting.push({
        label,
        priority: runOptions.priority ?? 0,
        seq: this.seq++,
        run: () => task().then(resolve, reject),
        reject,
      });
      if (ahead > 0) {
        try {
          this.options.onQueued?.(label, ahead);
        } catch {
          // Ignore logger/callback errors so queue never stalls
        }
      }
      if (!this.draining) {
        this.draining = true;
        this.idle = this.drain();
      }
    });
  }

  /** Resolves when everything queued so far has finished. */
  public whenIdle(): Promise<void> {
    return this.idle;
  }

  /** Aborts pending waits and rejects all queued commands that have not started yet. */
  public dispose(): void {
    this.disposed = true;
    this.abortController.abort();
    this.rejectWaiting();
  }

  private rejectWaiting(): void {
    if (this.waiting.length === 0) {
      return;
    }
    const err = createAbortError();
    const pending = this.waiting.splice(0, this.waiting.length);
    for (const entry of pending) {
      entry.reject(err);
    }
  }

  private async drain(): Promise<void> {
    try {
      const batchWindowMs = this.options.batchWindowMs ?? 0;
      if (batchWindowMs > 0) {
        try {
          await this.sleep(batchWindowMs, this.abortController.signal);
        } catch {
          this.rejectWaiting();
          return;
        }
      }
      while (!this.disposed && this.waiting.length > 0) {
        const wait = Math.min(
          this.options.minGapMs,
          this.lastFinishedAt + this.options.minGapMs - this.now(),
        );
        if (wait > 0) {
          try {
            await this.sleep(wait, this.abortController.signal);
          } catch {
            this.rejectWaiting();
            return;
          }
        }
        if (this.disposed || this.waiting.length === 0) {
          break;
        }
        // Choose only after the pause, so commands that arrived meanwhile can be ordered too.
        const entry = this.takeNext();
        this.executing = true;
        try {
          await entry.run();
        } finally {
          this.executing = false;
          this.lastFinishedAt = this.now();
        }
      }
      if (this.disposed) {
        this.rejectWaiting();
      }
    } finally {
      this.draining = false;
    }
  }

  private takeNext(): Entry {
    let best = 0;
    for (let i = 1; i < this.waiting.length; i++) {
      const candidate = this.waiting[i];
      const current = this.waiting[best];
      if (
        candidate &&
        current &&
        (candidate.priority > current.priority ||
          (candidate.priority === current.priority && candidate.seq < current.seq))
      ) {
        best = i;
      }
    }
    const [entry] = this.waiting.splice(best, 1);
    if (!entry) {
      throw new Error("CommandQueue.takeNext called when empty");
    }
    const overtaken = this.waiting.filter((e) => e.seq < entry.seq).map((e) => e.label);
    if (overtaken.length > 0) {
      try {
        this.options.onPrioritized?.(entry.label, overtaken);
      } catch {
        // Ignore logger/callback errors so queue never stalls
      }
    }
    return entry;
  }
}
