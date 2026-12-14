import { publisher } from './expanded.js';
import { collectExtras } from './extras.js';
import { identity, render } from './render.js';
import { readSettings } from './settings.js';

const expanded = publisher();
process.once('exit', expanded.close);
export async function dashboard(snapshot: unknown) {
  const prefs = readSettings();
  const { id, cwd } = identity(snapshot);
  const extras = id ? await collectExtras(id, cwd, true) : {};
  const now = Date.now();
  expanded.publish(id, extras.link?.name, render(snapshot, extras, { ...prefs, layout: 'detailed' }, now));
  return render(snapshot, extras, prefs, now, true);
}
