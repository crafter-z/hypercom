import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { syncCliSidecar } from './prepare-cli-sidecar.mjs';

const targets = {
  'windows-x86_64': 'x86_64-pc-windows-msvc',
  'linux-x86_64': 'x86_64-unknown-linux-gnu',
  'darwin-aarch64': 'aarch64-apple-darwin',
  'darwin-x86_64': 'x86_64-apple-darwin',
};

export function cliAssetName(version, platform) {
  if (!Object.hasOwn(targets, platform)) throw new Error(`Unsupported CLI platform: ${platform}`);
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

function run(program, args, cwd) {
  const result = spawnSync(program, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${program} failed (${result.status ?? result.signal})`);
}

function buildPaths(root, platform) {
  const manifest = join(root, 'src-tauri', 'hypercomctl', 'Cargo.toml');
  const targetDir = join(root, 'src-tauri', 'hypercomctl', 'target');
  const target = targets[platform];
  const exe = platform === 'windows-x86_64' ? 'hypercomctl.exe' : 'hypercomctl';
  return { manifest, targetDir, target, executable: join(targetDir, target, 'release', exe) };
}

export function buildReleaseCli(root, platform) {
  const { manifest, targetDir, target, executable } = buildPaths(root, platform);
  run('cargo', ['build', '--locked', '--release', '--manifest-path', manifest, '--target-dir', targetDir, '--target', target], root);
  if (platform === 'darwin-aarch64' ? process.arch === 'arm64' : process.arch === 'x64') {
    run(executable, ['--version'], root);
  }
  syncCliSidecar(root, target, executable);
}

export async function signReleaseCli(root, directory, version, platform) {
  const name = cliAssetName(version, platform);
  const { executable } = buildPaths(root, platform);
  await mkdir(directory, { recursive: true });
  const path = join(directory, name);
  await copyFile(executable, path);
  // Use the lockfile-pinned Tauri CLI, not a globally installed signer.
  run(process.execPath, [join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'), 'signer', 'sign', '--app-version', version, path], root);
  return { name, path, signature: await readFile(`${path}.sig`) };
}
