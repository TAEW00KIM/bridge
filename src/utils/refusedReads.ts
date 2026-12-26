// The server refuses a request when a busy Mac cannot tell it in time which program is asking (server/caller.ts).
// Nothing was done then, so asking again is safe. What was refused waits here, together: one question at a time goes
// to the server until it knows this window again, instead of every part of the screen asking on its own.

export const REFUSED_CODE = "caller_unknown";

export interface RefusedReadsDeps {
  /** A cheap read. Resolves when the server answers, rejects with the reason. */
  probe: () => Promise<unknown>;
  isRefusal: (err: unknown) => boolean;
  /** Told when waiting begins and ends, for the line on the screen. */
  onWaiting: (waiting: boolean) => void;
  delaysMs?: number[];
}

const DELAYS = [500, 1_000, 2_000, 4_000];

export class RefusedReads {
  private open: Promise<void> | null = null;
  private shared = new Map<string, Promise<unknown>>();

  constructor(private deps: RefusedReadsDeps) {}

  /** Resolves when the server knows this window again. */
  whenOpen(): Promise<void> {
    this.open ??= (async () => {
      this.deps.onWaiting(true);
      const delays = this.deps.delaysMs ?? DELAYS;
      for (let n = 0; ; n++) {
        await new Promise((r) => setTimeout(r, delays[Math.min(n, delays.length - 1)]));
        try {
          await this.deps.probe();
          break;
        } catch (err) {
          // Unreachable is not an answer either: go on. Any other refusal is one, and is for the caller to see.
          if (!this.deps.isRefusal(err) && !(err instanceof Error && err.name === "NetworkError")) break;
        }
      }
      this.open = null;
      this.deps.onWaiting(false);
    })();
    return this.open;
  }

  /** Runs `ask` until it is not refused. `key`: the same question asked again meanwhile gets the same answer. */
  async run<T>(ask: () => Promise<T>, opts: { key?: string; signal?: AbortSignal | null } = {}): Promise<T> {
    const again = async (): Promise<T> => {
      for (;;) {
        await this.until(opts.signal);
        try {
          return await ask();
        } catch (err) {
          if (!this.deps.isRefusal(err)) throw err;
        }
      }
    };
    const waiting = opts.key && !opts.signal ? this.shared.get(opts.key) : undefined;
    if (waiting) return waiting as Promise<T>;
    try {
      return await ask();
    } catch (err) {
      if (!this.deps.isRefusal(err)) throw err;
    }
    if (!opts.key || opts.signal) return again();
    const other = this.shared.get(opts.key);
    if (other) return other as Promise<T>;
    const mine = again().finally(() => this.shared.delete(opts.key!));
    this.shared.set(opts.key, mine);
    return mine;
  }

  private until(signal?: AbortSignal | null): Promise<void> {
    if (!signal) return this.whenOpen();
    return new Promise((resolve, reject) => {
      const stop = () => reject(new DOMException("aborted", "AbortError"));
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      void this.whenOpen().then(() => {
        signal.removeEventListener("abort", stop);
        resolve();
      });
    });
  }
}
