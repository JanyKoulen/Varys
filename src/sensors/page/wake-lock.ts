function releaseQuietly(lock: WakeLockSentinel): void {
  // Fails only if the browser already released it, which is the outcome we want.
  lock.release().catch(() => undefined);
}

export interface ScreenLock {
  readonly supported: boolean;
  release(): void;
}

/**
 * Keeps the screen on while streaming. The browser drops the lock whenever the page is
 * hidden, so it is requested again each time the page becomes visible.
 */
export function keepScreenAwake(onError: (message: string) => void): ScreenLock {
  if (!("wakeLock" in navigator)) return { supported: false, release() {} };
  let sentinel: WakeLockSentinel | undefined;
  let released = false;

  const request = () => {
    if (released || document.visibilityState !== "visible") return;
    navigator.wakeLock.request("screen").then(
      (lock) => {
        if (released) {
          releaseQuietly(lock);
          return;
        }
        sentinel = lock;
      },
      (error: unknown) => {
        onError(`Could not keep the screen on: ${error instanceof Error ? error.message : error}`);
      },
    );
  };
  document.addEventListener("visibilitychange", request);
  request();

  return {
    supported: true,
    release() {
      released = true;
      document.removeEventListener("visibilitychange", request);
      if (sentinel !== undefined) releaseQuietly(sentinel);
      sentinel = undefined;
    },
  };
}
