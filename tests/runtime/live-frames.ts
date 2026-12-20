// Test helper shared by the runtime and runtime-operator dashboard tests.

/** Accepts the client end of a dashboard socket and queues its frames, so a test can await them in order. */
export function frames(res: Response) {
  const ws = res.webSocket;
  if (!ws) throw new Error(`expected a WebSocket, got HTTP ${res.status}`);
  const queue: any[] = [];
  const waiters: ((f: any) => void)[] = [];
  let closeCode: number | undefined;
  const closeWaiters: ((code: number) => void)[] = [];
  ws.addEventListener("message", (e) => {
    const frame = JSON.parse(e.data as string);
    const w = waiters.shift();
    if (w) w(frame);
    else queue.push(frame);
  });
  ws.addEventListener("close", (e) => {
    closeCode = e.code;
    closeWaiters.splice(0).forEach((w) => w(e.code));
  });
  ws.accept();

  function next(timeoutMs = 2000): Promise<any> {
    if (queue.length) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no frame within timeout")), timeoutMs);
      waiters.push((f) => { clearTimeout(t); resolve(f); });
    });
  }
  /** Waits for the first frame matching pred, skipping others. */
  async function until(pred: (f: any) => boolean): Promise<any> {
    for (;;) {
      const f = await next();
      if (pred(f)) return f;
    }
  }
  /** Resolves with the close code the server sent. */
  function closed(timeoutMs = 2000): Promise<number> {
    if (closeCode !== undefined) return Promise.resolve(closeCode);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("socket not closed within timeout")), timeoutMs);
      closeWaiters.push((code) => { clearTimeout(t); resolve(code); });
    });
  }
  return { ws, next, until, closed, pending: () => queue.length };
}

/** Base64url without padding, as the dashboard page encodes tokens. */
export const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
