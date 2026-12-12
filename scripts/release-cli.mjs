import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildCliBinary, cliBuildPaths, syncCliSidecar } from './prepare-cli-sidecar.mjs';

const targets = {
  'windows-x86_64': 'x86_64-pc-windows-msvc',
  'linux-x86_64': 'x86_64-unknown-linux-gnu',
  'darwin-aarch64': 'aarch64-apple-darwin',
  'darwin-x86_64': 'x86_64-apple-darwin',
};

export function cliAssetName(version, platform) {
  targetFor(platform);
  return `hypercomctl-${version}-${platform}${platform === 'windows-x86_64' ? '.exe' : ''}`;
}

// The desktop matrix already selects the correct macOS architecture. Reuse it
// without changing the matrix job names used by preview recovery.
export function cliPlatform(os, desktopArgs) {
  if (os === 'win32' && ['', '--bundles nsis'].includes(desktopArgs)) return 'windows-x86_64';
  if (os === 'linux' && desktopArgs === '') return 'linux-x86_64';
  if (os === 'darwin') {
    if (desktopArgs === '--target aarch64-apple-darwin') return 'darwin-aarch64';
    if (desktopArgs === '--target x86_64-apple-darwin') return 'darwin-x86_64';
  }
  throw new Error(`No CLI target for ${os} with desktop build args ${JSON.stringify(desktopArgs)}`);
}

function targetFor(platform) {
  if (!Object.hasOwn(targets, platform)) throw new Error(`Unsupported CLI platform: ${platform}`);
  return targets[platform];
}

function run(program, args, cwd) {
  const result = spawnSync(program, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${program} failed (${result.status ?? result.signal})`);
}

export function buildReleaseCli(root, platform) {
  const target = targetFor(platform);
  const executable = buildCliBinary(root, target);
  if (platform === 'darwin-aarch64' ? process.arch === 'arm64' : process.arch === 'x64') {
    run(executable, ['--version'], root);
  }
  syncCliSidecar(root, target, executable);
}

export async function signReleaseCli(root, directory, version, platform) {
  const name = cliAssetName(version, platform);
  const target = targetFor(platform);
  // The subsequent desktop build may regenerate the staged sidecar. Sign the Cargo release output.
  const { executable } = cliBuildPaths(root, target);
  await mkdir(directory, { recursive: true });
  const path = join(directory, name);
  await copyFile(executable, path);
  // Use the lockfile-pinned Tauri CLI, not a globally installed signer.
  run(process.execPath, [join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'), 'signer', 'sign', '--app-version', version, path], root);
  return { name, path, signature: await readFile(`${path}.sig`) };
}
