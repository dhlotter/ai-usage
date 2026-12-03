import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appVersion, downloadVerified, moveIntoPlace, replaceApp } from './cli.mjs';

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const requiresMac = { skip: process.platform !== 'darwin' || process.getuid() === 0 };

async function appFixture(t, version, identifier = 'com.dhlotter.ai-usage') {
  const dir = await mkdtemp(join(tmpdir(), 'ai-usage-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const contents = join(dir, 'AI Usage.app', 'Contents');
  await mkdir(contents, { recursive: true });
  const plist = join(contents, 'Info.plist');
  await writeFile(plist, `<?xml version="1.0"?><plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>${identifier}</string>
    <key>CFBundleShortVersionString</key><string>${version}</string>
  </dict></plist>`);
  return { dir, plist, original: await readFile(plist, 'utf8') };
}

test('running without install shows help and does not download', () => {
  assert.match(execFileSync(process.execPath, [cli], { encoding: 'utf8' }), /Usage: ai-usage install/);
  const unknown = spawnSync(process.execPath, [cli, 'update'], { encoding: 'utf8' });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Usage: ai-usage install/);
});

test('a bad checksum fails the download', async () => {
  await assert.rejects(downloadVerified(async () => new Response('wrong disk image')), /SHA-256 mismatch/);
});

test('a missing release fails the download', async () => {
  await assert.rejects(downloadVerified(async () => new Response(null, { status: 404 })), /HTTP 404/);
});

test('install refuses to replace a symlink at the app path', requiresMac, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-usage-test-'));
  try {
    const target = join(dir, 'marker');
    await writeFile(target, 'original');
    await symlink(target, join(dir, 'AI Usage.app'));
    const result = spawnSync(process.execPath, [cli, 'install', '--app-dir', dir], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /not a recognised AI Usage app/);
    assert.equal(await readFile(target, 'utf8'), 'original');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('install succeeds without downloading when already up to date', requiresMac, async t => {
  const { dir, plist, original } = await appFixture(t, appVersion);
  const result = spawnSync(process.execPath, [cli, 'install', '--app-dir', dir], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already up to date/i);
  assert.doesNotMatch(result.stdout, /Downloading/);
  assert.equal(await readFile(plist, 'utf8'), original);
});

test('install leaves a newer version alone without downloading', requiresMac, async t => {
  const [major, minor, patch] = appVersion.split('.').map(Number);
  const newer = `${major}.${minor}.${patch + 1}`;
  const { dir, plist, original } = await appFixture(t, newer);
  const result = spawnSync(process.execPath, [cli, 'install', '--app-dir', dir], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`${newer} is newer`));
  assert.doesNotMatch(result.stdout, /Downloading/);
  assert.equal(await readFile(plist, 'utf8'), original);
});

test('install leaves an unrecognised app alone', requiresMac, async t => {
  const { dir, plist, original } = await appFixture(t, '0.2.5', 'com.example.other-app');
  const result = spawnSync(process.execPath, [cli, 'install', '--app-dir', dir], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not a recognised AI Usage app/);
  assert.doesNotMatch(result.stdout, /Downloading/);
  assert.equal(await readFile(plist, 'utf8'), original);
});

test('a failed swap leaves the original bundle in place', requiresMac, async t => {
  const { dir, plist, original } = await appFixture(t, '0.2.5');
  const destination = join(dir, 'AI Usage.app');
  const installed = { info: await lstat(destination), version: '0.2.5' };
  await assert.rejects(replaceApp(join(dir, 'missing', 'AI Usage.app'), destination, installed), /Could not place/);
  assert.equal(await readFile(plist, 'utf8'), original);
  assert.equal((await lstat(destination)).ino, installed.info.ino);
});

test('a successful replacement swaps bundles rather than creating a recovery backup', requiresMac, async t => {
  const old = await appFixture(t, '0.2.6');
  const next = await appFixture(t, appVersion);
  const destination = join(old.dir, 'AI Usage.app');
  const staged = join(next.dir, 'AI Usage.app');
  const installed = { info: await lstat(destination), version: '0.2.6' };
  const stagedInfo = await lstat(staged);
  await replaceApp(staged, destination, installed);
  assert.equal(await readFile(old.plist, 'utf8'), next.original);
  assert.equal(await readFile(next.plist, 'utf8'), old.original);
  assert.equal((await lstat(destination)).ino, stagedInfo.ino);
  assert.equal((await lstat(staged)).ino, installed.info.ino);
});

test('the native swap refuses a destination that changed since validation', requiresMac, async t => {
  const old = await appFixture(t, '0.2.6');
  const newer = await appFixture(t, '0.3.0');
  const next = await appFixture(t, appVersion);
  await assert.rejects(moveIntoPlace(join(next.dir, 'AI Usage.app'), join(newer.dir, 'AI Usage.app'),
    await lstat(join(old.dir, 'AI Usage.app'))), /installed app changed/);
  assert.equal(await readFile(newer.plist, 'utf8'), newer.original);
  assert.equal(await readFile(next.plist, 'utf8'), next.original);
});

test('fresh placement refuses to replace an existing bundle', requiresMac, async t => {
  const incoming = await appFixture(t, appVersion);
  const existing = await appFixture(t, '0.3.0');
  const source = join(incoming.dir, 'AI Usage.app');
  const destination = join(existing.dir, 'AI Usage.app');
  await assert.rejects(moveIntoPlace(source, destination), /Could not place/);
  assert.equal(await readFile(existing.plist, 'utf8'), existing.original);
  const fresh = join(existing.dir, 'Fresh.app');
  await moveIntoPlace(source, fresh);
  assert.equal(await readFile(join(fresh, 'Contents', 'Info.plist'), 'utf8'), incoming.original);
});
