// Pure parsing/formatting helpers shared by server.ts and app.tsx (no zod, so the
// frontend bundle stays small).

/** `Oasis_Puck_v2.gcode.3mf` / `/data/oasis_puck_v2.3mf` → `oasis_puck_v2`. */
export function normalizeFile(name: string | null | undefined): string | null {
  if (name === null || name === undefined) return null;
  const base = name.trim().split(/[\\/]/).pop() ?? "";
  const stem = base.replace(/\.gcode\.3mf$/i, "").replace(/\.(3mf|gcode)$/i, "");
  return stem === "" ? null : stem.toLowerCase();
}

/** Parse `2h40m`, `2h 40m`, `160m`, `160`, `1:30`, `34 min`, `1.5h` into minutes. */
export function parseMinutes(input: string): number | null {
  const text = input.trim().toLowerCase();
  if (text === "") return null;
  const clock = /^(\d+):(\d{1,2})$/.exec(text);
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text));
  const re = /(\d+(?:\.\d+)?)\s*(h|hr|hrs|hours?|m|min|mins|minutes?|s|sec|secs|seconds?)(?![a-z])/g;
  let total = 0;
  let matched = "";
  for (const m of text.matchAll(re)) {
    const n = Number(m[1]);
    const unit = m[2]!;
    total += unit.startsWith("h") ? n * 60 : unit.startsWith("s") ? n / 60 : n;
    matched += m[0];
  }
  if (matched.replace(/\s/g, "") !== text.replace(/\s/g, "")) return null;
  return Math.round(total);
}

/** Parse `144`, `144g`, `144.5 g` into grams. */
export function parseGrams(input: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(g|grams?)?\s*$/i.exec(input);
  return m ? Number(m[1]) : null;
}

/** Normalize `a4` / `A4` / `ext` / `external`; reject anything else. */
export function parseSlot(input: string): string | null {
  const text = input.trim();
  if (/^(ext|external|vt|spool)$/i.test(text)) return "ext";
  const m = /^([a-d])([1-4])$/i.exec(text);
  return m ? `${m[1]!.toUpperCase()}${m[2]}` : null;
}

/** `A4` → { unit: "0", tray: "3" } (the printer's 0-based ids). */
export function slotToTray(slot: string | null): { unit: string; tray: string } | null {
  if (slot === null) return null;
  const m = /^([A-D])([1-4])$/.exec(slot);
  if (!m) return null;
  return { unit: String(m[1]!.charCodeAt(0) - 65), tray: String(Number(m[2]) - 1) };
}

/** `tray_now` "3" → "A4"; 254/255 = external spool / none. */
export function trayNowToSlot(trayNow: string | number | null | undefined): string | null {
  if (trayNow === null || trayNow === undefined) return null;
  const n = Number(trayNow);
  if (!Number.isInteger(n) || n < 0) return null;
  if (n === 254) return "ext";
  if (n >= 16) return null;
  return `${String.fromCharCode(65 + Math.floor(n / 4))}${(n % 4) + 1}`;
}

export function formatMinutes(min: number | null | undefined): string {
  if (min === null || min === undefined || !Number.isFinite(min)) return "—";
  const m = Math.max(0, Math.round(min));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r === 0 ? `${h}h` : `${h}h ${r}m`;
}
