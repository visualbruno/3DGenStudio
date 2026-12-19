// Guards both packaging allowlists against a missing backend module.
//
//   node tools/check-packaged-modules.mjs
//
// server.js imports its modules statically, so any module left out of an
// allowlist kills the packaged backend at startup with ERR_MODULE_NOT_FOUND —
// the Docker container never becomes healthy, and the desktop app crashes on
// the splash screen. That has now happened three times (gateway.js and
// dataStore.js in the image, then all five new modules in the Electron build).
//
// Two things make it easy to miss:
//   * uploadQueue.js is reached only via dataStore.js, so checking server.js's
//     own import list is not enough — this walks the graph transitively.
//   * the two allowlists are in different files with different syntax, and
//     adding a module to one is no reminder to add it to the other.
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(path.join(repoRoot, file), 'utf8');

// Walk every local module reachable from the backend entry point.
function collectModules(entry) {
  const visited = new Set();
  const pending = [entry];

  while (pending.length) {
    const file = pending.shift();
    if (visited.has(file)) continue;
    const absolute = path.join(repoRoot, file);
    if (!existsSync(absolute)) continue;
    visited.add(file);

    const source = readFileSync(absolute, 'utf8');
    const dir = path.dirname(file);
    // Static imports, and dynamic ones too: db/index.js reaches its drivers only
    // through `await import('./postgres.js')`, so a static-only walk would report
    // the database layer as fully accounted for while the driver that actually
    // opens the connection never ships.
    const patterns = [/from '(\.[^']+)'/g, /\bimport\(\s*'(\.[^']+)'\s*\)/g];
    for (const pattern of patterns) {
      for (const match of source.matchAll(pattern)) {
        pending.push(path.join(dir, match[1]).split(path.sep).join('/'));
      }
    }
  }

  return [...visited].filter(file => file !== entry).sort();
}

const modules = collectModules('server.js');

const dockerfile = read('Dockerfile');
const dockerignore = read('.dockerignore');
const electronBuilder = read('electron-builder.yml');

const problems = [];

// Directories that ship only PIECE BY PIECE. src/ is browser code, and only a
// handful of its files the backend imports are packaged, each named on its
// own. A top-level match proves nothing there: any one listed src/ file made
// "src" appear in both allowlists, which is how src/utils/glbTangents.js passed
// this check and then crashed the packaged backend on startup
// (ERR_MODULE_NOT_FOUND). Files under these are checked by their own path.
const PARTIAL_DIRECTORIES = ['src'];

