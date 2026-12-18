import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { assertReplaceablePackageDirectory, publishPackage } from '../scripts/package-desktop.mjs'

test('portable packaging can replace only its own marked output directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-package-policy-'))
  try {
    const release = join(root, 'release')
    const output = join(release, 'OmnisAgent-0.1.0-win32-x64')
    await mkdir(release)
    await assert.doesNotReject(assertReplaceablePackageDirectory(release, output))
    await mkdir(output)
    await writeFile(join(output, 'user-file.txt'), 'must not delete')
    await assert.rejects(assertReplaceablePackageDirectory(release, output), /unrecognized|marker|package/i)
    await writeFile(join(output, '.omnis-package.json'), JSON.stringify({ package: 'omnis-agent', output }))
    await assert.doesNotReject(assertReplaceablePackageDirectory(release, output))
    await assert.rejects(assertReplaceablePackageDirectory(release, root), /escaped/i)
    await assert.rejects(assertReplaceablePackageDirectory(release, release), /escaped/i)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('packaging keeps the last working preview until a matching staged package is available', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-package-stage-'))
  const output = join(root, 'preview'), staging = join(root, 'staging')
  const marker = JSON.stringify({ package:'omnis-agent', output })
  try {
    await mkdir(output); await mkdir(staging)
    await writeFile(join(output, '.omnis-package.json'), marker)
    await writeFile(join(output, 'index.html'), 'previous')
    await writeFile(join(staging, '.omnis-package.json'), JSON.stringify({package:'omnis-agent',output:staging}))
    await assert.rejects(publishPackage(root, staging, output), /marker/)
    assert.equal(await readFile(join(output,'index.html'),'utf8'), 'previous')
    await writeFile(join(staging, '.omnis-package.json'), marker)
    await writeFile(join(staging, 'index.html'), 'new')
    await publishPackage(root, staging, output)
    assert.equal(await readFile(join(output, 'index.html'),'utf8'), 'new')
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('portable packaging rejects a junction even when its target has a plausible marker', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-package-junction-'))
  try {
    const release = join(root, 'release')
    const external = join(root, 'external')
    const output = join(release, 'OmnisAgent-0.1.0-win32-x64')
    await mkdir(release)
    await mkdir(external)
    await writeFile(join(external, '.omnis-package.json'), JSON.stringify({ package: 'omnis-agent', output }))
    await symlink(external, output, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(assertReplaceablePackageDirectory(release, output), /non-package/i)
  } finally { await rm(root, { recursive: true, force: true }) }
})
