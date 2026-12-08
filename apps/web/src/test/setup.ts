class MemoryStorage implements Storage {
  private store = new Map<string, string>();

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.has(key) ? (this.store.get(key) ?? null) : null;
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
}

function ensureStorage(name: "localStorage" | "sessionStorage") {
  let existing: Storage | undefined;
  try {
    existing = window[name];
  } catch {
    existing = undefined;
  }
  if (existing && typeof existing.getItem === "function" && typeof existing.clear === "function") {
    return;
  }
  const polyfill = new MemoryStorage();
  Object.defineProperty(window, name, {
    value: polyfill,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, name, {
    value: polyfill,
    configurable: true,
    writable: true,
  });
}

ensureStorage("localStorage");
ensureStorage("sessionStorage");
