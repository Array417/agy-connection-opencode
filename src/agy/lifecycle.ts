import { AgyHost, type AgyOptions } from "./host.js";

// A plugin reload may re-evaluate this module in the same JS realm.
type Entry = { host: AgyHost; owners: number; timer?: NodeJS.Timeout };
const key = Symbol.for(`opencode-antigravity-acp:v1:${new URL(".", import.meta.url)}`);
const registry: Map<string, Entry> = ((globalThis as any)[key] ??= new Map());

export function attach(directory: string, options: AgyOptions) {
  const id = JSON.stringify([directory, options]);
  let entry = registry.get(id);
  if (!entry) {
    entry = { host: new AgyHost(options), owners: 0 };
    registry.set(id, entry);
  }
  const current = entry;
  clearTimeout(current.timer);
  current.owners++;
  let released = false;
  return {
    host: current.host,
    async release() {
      if (released) return;
      released = true;
      if (--current.owners) return;
      const stop = () => {
        registry.delete(id);
        return current.host.shutdown();
      };
      if (current.host.busy || !current.host.sessions.size) return stop();
      current.timer = setTimeout(() => void stop().catch(console.warn), 3000);
      current.timer.unref();
    },
  };
}
