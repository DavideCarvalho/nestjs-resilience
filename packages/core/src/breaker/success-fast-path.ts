/** What a store last learned about one circuit. */
interface LocalHealth {
  /** The newest applied read saw a clean closed circuit, and no failure was recorded since. */
  clean: boolean;
  /** Sequence number of the newest read whose reply was applied. */
  seen: number;
  /** Bumped before every failure is sent, so a read already in flight cannot mark it clean. */
  failures: number;
}

/**
 * Tells a store when a success would change nothing: its latest `admit` read saw a clean circuit
 * and it has not sent a failure for the key since. Keeps one small entry per key, with no eviction.
 */
export class SuccessFastPath {
  private readonly health = new Map<string, LocalHealth>();
  private seq = 0;

  /** Call before reading a circuit; pass what the read saw to the returned function. */
  startRead(key: string): (clean: boolean) => void {
    const h = this.local(key);
    const seq = ++this.seq;
    const failuresAtSend = h.failures;
    return (clean) => {
      if (seq > h.seen && h.failures === failuresAtSend) {
        h.seen = seq;
        h.clean = clean;
      }
    };
  }

  /** Call before sending a failure. */
  failing(key: string): void {
    const h = this.local(key);
    h.failures++;
    h.clean = false;
  }

  canSkipSuccess(key: string): boolean {
    return this.health.get(key)?.clean === true;
  }

  private local(key: string): LocalHealth {
    let h = this.health.get(key);
    if (!h) {
      h = { clean: false, seen: 0, failures: 0 };
      this.health.set(key, h);
    }
    return h;
  }
}
