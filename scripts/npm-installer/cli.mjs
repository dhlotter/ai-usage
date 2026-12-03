#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
// Installer releases can change without a new Mac build.
export const appVersion = '0.2.7';
const asset = `https://github.com/dhlotter/ai-usage/releases/download/v${appVersion}/AI.Usage_${appVersion}_universal.dmg`;
const sha256 = '6547a52dad8f3ab257648f9fb6844f6965e1d5641086ec2e741ac4a8bba5a111';
const app = 'AI Usage.app';
const bundleId = 'com.dhlotter.ai-usage';
const run = promisify(execFile);
const usage = `Usage: ai-usage install [--app-dir DIRECTORY]
Install or update AI Usage to ${appVersion} on macOS 14 or later (Apple Silicon or Intel).
Defaults to /Applications. Current and newer versions are left alone.`;

export async function downloadVerified(fetchRelease = fetch) {
  const response = await fetchRelease(asset, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) throw new Error(`Release download failed (HTTP ${response.status}).`);
  const hash = createHash('sha256');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 32 * 1024 * 1024) throw new Error('Release download exceeded 32 MiB.');
    hash.update(chunk);
    chunks.push(chunk);
  }
  if (hash.digest('hex') !== sha256) throw new Error('SHA-256 mismatch. The disk image was not installed.');
  return Buffer.concat(chunks, size);
}

