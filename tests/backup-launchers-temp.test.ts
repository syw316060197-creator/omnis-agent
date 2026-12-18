import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { webDataLaunchers, desktopDataLaunchers } from '../scripts/data-backup-launchers.mjs'

test('web backup launchers use installed Node and take explicit paths', () => {
  const launchers = webDataLaunchers()
  assert.deepEqual(Object.keys(launchers).sort(), ['Backup-Data.cmd', 'Restore-Data.cmd', 'Verify-Data-Backup.cmd'])
  assert.match(launchers['Backup-Data.cmd'], /node\.exe.*OmnisAgent-Data\.mjs.*backup.*--output/i)
  assert.match(launchers['Verify-Data-Backup.cmd'], /node\.exe.*verify.*--backup/i)
  assert.match(launchers['Restore-Data.cmd'], /node\.exe.*restore.*--backup.*--target/i)
  for (const launcher of Object.values(launchers)) assert.match(launcher, /22\.13/)
})

test('desktop backup launchers run through the bundled Electron Node runtime', () => {
  const launchers = desktopDataLaunchers()
  assert.deepEqual(Object.keys(launchers).sort(), ['Backup-Data.cmd', 'Restore-Data.cmd', 'Verify-Data-Backup.cmd'])
  for (const launcher of Object.values(launchers)) {
    assert.match(launcher, /ELECTRON_RUN_AS_NODE=1/)
    assert.match(launcher, /OmnisAgent\.exe.*OmnisAgent-Data\.mjs/i)
  }
})

test('package commands expose backup, verification, and restore subcommands', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.match(manifest.scripts['backup:create'], /data-backup\.mjs backup/)
  assert.match(manifest.scripts['backup:verify'], /data-backup\.mjs verify/)
  assert.match(manifest.scripts['backup:restore'], /data-backup\.mjs restore/)
})
