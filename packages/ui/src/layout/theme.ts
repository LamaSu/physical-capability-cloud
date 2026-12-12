import { useSyncExternalStore } from "react";

export type ThemeChoice = "system" | "light" | "dark";
export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "pcc.theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

export function readStoredTheme(storage?: Pick<Storage, "getItem"> | null): ThemeChoice {
  try {
    storage = storage === undefined ? globalThis.localStorage : storage;
    const value = storage?.getItem(THEME_STORAGE_KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

export function storeTheme(
  choice: ThemeChoice,
  storage?: Pick<Storage, "setItem" | "removeItem"> | null,
): void {
  try {
    storage = storage === undefined ? globalThis.localStorage : storage;
    if (!storage) return;
    if (choice === "system") {
      storage.removeItem(THEME_STORAGE_KEY);
    } else {
      storage.setItem(THEME_STORAGE_KEY, choice);
    }
  } catch {
    // Storage can be unavailable.
  }
}

export function systemPrefersDark(
  win: Pick<Window, "matchMedia"> | null = typeof window === "undefined" ? null : window,
): boolean {
  try {
    return win?.matchMedia?.(DARK_QUERY).matches === true;
  } catch {
    return false;
  }
}

export function resolveTheme(choice: ThemeChoice, prefersDark: boolean): Theme {
  return choice === "system" ? (prefersDark ? "dark" : "light") : choice;
}

const listeners = new Set<() => void>();
let removeEvents: (() => void) | undefined;

function notify(): void {
  for (const listener of listeners) listener();
}

export function applyTheme(choice: ThemeChoice, root?: HTMLElement | null): void {
  root = root === undefined
    ? (typeof document === "undefined" ? null : document.documentElement)
    : root;
  if (root) {
    if (choice === "system") {
      root.removeAttribute("data-theme");
    } else {
      root.setAttribute("data-theme", choice);
    }
  }
  notify();
}

function onStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
  applyTheme(readStoredTheme());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") {
    let media: MediaQueryList | undefined;
    try {
      if (typeof window.matchMedia === "function") {
        media = window.matchMedia(DARK_QUERY);
        media.addEventListener("change", notify);
      }
    } catch {
      media = undefined;
    }
    window.addEventListener("storage", onStorage);
    removeEvents = () => {
      media?.removeEventListener("change", notify);
      window.removeEventListener("storage", onStorage);
    };
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      removeEvents?.();
      removeEvents = undefined;
    }
  };
}

function getSnapshot(): string {
  const value = typeof document === "undefined"
    ? null
    : document.documentElement.getAttribute("data-theme");
  const choice: ThemeChoice = value === "light" || value === "dark" ? value : "system";
  return `${choice}:${resolveTheme(choice, systemPrefersDark())}`;
}

function getServerSnapshot(): string {
  return "system:light";
}

function setChoice(choice: ThemeChoice): void {
  storeTheme(choice);
  applyTheme(choice);
}

export function useTheme(): { choice: ThemeChoice; theme: Theme; setChoice: typeof setChoice } {
  const [choice, theme] = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
    .split(":") as [ThemeChoice, Theme];
  return { choice, theme, setChoice };
}
