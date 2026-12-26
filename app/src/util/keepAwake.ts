// The screen stays on while the app works or plays: a tablet or a phone that goes to sleep stops the
// computation, and a musician reading the chart has no hand free to wake it.
// The browser drops the lock whenever the page is hidden: it is asked again when the page comes back.

interface Lock {
  release(): Promise<void>;
}
interface WakeLockNavigator {
  wakeLock?: { request(type: 'screen'): Promise<Lock> };
}

export interface AwakeDeps {
  nav: WakeLockNavigator;
  doc: Pick<Document, 'visibilityState' | 'addEventListener'>;
}

/** Returns `set(on)`: whether the screen must stay on. Does nothing where the browser does not offer it. */
export function createAwake({ nav, doc }: AwakeDeps): (on: boolean) => void {
  let wanted = false;
  let lock: Lock | null = null;
  let asking = false;
  const apply = async () => {
    if (asking || !nav.wakeLock) return;
    if (!wanted) {
      const old = lock;
      lock = null;
      await old?.release().catch(() => {});
      return;
    }
    if (lock || doc.visibilityState !== 'visible') return;
    asking = true;
    try {
      lock = await nav.wakeLock.request('screen');
    } catch {
      lock = null; // refused (battery saver): the computation goes on, it can resume
    } finally {
      asking = false;
    }
    if (!wanted) void apply();
  };
  doc.addEventListener('visibilitychange', () => {
    lock = null; // dropped by the browser with the page
    void apply();
  });
  return (on) => {
    if (on === wanted) return;
    wanted = on;
    void apply();
  };
}
