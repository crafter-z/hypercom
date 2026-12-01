import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const WINDOWS_COMMON_CONTROLS_V6_MANIFEST = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity
        type="win32"
        name="Microsoft.Windows.Common-Controls"
        version="6.0.0.0"
        processorArchitecture="*"
        publicKeyToken="6595b64144ccf1df"
        language="*"
      />
    </dependentAssembly>
  </dependency>
</assembly>
`;

/** `cargo test --lib` does not receive tauri-build's bin resource manifest, so
 * Windows loader fails with 0xc0000139 on TaskDialogIndirect unless an external
 * side-by-side manifest enables Common Controls v6 next to the test binary.
 */
export function ensureWindowsTestManifest(exePath) {
  if (!exePath || !fs.existsSync(exePath)) return false;
  const manifestPath = `${exePath}.manifest`;
  const existing = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8') : null;
  if (existing === WINDOWS_COMMON_CONTROLS_V6_MANIFEST) return false;
  fs.writeFileSync(manifestPath, WINDOWS_COMMON_CONTROLS_V6_MANIFEST, 'utf8');
  const now = new Date();
  fs.utimesSync(exePath, now, now);
  return true;
}

function prepareWindowsLibTestManifests(manifestPath, args, cargoEnv) {
  const sepIndex = args.indexOf('--');
  const cargoArgs = sepIndex === -1 ? args : args.slice(0, sepIndex);
  const probe = spawnSync('cargo', [
    'test', '--manifest-path', manifestPath, '--lib', '--no-run', '--message-format=json', ...cargoArgs,
  ], {
    cwd: projectRoot,
    env: cargoEnv,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (probe.error || probe.status !== 0 || !probe.stdout) return;
  for (const line of probe.stdout.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.reason === 'compiler-artifact' && msg.profile?.test && msg.executable) {
        ensureWindowsTestManifest(msg.executable);
      }
    } catch {
      // Ignore non-JSON lines if Cargo emits plain text diagnostics.
    }
  }
}

function removeOwnedTemp(directory, cacheRoot) {
  // Only remove the unique directory this invocation created, never a computed
  // parent or a replacement link. The cache root is canonical before creation.
  if (path.dirname(directory) !== cacheRoot || !path.basename(directory).startsWith('rust-tests-')) {
    throw new Error(`Refusing to clean an unexpected test directory: ${directory}`);
  }
  const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!entry) return;
  if (!entry.isDirectory() || entry.isSymbolicLink() || fs.realpathSync(directory) !== directory) {
    throw new Error(`Refusing to clean a replaced test directory: ${directory}`);
  }
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
}

/** Keep fixtures local to the test run, without changing the caller's environment.
 * Windows executables built in a Low Mandatory Level workspace inherit that level
 * (see tauri.mjs), so they cannot write to the ordinary system %TEMP% directory.
 * A private workspace directory also isolates fixed fixture names across runners.
 */
export function runRustTests(args = [], { env = process.env, launch = spawnSync } = {}) {
  const cachePath = path.join(projectRoot, '.npm-cache');
  fs.mkdirSync(cachePath, { recursive: true });
  const cacheRoot = fs.realpathSync(cachePath);
  const directory = fs.mkdtempSync(path.join(cacheRoot, 'rust-tests-'));
  console.log(`[test:rust] Temporary fixtures: ${directory}`);
  const manifestPath = path.join(projectRoot, 'src-tauri', 'Cargo.toml');
  const cargoEnv = { ...env, TEMP: directory, TMP: directory, TMPDIR: directory };
  try {
    if (process.platform === 'win32' && launch === spawnSync) {
      prepareWindowsLibTestManifests(manifestPath, args, cargoEnv);
    }
    const result = launch('cargo', [
      'test', '--manifest-path', manifestPath, '--lib', ...args,
    ], {
      cwd: projectRoot,
      env: cargoEnv,
      // Inherit streams: no shell expansion or captured child-process pipes.
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    return result.status ?? 1;
  } finally {
    removeOwnedTemp(directory, cacheRoot);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runRustTests(process.argv.slice(2));
  } catch (error) {
    console.error(`[test:rust] ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
