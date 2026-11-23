import { atomWithStorage } from "jotai/utils";

function parseIds(text: string | null, fallback: string[]): string[] {
  try {
    const value: unknown = JSON.parse(text ?? "null");
    return Array.isArray(value) &&
      value.length <= 10_000 &&
      value.every((id) => typeof id === "string" && id.length > 0)
      ? value
      : fallback;
  } catch {
    return fallback;
  }
}

export type RecentsLayout = "grid" | "list";

function parseLayout(text: string | null, fallback: RecentsLayout): RecentsLayout {
  try {
    const value: unknown = JSON.parse(text ?? "null");
    return value === "grid" || value === "list" ? value : fallback;
  } catch {
    return fallback;
  }
}

function localStorageAtom<Value>(
  key: string,
  initialValue: Value,
  parse: (text: string | null, fallback: Value) => Value,
) {
  return atomWithStorage<Value>(
    key,
    initialValue,
    {
      getItem(key, initialValue) {
        try {
          return parse(localStorage.getItem(key), initialValue);
        } catch {
          return initialValue;
        }
      },
      setItem(key, value) {
        try {
          localStorage.setItem(key, JSON.stringify(value));
        } catch {}
      },
      removeItem(key) {
        try {
          localStorage.removeItem(key);
        } catch {}
      },
      subscribe(key, callback, initialValue) {
        const listener = (event: StorageEvent) => {
          if (
            event.storageArea === localStorage &&
            (event.key === key || event.key === null)
          )
            callback(parse(event.newValue, initialValue));
        };
        window.addEventListener("storage", listener);
        return () => window.removeEventListener("storage", listener);
      },
    },
    { getOnInit: true },
  );
}

export const collapsedThreadIdsAtom = localStorageAtom<string[]>(
  "bb.mobileRecents.collapsedThreads",
  [],
  parseIds,
);

export const expandedGridThreadIdsAtom = localStorageAtom<string[]>(
  "bb.recents.grid.expandedThreads",
  [],
  parseIds,
);

export const recentsLayoutAtom = localStorageAtom<RecentsLayout>(
  "bb.recents.layout",
  "grid",
  parseLayout,
);
