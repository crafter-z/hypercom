import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { chmodSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));

function cargoTargetDir(root) {
  if (process.env.CARGO_TARGET_DIR) {
    return isAbsolute(process.env.CARGO_TARGET_DIR)
      ? process.env.CARGO_TARGET_DIR
      : resolve(root, process.env.CARGO_TARGET_DIR);
  }

  // The repository can be marked Low integrity on Windows. Build artifacts
  // created there inherit that label, which breaks MSVC custom build scripts
  // such as ring's C compilation. Keep local Windows artifacts in a
  // normal-integrity path, matching scripts/tauri.mjs. CI keeps the
  // repository-local layout because release tooling expects Cargo's default
  // target tree there.
  if (process.platform === 'win32' && process.env.GITHUB_ACTIONS !== 'true') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'HyperComBuild', 'target');
  }

  return join(root, 'src-tauri', 'hypercomctl', 'target');
}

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

export function cliBuildPaths(root, target, { debug = false, useTargetFlag = true } = {}) {
  const manifest = join(root, 'src-tauri', 'hypercomctl', 'Cargo.toml');
  const targetDir = cargoTargetDir(root);
  const profile = debug ? 'debug' : 'release';
  const executable = useTargetFlag
    ? join(targetDir, target, profile, executableName(target))
    : join(targetDir, profile, executableName(target));
  return { manifest, targetDir, executable };
}

export function buildCliBinary(root, target, { debug = false, locked = true, useTargetFlag = true } = {}) {
  const { manifest, targetDir, executable } = cliBuildPaths(root, target, { debug, useTargetFlag });
  const args = ['build'];
  if (locked) args.push('--locked');
  if (!debug) args.push('--release');
  args.push('--manifest-path', manifest, '--target-dir', targetDir);
  if (useTargetFlag) args.push('--target', target);

  const result = spawnSync('cargo', args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`cargo build for hypercomctl failed (${result.status ?? result.signal})`);
  }
  return executable;
}

export function prepareCliSidecar(root = defaultRoot, options = {}) {
  const debug = options.debug ?? (process.env.TAURI_ENV_DEBUG === 'true');
  const locked = options.locked ?? (!debug || process.env.CI === 'true');
  const host = hostTriple(root);
  const target = options.target || process.env.TAURI_ENV_TARGET_TRIPLE || host;
  const executable = buildCliBinary(root, target, { debug, locked, useTargetFlag: target !== host });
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
