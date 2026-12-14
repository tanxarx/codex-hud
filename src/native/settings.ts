import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const layouts = ['auto', 'compact', 'normal', 'detailed'] as const;
export type Layout = typeof layouts[number];
export interface Settings {
  layout: Layout;
  color: boolean;
  activity: boolean;
}

export const defaultSettings: Readonly<Settings> = Object.freeze({
  layout: 'auto', color: true, activity: true,
});

export function settingsPath(): string {
  return join(resolve(process.env.CODEX_HOME || join(homedir(), '.codex')), 'native-hud.json');
}

export function parseSettings(text: string): Settings {
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some(key => !Object.hasOwn(defaultSettings, key))) {
    throw new Error('Expected a HUD settings object with layout, color and activity.');
  }
  const settings = { ...defaultSettings, ...raw };
  if (!layouts.includes(settings.layout) ||
      typeof settings.color !== 'boolean' || typeof settings.activity !== 'boolean') {
    throw new Error('Use a supported layout and boolean color and activity settings.');
  }
  return settings;
}

// The provider reloads small local preferences on each refresh, including after
// atomic replacements. Unavailable or malformed preferences cannot break Codex.
export function readSettings(): Settings {
  try {
    const path = settingsPath();
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file?.isFile() && file.size <= 4096) return parseSettings(readFileSync(path, 'utf8'));
  } catch { /* Fall through to defaults. The CLI diagnoses invalid settings. */ }
  return { ...defaultSettings };
}
