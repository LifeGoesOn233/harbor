import { lazy, type ComponentType, type LazyExoticComponent } from "react";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface RetryableLazy<T extends ComponentType<any>> {
  getComponent: (attemptKey?: string | number) => LazyExoticComponent<T>;
}

/**
 * Wraps `React.lazy` with retryable attempt keys while caching permanently once resolved.
 * Failed loads remain stable for the active `attemptKey` so React 19 ErrorBoundaries always catch,
 * and recover cleanly whenever `attemptKey` changes (Retry button or fresh mount/reopen).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createRetryableLazy<T extends ComponentType<any>>(
  loader: () => Promise<{ default: T }>,
): RetryableLazy<T> {
  let resolved = false;
  let cachedKey: string | number | null = null;
  let cachedComponent: LazyExoticComponent<T> | null = null;

  const getComponent = (attemptKey: string | number = 0): LazyExoticComponent<T> => {
    if (resolved && cachedComponent) {
      return cachedComponent;
    }
    if (!cachedComponent || cachedKey !== attemptKey) {
      cachedKey = attemptKey;
      cachedComponent = lazy(() =>
        loader().then((mod) => {
          resolved = true;
          return mod;
        }),
      );
    }
    return cachedComponent;
  };

  return { getComponent };
}