// Every source path a COPY line names (everything but the flags and the
// destination), so a file counts as copied when it, or a directory holding it,
// is one of them.
const dockerSources = new Set(dockerfile.split('\n')
  .map(line => line.trim())
  .filter(line => /^COPY\s/i.test(line) && !/--from=/i.test(line))
  .flatMap(line => line.split(/\s+/).slice(1, -1).filter(token => !token.startsWith('--')))
  .map(token => token.replace(/^\.\//, '').replace(/\/$/, '')));
const electronLines = new Set(electronBuilder.split('\n').map(line => line.trim()));
// The path itself and every directory above it, nearest first.
const selfAndParents = module => module.split('/').map((_, i, parts) => parts.slice(0, parts.length - i).join('/'));

for (const module of modules) {
  // Both allowlists work at the top-level entry: a file, or a directory such
  // as mcp/ that is included wholesale.
  const entry = module.split('/')[0];
  const isDirectory = module.includes('/');

  if (PARTIAL_DIRECTORIES.includes(entry)) {
    const paths = selfAndParents(module);
    if (!paths.some(p => dockerSources.has(p))) {
      problems.push(`${module} — not copied by any COPY line in Dockerfile (add "COPY --chown=node:node ${module} ./${path.posix.dirname(module)}/")`);
    }
    if (!dockerignore.includes(`!${entry}`)) {
      problems.push(`${module} — missing from .dockerignore (add "!${entry}/")`);
    }
    const covered = paths.some((p, i) => (i === 0 ? electronLines.has(`- ${p}`) : electronLines.has(`- ${p}/**/*`) || electronLines.has(`- ${p}/**`)));
    if (!covered) {
      problems.push(`${module} — missing from files: in electron-builder.yml (add "  - ${module}")`);
    }
    continue;
  }

  if (!dockerfile.includes(entry)) {
    problems.push(`${module} — missing from the COPY line in Dockerfile`);
  }
  if (!dockerignore.includes(`!${entry}`)) {
    problems.push(`${module} — missing from .dockerignore (add "!${entry}")`);
  }
  // electron-builder lists plain files by name and directories as "dir/**/*".
  const electronPatterns = [`- ${entry}`, `- ${entry}/**`];
  if (!electronPatterns.some(pattern => electronBuilder.includes(pattern))) {
    problems.push(`${module} — missing from files: in electron-builder.yml (add "  - ${isDirectory ? `${entry}/**/*` : entry}")`);
  }
}

if (problems.length) {
  console.error('Backend modules missing from a packaging allowlist:\n');
  for (const problem of problems) console.error(`  ${problem}`);
  console.error('\nA packaged build will crash at startup with ERR_MODULE_NOT_FOUND.');
  process.exit(1);
}

// THE genstudio CLI (desktop build only; the Docker image has no use for it).
// The launchers in build/bin run resources/app/cli/genstudio.js, so the CLI
// and everything it imports must be in files:, by the same rule as the backend.
const cliProblems = [];
const cliModules = ['cli/genstudio.js', ...collectModules('cli/genstudio.js')];
for (const module of cliModules) {
  const entry = module.split('/')[0];
  if (![`- ${entry}`, `- ${entry}/**`].some(pattern => electronBuilder.includes(pattern))) {
    cliProblems.push(`${module} — missing from files: in electron-builder.yml (add "  - ${module.includes('/') ? `${entry}/**/*` : entry}")`);
  }
}

// The launchers name the app executable, which electron-builder derives from
// config: productName on Windows/macOS, linux.executableName or else
// package.json "name" (lower-cased) on Linux. Renaming any of them without the
// launchers would ship a genstudio command that cannot find its app.
const productName = /^productName:\s*(.+)$/m.exec(electronBuilder)?.[1].trim().replace(/^['"]|['"]$/g, '');
const linuxExecutable = (/^\s+executableName:\s*(.+)$/m.exec(electronBuilder)?.[1].trim()
  ?? JSON.parse(read('package.json')).name).toLowerCase();
const cmdLauncher = read('build/bin/genstudio.cmd');
const shLauncher = read('build/bin/genstudio');
if (!cmdLauncher.includes(`%~dp0..\\..\\${productName}.exe"`)) {
  cliProblems.push(`build/bin/genstudio.cmd — does not run "${productName}.exe" (productName in electron-builder.yml)`);
}
if (!shLauncher.includes(`/../MacOS/${productName}"`)) {
  cliProblems.push(`build/bin/genstudio — does not run "MacOS/${productName}" (productName in electron-builder.yml)`);
}
if (!shLauncher.includes(`"$(dirname "$resources")/${linuxExecutable}"`)) {
  cliProblems.push(`build/bin/genstudio — does not run the Linux executable "${linuxExecutable}" (linux.executableName, or package.json name)`);
}

// build/linux/*.tpl REPLACE electron-builder's stock deb scripts (they add the
// /usr/bin/genstudio link), so each starts with a verbatim copy of the stock
// one. When an electron-builder upgrade changes the stock script, the copy is
// stale: re-copy it and keep the genstudio block at the end.
const stockDir = path.join(repoRoot, 'node_modules', 'app-builder-lib', 'templates', 'linux');
for (const name of ['after-install.tpl', 'after-remove.tpl']) {
  const stockFile = path.join(stockDir, name);
  if (!existsSync(stockFile)) continue; // dependencies not installed
  const stock = readFileSync(stockFile, 'utf8').replace(/\r\n/g, '\n');
  if (!read(`build/linux/${name}`).replace(/\r\n/g, '\n').startsWith(stock)) {
    cliProblems.push(`build/linux/${name} — no longer starts with electron-builder's stock ${name}; copy node_modules/app-builder-lib/templates/linux/${name} over the top of it and keep the genstudio block at the end`);
  }
}

if (cliProblems.length) {
  console.error('The genstudio CLI would not work in a packaged build:\n');
  for (const problem of cliProblems) console.error(`  ${problem}`);
  process.exit(1);
}

// Bundled unix executables must be stored with the execute bit (100755). The
// Linux and macOS builds run on CI from a git checkout, which writes files
// with the mode git records. A 100644 binary ends up non-executable inside the
// read-only AppImage, and spawning it fails with EACCES; that broke Optimize
// and LODs on Linux. On Windows, update the mode with
// `git update-index --chmod=+x <file>`, because the file system cannot. The
// check is skipped where there is no git (e.g. a source tarball).
const UNIX_EXECUTABLES = [
  'tools/meshoptimizer/linux/gltfpack',
  'tools/meshoptimizer/macos/arm/gltfpack',
  // The genstudio launcher: /usr/bin/genstudio and the macOS symlink exec it.
  'build/bin/genstudio',
];
let staged = null;
try {
  staged = execFileSync('git', ['ls-files', '-s', '--', ...UNIX_EXECUTABLES], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
} catch { /* not a git checkout */ }
if (staged !== null) {
  const modes = new Map(staged.trim().split('\n').filter(Boolean).map(line => {
    const [mode, , , file] = line.split(/\s+/);
    return [file, mode];
  }));
  const notExecutable = UNIX_EXECUTABLES.filter(file => modes.get(file) !== '100755');
  if (notExecutable.length) {
    console.error('Bundled unix executables not stored as executable in git:\n');
    for (const file of notExecutable) {
      const fix = modes.has(file) ? `git update-index --chmod=+x ${file}` : `git add --chmod=+x ${file}`;
      console.error(`  ${file} (${modes.get(file) ?? 'not tracked'}) — run: ${fix}`);
    }
    console.error('\nA packaged Linux/macOS build cannot run them (spawn EACCES).');
    process.exit(1);
  }
}

console.log(`All ${modules.length} modules reachable from server.js ship in both the Docker image and the desktop build:`);
for (const module of modules) console.log(`  ${module}`);
