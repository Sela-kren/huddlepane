/**
 * Development-only transport backed by `MockBackend`. Loaded lazily by
 * `api.ts` when the app runs in a plain browser.
 */
import type { Transport } from '../api';
import { MockBackend, resetMockStorage, type MockChannel, type MockOptions } from './backend';

export function createMockTransport(options?: MockOptions): Transport {
  const inBrowser = typeof window !== 'undefined';
  if (inBrowser && new URLSearchParams(window.location.search).has('mock-reset')) {
    resetMockStorage();
  }
  const backend = new MockBackend(
    options ?? { persist: inBrowser, latency: inBrowser ? 40 : 0, activity: inBrowser },
  );
  if (inBrowser) {
    console.info('[HuddlePane] Running with the in-browser mock backend.');
  }
  return {
    invoke: async <T>(cmd: string, args?: Record<string, unknown>) =>
      (await backend.handle(cmd, args)) as T,
    listen: async <T>(event: string, cb: (payload: T) => void) =>
      backend.listen(event, (payload) => cb(payload as T)),
    channel: (onmessage): MockChannel => ({ onmessage }),
  };
}
