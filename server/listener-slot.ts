import net from "node:net";

interface Closable {
  close(): unknown;
  /** close() alone keeps open event streams alive, so a phone would stay connected after remote access is turned off. */
  closeAllConnections?(): void;
  on(event: "error", listener: (err: Error) => void): unknown;
}

/**
 * Holds one phone-facing listener (tailscale http or https). It forgets the server when it errors or the address it was
 * opened for changes, so the next periodic check re-opens it instead of leaving a dead socket in place.
 */
export class ListenerSlot<S extends Closable> {
  server: S | null = null;
  private key: string | null = null;

  /** Remember a freshly opened server and drop it again as soon as it reports an error. */
  adopt(server: S, key: string): void {
    this.server = server;
    this.key = key;
    server.on("error", () => {
      if (this.server === server) this.forget();
    });
  }

  /**
   * True when a new server has to be opened for `wantKey` (null = nothing wanted). A server opened for another key
   * (the Tailscale address or name changed) is closed here.
   */
  needsOpen(wantKey: string | null): boolean {
    if (wantKey === null) {
      this.close();
      return false;
    }
    if (this.server && this.key === wantKey) return false;
    this.close();
    return true;
  }

  close(): void {
    const server = this.server;
    this.forget();
    try {
      server?.close();
      server?.closeAllConnections?.();
    } catch {
      // already closed
    }
  }

  private forget(): void {
    this.server = null;
    this.key = null;
  }
}

/** True when something accepts connections on ip:port. A closed or unbound phone listener answers false. */
export function portAccepts(ip: string, port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: ip, port, timeout: timeoutMs });
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    sock.once("timeout", () => done(false));
  });
}