async function pathInfo(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function readBundle(path) {
  const info = await pathInfo(path);
  if (!info) return null;
  const unrecognised = `The item at ${path} is not a recognised AI Usage app. It was not changed.`;
  if (!info.isDirectory()) throw new Error(unrecognised);

  const plist = join(path, 'Contents', 'Info.plist');
  const readKey = async key => (await run('/usr/bin/plutil', ['-extract', key, 'raw', '-expect', 'string', '-o', '-', plist])).stdout.trim();
  const id = await readKey('CFBundleIdentifier').catch(() => '');
  if (id !== bundleId) throw new Error(unrecognised);
  const installedVersion = await readKey('CFBundleShortVersionString').catch(() => '');
  if (!/^\d+\.\d+\.\d+$/.test(installedVersion)) {
    throw new Error(`Cannot determine the AI Usage version at ${path}. It was not changed.`);
  }
  return { info, version: installedVersion };
}

async function requireClosedApp() {
  try {
    await run('/usr/bin/pgrep', ['-x', 'ai-usage']);
  } catch (error) {
    if (error.code === 1) return;
    throw new Error('Could not check if AI Usage is running. No update was made.', { cause: error });
  }
  throw new Error('Quit AI Usage from the menu bar, then run this command again to update.');
}

async function moveIntoPlace(source, destination) {
  await run('/bin/mv', ['-n', source, dirname(destination)]);
  if (await pathInfo(source)) throw new Error(`The item at ${destination} already exists. It was not overwritten.`);
}

function isSameBundle(current, previous) {
  return current && current.version === previous.version &&
    current.info.dev === previous.info.dev && current.info.ino === previous.info.ino;
}

async function recoverPreviousApp(directory, destination) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  const backups = [];
  for (const entry of entries) {
    const match = /^\.ai-usage-(\d+)-[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (!entry.isDirectory() || !match) continue;
    const staging = join(directory, entry.name);
    const info = await pathInfo(staging);
    if (!info?.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) continue;
    const previous = join(staging, 'previous');
    if (!(await pathInfo(previous))?.isDirectory()) continue;
    try {
      process.kill(Number(match[1]), 0);
      throw new Error('Another installation may be running. Try again once it finishes.');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
    const backup = join(previous, app);
    if (await readBundle(backup)) backups.push(backup);
  }
  if (backups.length > 1) throw new Error(`Multiple interrupted updates in ${directory}. No app was changed.`);
  if (backups.length === 1) {
    await moveIntoPlace(backups[0], destination);
    console.log(`Restored AI Usage from an interrupted update at ${destination}.`);
  }
}

export async function replaceApp(staged, destination, backup, installed) {
  await rename(destination, backup);
  try {
    if (!isSameBundle(await readBundle(backup), installed)) {
      throw new Error('The installed app changed during the update. Run this command again.');
    }
    await moveIntoPlace(staged, destination);
  } catch (error) {
    try {
      await moveIntoPlace(backup, destination);
    } catch {
      throw new Error(`Update failed and the old app could not be restored. Its backup is at ${backup}.`, { cause: error });
    }
    throw new Error(`Update failed. The old app was restored. ${error.message}`, { cause: error });
  }
}

async function main(args) {
  const { values, positionals } = parseArgs({
    args,
    options: { 'app-dir': { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' } },
    allowPositionals: true,
  });
  if (values.version || values.help || args.length === 0) {
    console.log(values.version ? version : usage);
    return;
  }
  if (positionals.length !== 1 || positionals[0] !== 'install') throw new Error(usage);
  if (process.platform !== 'darwin') throw new Error('AI Usage requires macOS 14 or later.');
  if (process.getuid() === 0) throw new Error('Run without sudo. Use --app-dir "$HOME/Applications" if needed.');
  const { stdout: osVersion } = await run('/usr/bin/sw_vers', ['-productVersion']);
  if (Number.parseInt(osVersion, 10) < 14) throw new Error('AI Usage requires macOS 14 or later.');

  if (values['app-dir'] === '') throw new Error('--app-dir must not be empty.');
  const directory = resolve(values['app-dir'] ?? '/Applications');
  const destination = join(directory, app);
  if (!(await pathInfo(destination))) await recoverPreviousApp(directory, destination);
  const installed = await readBundle(destination);
  if (installed) {
    const available = appVersion.split('.').map(BigInt);
    const order = installed.version.split('.').map((part, i) => BigInt(part) - available[i]).find(part => part !== 0n) ?? 0n;
    if (order === 0n) {
      console.log(`AI Usage ${appVersion} is already up to date.`);
      return;
    }
    if (order > 0n) {
      console.log(`Installed AI Usage ${installed.version} is newer than ${appVersion}. No changes made.`);
      return;
    }
    await requireClosedApp();
  }

  let temp;
  try {
    await mkdir(directory, { recursive: true });
    temp = await mkdtemp(join(directory, `.ai-usage-${process.pid}-`));
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      throw new Error('Cannot write to the chosen folder. Try --app-dir "$HOME/Applications" without sudo.');
    }
    throw error;
  }

  const mount = join(temp, 'mount');
  const dmg = join(temp, 'release.dmg');
  const staged = join(temp, app);
  const backup = join(temp, 'previous', app);
  let mounted = false;
  let installedSuccessfully = false;
  try {
    console.log(`Downloading AI Usage ${appVersion} from GitHub...`);
    await writeFile(dmg, await downloadVerified(), { flag: 'wx', mode: 0o600 });
    console.log('SHA-256 verified.');
    await mkdir(mount);
    await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-quiet', '-mountpoint', mount, dmg]);
    mounted = true;
    await run('/usr/bin/ditto', [join(mount, app), staged]);
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R', `=identifier "${bundleId}"`, staged]);
    if ((await readBundle(staged))?.version !== appVersion) throw new Error('The verified app has an unexpected version.');

    // npm downloads are not tagged as browser downloads. Keep first-launch assessment with macOS.
    await run('/usr/bin/xattr', ['-w', 'com.apple.quarantine', `0081;${Math.floor(Date.now() / 1000).toString(16)};AI Usage Installer;`, staged]);
    await run('/usr/bin/hdiutil', ['detach', '-quiet', mount]);
    mounted = false;

    if (installed) {
      await mkdir(dirname(backup));
      if (!isSameBundle(await readBundle(destination), installed)) {
        throw new Error('The installed app changed during the download. Run this command again.');
      }
      await requireClosedApp();
      await replaceApp(staged, destination, backup, installed);
    } else {
      await moveIntoPlace(staged, destination);
    }
    installedSuccessfully = true;
    console.log(`${installed ? `Updated AI Usage from ${installed.version} to ${appVersion} at` : 'Installed'} ${destination}. Open it from Finder.`);
    console.log('This release is not notarized. macOS may ask you to review it in Privacy & Security.');
  } finally {
    if (mounted) {
      try {
        await run('/usr/bin/hdiutil', ['detach', '-quiet', mount]);
        mounted = false;
      } catch {
        console.error(`Could not eject ${mount}. The temporary files were left in place.`);
      }
    }
    if (!mounted && (installedSuccessfully || !(await pathInfo(backup)))) await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
