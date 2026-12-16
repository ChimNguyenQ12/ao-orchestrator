#!/usr/bin/env node
// Ensure npm dependencies are installed before starting.
// Runs as a prestart/premcp hook so `npm start` works on a fresh clone.

import { existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (!existsSync(path.join(root, 'node_modules', 'ws'))) {
  console.log('[ao] Dependencies missing – running npm install …');
  execSync('npm install --no-audit --no-fund', { cwd: root, stdio: 'inherit' });
}

// Skills are downloaded by `ao ui` on its first start (src/skill-library.js), for clones and npm installs alike.
