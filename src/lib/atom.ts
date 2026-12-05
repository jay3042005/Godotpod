import { useSyncExternalStore } from "react";

/** Module-level state that survives screen unmounts (long tasks keep reporting). */
export interface Atom<T> {
  get: () => T;
  set: (next: T | ((prev: T) => T)) => void;
  subscribe: (fn: () => void) => () => void;
}

export function atom<T>(initial: T): Atom<T> {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set: (next) => {
      value = typeof next === "function" ? (next as (p: T) => T)(value) : next;
      subs.forEach((f) => f());
    },
    subscribe: (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}

export function useAtom<T>(a: Atom<T>): [T, Atom<T>["set"]] {
  return [useSyncExternalStore(a.subscribe, a.get), a.set];
}
