/**
 * PUCHU Settings Store — persistent user preferences (V2).
 *
 * Establishes the persistence pattern for PUCHU: settings are mirrored to
 * localStorage (instant local read) AND synced to the backend (settings.json)
 * so auto-start / wake-word preferences survive across browsers and the
 * Python desktop agent can read them too.
 *
 * Pattern follows the existing codebase conventions: plain state + ref mirrors.
 * No Context/Zustand — this is deliberately lightweight to match audio.ts/memoryTypes.ts.
 */

export interface PuchuSettings {
  /** Launch PUCHU (backends + browser tab) silently on Windows login. */
  autoStart: boolean;
  /** Enable the always-listening wake-word detector. */
  wakeWordEnabled: boolean;
  /** Phrase that activates PUCHU (case-insensitive substring match). */
  wakePhrase: string;
  /** Preferred microphone device id ("" = system default). */
  micDeviceId: string;
  /** Wake-word sensitivity: 0 (strict) .. 100 (loose). Affects debounce window. */
  sensitivity: number;
  /** Master toggle for UI animations. */
  animations: boolean;
}

export const DEFAULT_SETTINGS: PuchuSettings = {
  autoStart: false,
  wakeWordEnabled: false,
  wakePhrase: "hey puchu",
  micDeviceId: "",
  sensitivity: 60,
  animations: true,
};

const STORAGE_KEY = "puchu.settings.v2";
const LEGACY_STORAGE_KEY = "debabrata.settings.v2";

/** Settings keys that the browser should never persist (security). */
const NEVER_PERSIST: ReadonlySet<keyof PuchuSettings> = new Set([]);

/**
 * Load settings from localStorage, merged over defaults so new keys always
 * have a sane value even when an older payload is present.
 */
export function loadSettings(): PuchuSettings {
  if (typeof window === "undefined") return { ...DEFAULT_SETTINGS };
  try {
    // Settings saved before the rename live under the old key; read them once.
    const raw =
      window.localStorage.getItem(STORAGE_KEY) ??
      window.localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<PuchuSettings>;
    // The assistant was renamed to PUCHU: move saved wake phrases that were
    // still the old assistant name over to the new default.
    const oldPhrase = (parsed.wakePhrase || "").trim().toLowerCase();
    if (oldPhrase === "debabrata" || oldPhrase === "hey debabrata") {
      parsed.wakePhrase = DEFAULT_SETTINGS.wakePhrase;
    }
    return { ...DEFAULT_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/**
 * Persist a full or partial settings update to localStorage.
 * Returns the fully merged settings object.
 */
export function saveSettings(patch: Partial<PuchuSettings>): PuchuSettings {
  const current = loadSettings();
  const next: PuchuSettings = { ...current, ...patch };
  if (typeof window !== "undefined") {
    try {
      // Strip any sensitive keys before writing to localStorage.
      const safe: Record<string, unknown> = {};
      (Object.keys(next) as (keyof PuchuSettings)[]).forEach((k) => {
        if (!NEVER_PERSIST.has(k)) safe[k] = next[k];
      });
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(safe));
    } catch {
      /* localStorage may be unavailable (private mode) — fail silently. */
    }
  }
  // Best-effort sync to backend so the Python agent can read auto-start state.
  void syncSettingsToBackend(next).catch(() => {});
  return next;
}

/** Push settings to the backend (server.ts persists to settings.json). */
async function syncSettingsToBackend(settings: PuchuSettings): Promise<void> {
  try {
    await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(settings),
    });
  } catch {
    /* Backend may be briefly unavailable during boot — non-fatal. */
  }
}
