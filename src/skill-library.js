// Where skills imported from public repositories live, and their first download.
// A source checkout (git clone) keeps them in ./skills/<source>/ next to the core skills, as before. An npm install
// cannot write into its own package folder (global installs often need admin rights), so it keeps them in
// ~/.agent-orchestrator/skills-library/<source>/. AO_SKILLS_DIR overrides both.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOME_DIR } from './info.js';

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BUNDLED_SKILLS = path.join(PACKAGE_ROOT, 'skills');
const fromSource = fs.existsSync(path.join(PACKAGE_ROOT, '.git'));
export const SKILL_LIBRARY = process.env.AO_SKILLS_DIR ? path.resolve(process.env.AO_SKILLS_DIR) : fromSource ? BUNDLED_SKILLS : path.join(HOME_DIR, 'skills-library');

const hasImported = () => { try { return fs.readdirSync(SKILL_LIBRARY, { withFileTypes: true }).some((e) => e.isDirectory() && e.name !== 'core'); } catch { return false; } };

/** Starts the skill download in the background when none were imported yet. Returns the log path, or '' when nothing started. */
export function ensureSkillLibrary() {
  if (process.env.AO_SKIP_SKILLS || hasImported()) return '';
  const logDir = SKILL_LIBRARY === BUNDLED_SKILLS ? path.join(PACKAGE_ROOT, '.ao') : HOME_DIR;
  const marker = path.join(logDir, 'skills-update.started');
  try {
    // Another start within the last 10 minutes is still downloading: do not start a second copy.
    if (Date.now() - fs.statSync(marker).mtimeMs < 10 * 60_000) return '';
  } catch {}
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(marker, new Date().toISOString());
    const logFile = path.join(logDir, 'skills-update.log'), log = fs.openSync(logFile, 'a');
    const child = spawn(process.execPath, [path.join(PACKAGE_ROOT, 'scripts', 'import-skills.mjs')], {
      cwd: PACKAGE_ROOT, detached: true, stdio: ['ignore', log, log], windowsHide: true, env: { ...process.env, AO_SKILLS_DIR: SKILL_LIBRARY },
    });
    child.unref();
    return logFile;
  } catch { return ''; }
}
