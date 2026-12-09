/**
 * Process-wide state. Every entry point (`apilens-js-sdk`, `/express`,
 * `/fastify`, ...) is bundled on its own, so module-level state would exist
 * once per entry point: `captureException` or `logger` imported from the main
 * entry would not see the client or the request an adapter set up. State that
 * must be one per process lives on `globalThis` under a `Symbol.for` key.
 */
export function shared<T>(name: string, init: () => T): T {
  const store = globalThis as unknown as Record<symbol, unknown>;
  const key = Symbol.for(`apilens.${name}`);
  if (!(key in store)) {
    store[key] = init();
  }
  return store[key] as T;
}
