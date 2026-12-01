import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));

function fallbackHostTriple() {
  const map = {
    'win32:x64': 'x86_64-pc-windows-msvc',
    'win32:arm64': 'aarch64-pc-windows-msvc',
    'darwin:arm64': 'aarch64-apple-darwin',
    'darwin:x64': 'x86_64-apple-darwin',
    'linux:x64': 'x86_64-unknown-linux-gnu',
    'linux:arm64': 'aarch64-unknown-linux-gnu',
  };
  const triple = map[`${process.platform}:${process.arch}`];
  if (!triple) {
    throw new Error(`Unsupported host platform for hypercomctl sidecar: ${process.platform}/${process.arch}`);
  }
  return triple;
}

export function hostTriple(cwd = defaultRoot) {
  const result = spawnSync('rustc', ['-vV'], { cwd, encoding: 'utf8' });
  if (!result.error && result.status === 0) {
    const match = result.stdout.match(/^host:\s*(\S+)\s*$/m);
    if (match) return match[1];
  }
  return fallbackHostTriple();
}

export function resolveTargetTriple(explicitTarget, cwd = defaultRoot) {
  return explicitTarget || process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple(cwd);
}

export function executableName(targetTriple) {
  return targetTriple.includes('windows') ? 'hypercomctl.exe' : 'hypercomctl';
}

export function sidecarBinaryPath(root, targetTriple) {
  return join(root, 'src-tauri', 'binaries', `hypercomctl-${targetTriple}${targetTriple.includes('windows') ? '.exe' : ''}`);
}

export function syncCliSidecar(root, targetTriple, executablePath) {
  const destination = sidecarBinaryPath(root, targetTriple);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(executablePath, destination);
  if (process.platform !== 'win32' && !targetTriple.includes('windows')) {
    chmodSync(destination, 0o755);
  }
  return destination;
}

export function prepareCliSidecar(root = defaultRoot, options = {}) {
  const debug = options.debug ?? (process.env.TAURI_ENV_DEBUG === 'true');
  const locked = options.locked ?? (!debug || process.env.CI === 'true');
  const host = hostTriple(root);
  const target = options.target || process.env.TAURI_ENV_TARGET_TRIPLE || host;
  const crossTarget = target !== host;

  const manifest = join(root, 'src-tauri', 'hypercomctl', 'Cargo.toml');
  const targetDir = join(root, 'src-tauri', 'hypercomctl', 'target');
  const args = ['build'];
  if (locked) args.push('--locked');
  if (!debug) args.push('--release');
  args.push('--manifest-path', manifest, '--target-dir', targetDir);
  if (crossTarget) args.push('--target', target);

  const result = spawnSync('cargo', args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`cargo build for hypercomctl sidecar failed (${result.status ?? result.signal})`);
  }

  const profileDir = debug ? 'debug' : 'release';
  const exe = executableName(target);
  const executable = crossTarget
    ? join(targetDir, target, profileDir, exe)
    : join(targetDir, profileDir, exe);
  return syncCliSidecar(root, target, executable);
}

function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--debug') options.debug = true;
    else if (arg === '--release') options.debug = false;
    else if (arg === '--locked') options.locked = true;
    else if (arg === '--no-locked') options.locked = false;
    else if (arg.startsWith('--target=')) options.target = arg.slice('--target='.length);
    else if (arg === '--target') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value for --target');
      options.target = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const destination = prepareCliSidecar(defaultRoot, parseCliArgs(process.argv.slice(2)));
  console.log(`[prepare-cli-sidecar] Prepared ${destination}`);
}
