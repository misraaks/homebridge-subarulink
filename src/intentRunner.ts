/**
 * Runs remote vehicle commands in the background ("fire and forget") so HomeKit
 * write handlers can return immediately.
 *
 * Why: MySubaru commands take 5-30 s. When a HAP `onSet` handler awaits that
 * long, Homebridge logs "slow to respond" and the Home app queues repeat writes;
 * each repeat used to become another real command (e.g. three back-to-back
 * ALL_DOORS unlocks from one tap).
 *
 * Rules:
 * - Only one command runs at a time per runner.
 * - A request equal to the running command is a duplicate and is dropped.
 * - A different request while busy is queued; only the latest queued request
 *   is kept. A duplicate of the running command also drops anything queued,
 *   because it is the user's latest intent.
 * - `onSuccess` / `onFailure` run after the runner's state has advanced, so
 *   `busy` and `latest` already reflect what happens next.
 */
export type IntentOutcome = "started" | "queued" | "duplicate";

export interface IntentRunnerOptions<T> {
  /** Performs the command. Must reject/throw when the command did not succeed. */
  execute: (intent: T) => Promise<void>;
  onSuccess: (intent: T) => void;
  onFailure: (intent: T, err: unknown) => void;
  /** Equality used for duplicate detection. Defaults to `===`. */
  isSame?: (a: T, b: T) => boolean;
  /** Called if an onSuccess/onFailure callback itself throws. */
  onCallbackError?: (err: unknown) => void;
}

export class IntentRunner<T> {
  private readonly options: IntentRunnerOptions<T>;
  private disposed = false;
  private inFlight: { value: T } | null = null;
  private pending: { value: T } | null = null;
  private idle: Promise<void> = Promise.resolve();
  private readonly isSame: (a: T, b: T) => boolean;

  constructor(options: IntentRunnerOptions<T>) {
    this.options = options;
    this.isSame = options.isSame ?? ((a, b) => a === b);
  }

  /** True while a command is running (or about to run from the queue). */
  public get busy(): boolean {
    return this.inFlight !== null;
  }

  /** The most recent intent that is running or queued; undefined when idle. */
  public get latest(): T | undefined {
    if (this.pending !== null) {
      return this.pending.value;
    }
    return this.inFlight !== null ? this.inFlight.value : undefined;
  }

  /** Resolves once the runner has finished all running and queued work. */
  public whenIdle(): Promise<void> {
    return this.idle;
  }

  /** Prevents any queued work or post-completion callbacks from running on shutdown. */
  public dispose(): void {
    this.disposed = true;
    this.pending = null;
  }

  /** Submits a desired intent, returning whether it started, queued, or was dropped as a duplicate. */
  public request(intent: T): IntentOutcome {
    if (this.disposed) {
      return "duplicate";
    }
    if (this.inFlight === null) {
      this.inFlight = { value: intent };
      this.idle = this.drain();
      return "started";
    }
    if (this.isSame(intent, this.inFlight.value)) {
      this.pending = null;
      return "duplicate";
    }
    if (this.pending !== null && this.isSame(intent, this.pending.value)) {
      return "duplicate";
    }
    this.pending = { value: intent };
    return "queued";
  }

  private async drain(): Promise<void> {
    while (this.inFlight !== null) {
      const current = this.inFlight.value;
      let error: unknown;
      let ok = true;
      try {
        await this.options.execute(current);
      } catch (error_) {
        ok = false;
        error = error_;
      }

      if (this.disposed) {
        this.inFlight = null;
        this.pending = null;
        return;
      }

      // Advance state before notifying, so callbacks see what comes next.
      const hadPending = this.pending !== null;
      if (this.pending !== null) {
        this.inFlight = this.pending;
        this.pending = null;
      } else {
        this.inFlight = null;
      }

      try {
        if (ok) {
          this.options.onSuccess(current);
        } else {
          this.options.onFailure(current, error);
        }
      } catch (error_) {
        this.options.onCallbackError?.(error_);
      }

      if (!hadPending || this.disposed) {
        return;
      }
    }
  }
}
