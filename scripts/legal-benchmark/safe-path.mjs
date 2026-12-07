// Child processes here run with `cwd` set to a repo or project folder. An
// empty PATH entry, `.`, `bin` or `./bin` is looked up from that folder, so a
// planted `git`, `tar`, `node` or `npm` there could run in place of the real
// one. Keep only absolute folders with no `..` component and no `:`, NUL, CR
// or LF, first-seen order, no repeats, as Swift's PiEnvironment.isSafePathEntry
// and the `.pi/runtime/pi` launcher do. `/opt/foo..bar/bin` is kept: only a
// whole `..` component is dropped.
const fallback = '/usr/bin:/bin';

export const isSafePathEntry = (entry) => entry.startsWith('/')
  && !/[:\0\r\n]/u.test(entry)
  && !entry.split('/').includes('..');

export function sanitizePath(value) {
  const kept = [...new Set(String(value ?? '').split(':').filter(isSafePathEntry))];
  return kept.length ? kept.join(':') : fallback;
}

// The given environment with PATH filtered; every other variable is kept.
export const withSafePath = (env = process.env) => ({ ...env, PATH: sanitizePath(env.PATH) });
