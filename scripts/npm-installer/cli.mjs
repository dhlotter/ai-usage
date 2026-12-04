#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
// Installer releases can change without a new Mac build.
export const appVersion = '0.2.8';
const asset = `https://github.com/dhlotter/ai-usage/releases/download/v${appVersion}/AI.Usage_${appVersion}_universal.dmg`;
const sha256 = '2ada338714e21fc3e0ea51f155aa62259c8b4740b5e75c1e1741527916d7587c';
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

const renameOnMac = `
  ObjC.import('Foundation');
  ObjC.bindFunction('open', ['int', ['char *', 'int']]);
  ObjC.bindFunction('flock', ['int', ['int', 'int']]);
  ObjC.bindFunction('close', ['int', ['int']]);
  ObjC.bindFunction('renamex_np', ['int', ['char *', 'char *', 'unsigned int']]);
  function run(args) {
    const [source, destination, directory, expectedDevice, expectedInode] = args;
    const fd = $.open(directory, 0);
    if (fd < 0) throw Error('Could not open the install directory');
    try {
      // LOCK_EX | LOCK_NB. The kernel releases the lock even if this process is interrupted.
      if ($.flock(fd, 6) !== 0) throw Error('Could not lock the install directory');
      if (expectedInode) {
        const info = $.NSFileManager.defaultManager.attributesOfItemAtPathError(destination, null);
        const field = key => ObjC.unwrap(info.objectForKey(key).stringValue);
        if (!info || field($.NSFileSystemNumber) !== expectedDevice || field($.NSFileSystemFileNumber) !== expectedInode) {
          throw Error('The installed app changed during the download');
        }
      }
      // RENAME_SWAP for an update; RENAME_EXCL for a fresh install.
      if ($.renamex_np(source, destination, expectedInode ? 2 : 4) !== 0) throw Error('Atomic rename failed');
    } finally {
      $.close(fd);
    }
  }
`;

export async function moveIntoPlace(source, destination, expected) {
  try {
    await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', renameOnMac, '--', source, destination,
      dirname(destination), String(expected?.dev ?? ''), String(expected?.ino ?? '')]);
  } catch (error) {
    const reason = /installed app changed/.test(error.stderr ?? '') ? 'The installed app changed. Run the installer again.'
      : /Could not lock/.test(error.stderr ?? '') ? 'The install folder is busy or could not be locked. Try again.'
      : 'Check permissions and use a folder on a local APFS volume.';
    throw new Error(`Could not place the app at ${destination}. ${reason}`, { cause: error });
  }
}

function isSameBundle(current, previous) {
  return current && current.version === previous.version &&
    current.info.dev === previous.info.dev && current.info.ino === previous.info.ino;
}

export async function replaceApp(staged, destination, installed) {
  if (!isSameBundle(await readBundle(destination), installed)) {
    throw new Error('The installed app changed during the download. Run this command again.');
  }
  await moveIntoPlace(staged, destination, installed.info);
  if (!isSameBundle(await readBundle(staged).catch(() => null), installed)) {
    throw new Error(`The installer displaced an unexpected app. It was preserved at ${staged}.`);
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
    temp = await mkdtemp(join(directory, '.ai-usage-'));
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      throw new Error('Cannot write to the chosen folder. Try --app-dir "$HOME/Applications" without sudo.');
    }
    throw error;
  }

  const mount = join(temp, 'mount');
  const dmg = join(temp, 'release.dmg');
  const staged = join(temp, app);
  let keepStaging = false;
  try {
    console.log(`Downloading AI Usage ${appVersion} from GitHub...`);
    await writeFile(dmg, await downloadVerified(), { flag: 'wx', mode: 0o600 });
    console.log('SHA-256 verified.');
    await mkdir(mount);
    await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-quiet', '-mountpoint', mount, dmg]);
    await run('/usr/bin/ditto', [join(mount, app), staged]);
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R', `=identifier "${bundleId}"`, staged]);
    if ((await readBundle(staged))?.version !== appVersion) throw new Error('The verified app has an unexpected version.');

    // npm downloads are not tagged as browser downloads. Keep first-launch assessment with macOS.
    await run('/usr/bin/xattr', ['-w', 'com.apple.quarantine', `0081;${Math.floor(Date.now() / 1000).toString(16)};AI Usage Installer;`, staged]);
    await run('/usr/bin/hdiutil', ['detach', '-quiet', mount]);

    if (installed) {
      await requireClosedApp();
      const downloaded = await lstat(staged);
      // If the swap or its verification fails, delete only the original staged download.
      keepStaging = true;
      try {
        await replaceApp(staged, destination, installed);
        keepStaging = false;
      } catch (error) {
        const remaining = await pathInfo(staged).catch(() => null);
        keepStaging = remaining?.dev !== downloaded.dev || remaining?.ino !== downloaded.ino;
        throw error;
      }
    } else {
      await moveIntoPlace(staged, destination);
    }
    console.log(`${installed ? `Updated AI Usage from ${installed.version} to ${appVersion} at` : 'Installed'} ${destination}. Open it from Finder.`);
    console.log('This release is not notarized. macOS may ask you to review it in Privacy & Security.');
  } finally {
    // Only remove staging once the mount is gone, even if attach itself failed.
    if (await pathInfo(mount)) {
      try { await rmdir(mount); }
      catch {
        try { await run('/usr/bin/hdiutil', ['detach', '-quiet', mount]); }
        catch {
          console.error(`Could not eject ${mount}. The temporary files were left in place.`);
          keepStaging = true;
        }
      }
    }
    if (keepStaging) console.error(`Kept the staging directory at ${temp}.`);
    else await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
