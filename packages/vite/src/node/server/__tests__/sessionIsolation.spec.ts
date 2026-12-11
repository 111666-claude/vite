import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { createServer } from '../index'
import type { ViteDevServer } from '../index'
import {
  SessionIsolation,
  isCachedOutputIntact,
  isPathInsideDirectory,
  matchCacheOwnership,
  resolvePhysicalPath,
  resolveRootBinding,
} from '../sessionIsolation'

const CANARY_A = 'CANARY_VALUE_ALPHA_349'
const CANARY_B = 'CANARY_VALUE_BRAVO_349'

interface ProjectFixture {
  base: string
  rootA: string
  rootB: string
  link: string
  cacheDir: string
  cleanup: () => void
}

function writeProject(
  root: string,
  canary: string,
  extra?: Record<string, string>,
) {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: path.basename(root),
      version: '1.0.0',
      type: 'module',
    }),
  )
  fs.writeFileSync(
    path.join(root, 'src', 'canary.js'),
    [
      `export const CANARY = ${JSON.stringify(canary)}`,
      `export const rootName = ${JSON.stringify(path.basename(root))}`,
      'export const value = 42',
      '',
    ].join('\n'),
  )
  if (extra) {
    for (const [rel, content] of Object.entries(extra)) {
      const file = path.join(root, rel)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content)
    }
  }
}

function createFixture(): ProjectFixture {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-session-iso-'))
  const rootA = path.join(base, 'project-a')
  const rootB = path.join(base, 'project-b')
  const link = path.join(base, 'current-root')
  const cacheDir = path.join(base, 'shared-cache')
  writeProject(rootA, CANARY_A)
  writeProject(rootB, CANARY_B)
  fs.symlinkSync(path.join('project-a'), link)
  fs.mkdirSync(cacheDir, { recursive: true })
  return {
    base,
    rootA,
    rootB,
    link,
    cacheDir,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  }
}

async function startSession(
  fixture: ProjectFixture,
  overrides: Record<string, unknown> = {},
): Promise<ViteDevServer> {
  return createServer({
    configFile: false,
    root: fixture.link,
    cacheDir: fixture.cacheDir,
    logLevel: 'error',
    server: { middlewareMode: true, ws: false },
    // A non-empty include keeps the explicit optimizer enabled (with
    // noDiscovery it is otherwise disabled for an empty include list), so
    // the bound _metadata.json is committed and awaited during startup.
    optimizeDeps: { noDiscovery: true, include: ['__session_iso_probe__'] },
    ...overrides,
  } as any)
}

async function transformCanary(server: ViteDevServer): Promise<string> {
  const result =
    await server.environments.client.transformRequest('/src/canary.js')
  if (!result) throw new Error('canary transform returned null')
  return result.code
}

function readMetadata(cacheDir: string): any {
  return JSON.parse(
    fs.readFileSync(path.join(cacheDir, 'deps', '_metadata.json'), 'utf-8'),
  )
}

async function waitForMetadataBinding(
  cacheDir: string,
  fingerprint: string,
  timeoutMs = 5000,
): Promise<any> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const metadata = readMetadata(cacheDir)
      if (metadata.rootBinding?.rootFingerprint === fingerprint) return metadata
    } catch {
      // metadata not committed yet
    }
    await new Promise((r) => setTimeout(r, 20))
  }
  return readMetadata(cacheDir)
}

function switchLink(
  fixture: ProjectFixture,
  target: 'project-a' | 'project-b',
) {
  fs.rmSync(fixture.link, { force: true })
  fs.symlinkSync(path.join(target), fixture.link)
}

describe('session isolation primitives', () => {
  test('root binding is stable for the same physical tree and changes on switch', () => {
    const fixture = createFixture()
    try {
      const viaLinkA = resolveRootBinding(fixture.link)
      expect(viaLinkA.realRoot).toBe(fixture.rootA)
      expect(viaLinkA.resolved).toBe(true)
      expect(viaLinkA.rootDeviceInode).toMatch(/^\d+:\d+$/)

      switchLink(fixture, 'project-b')
      const viaLinkB = resolveRootBinding(fixture.link)
      expect(viaLinkB.realRoot).toBe(fixture.rootB)
      expect(viaLinkB.rootFingerprint).not.toBe(viaLinkA.rootFingerprint)

      // The physical A root itself keeps its identity.
      expect(resolveRootBinding(fixture.rootA).rootFingerprint).toBe(
        viaLinkA.rootFingerprint,
      )
    } finally {
      fixture.cleanup()
    }
  })

  test('path containment uses separator boundaries', () => {
    expect(isPathInsideDirectory('/tmp/proj', '/tmp/proj/src/a.js')).toBe(true)
    expect(isPathInsideDirectory('/tmp/proj', '/tmp/proj')).toBe(true)
    expect(isPathInsideDirectory('/tmp/proj', '/tmp/proj2/a.js')).toBe(false)
    expect(isPathInsideDirectory('/tmp/proj/', '/tmp/proj/src/a.js')).toBe(true)
  })

  test('physical path resolution keeps missing suffix segments in order', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-iso-real-'))
    try {
      const existing = path.join(base, 'existing')
      fs.mkdirSync(existing)
      const resolved = resolvePhysicalPath(
        path.join(existing, 'deep', 'nested', 'missing.js'),
      )
      expect(resolved).toBe(
        path.join(
          fs.realpathSync.native(existing),
          'deep',
          'nested',
          'missing.js',
        ),
      )
      const realFile = path.join(existing, 'real.js')
      fs.writeFileSync(realFile, 'x')
      expect(resolvePhysicalPath(realFile)).toBe(
        fs.realpathSync.native(realFile),
      )
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  test('ownership matching accepts only the same schema and fingerprint', () => {
    const binding = resolveRootBinding('/tmp')
    expect(matchCacheOwnership(undefined, binding)).toBe('unknown')
    expect(matchCacheOwnership(null, binding)).toBe('unknown')
    expect(
      matchCacheOwnership(
        { v: 2, rootFingerprint: binding.rootFingerprint },
        binding,
      ),
    ).toBe('unknown')
    expect(
      matchCacheOwnership({ v: 1, rootFingerprint: 'other' }, binding),
    ).toBe(false)
    expect(
      matchCacheOwnership(
        { v: 1, rootFingerprint: binding.rootFingerprint },
        binding,
      ),
    ).toBe(true)
  })

  test('cached output integrity rejects traversal and escaping symlinks', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-iso-unit-'))
    try {
      const cacheDir = path.join(base, 'deps')
      fs.mkdirSync(cacheDir, { recursive: true })
      const inside = path.join(cacheDir, 'dep.js')
      fs.writeFileSync(inside, 'export {}')
      expect(isCachedOutputIntact(cacheDir, inside)).toBe(true)

      expect(
        isCachedOutputIntact(cacheDir, path.join(cacheDir, 'missing.js')),
      ).toBe(false)
      expect(
        isCachedOutputIntact(cacheDir, path.join(base, 'outside.js')),
      ).toBe(false)
      expect(
        isCachedOutputIntact(cacheDir, `${cacheDir}/../../etc/passwd`),
      ).toBe(false)

      const outsideTarget = path.join(base, 'outside-target.js')
      fs.writeFileSync(outsideTarget, 'export const x = 1')
      const escapeLink = path.join(cacheDir, 'escape.js')
      fs.symlinkSync(outsideTarget, escapeLink)
      // Lexically inside the cache, but physically pointing outside.
      expect(isCachedOutputIntact(cacheDir, escapeLink)).toBe(false)
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  test('SessionIsolation exposes a per-session id and closes', () => {
    const fixture = createFixture()
    try {
      const session = new SessionIsolation({
        root: fixture.link,
        cacheDir: fixture.cacheDir,
      } as any)
      expect(session.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      )
      expect(session.binding.realRoot).toBe(fixture.rootA)
      expect(session.closed).toBe(false)
      session.close()
      expect(session.closed).toBe(true)
      const ownership = session.createCacheOwnership()
      expect(ownership.v).toBe(1)
      expect(ownership.rootFingerprint).toBe(session.binding.rootFingerprint)
      expect(ownership.cacheDir).toBe(fixture.cacheDir)
      expect(
        session.isWithinBoundRoot(path.join(fixture.rootA, 'src', 'a.js')),
      ).toBe(true)
      expect(
        session.isWithinBoundRoot(path.join(fixture.rootB, 'src', 'b.js')),
      ).toBe(false)
    } finally {
      fixture.cleanup()
    }
  })
})

describe('session-isolated dev server lifecycle', () => {
  let fixture: ProjectFixture

  beforeAll(() => {
    fixture = createFixture()
  })

  afterAll(() => {
    fixture.cleanup()
  })

  test('symlink replacement plus restart never exposes the other root', async () => {
    const fingerprintA = resolveRootBinding(fixture.rootA).rootFingerprint
    const fingerprintB = resolveRootBinding(fixture.rootB).rootFingerprint

    // Session A: root link points at project-a.
    const serverA = await startSession(fixture)
    try {
      const codeA = await transformCanary(serverA)
      expect(codeA).toContain(CANARY_A)
      expect(codeA).not.toContain(CANARY_B)

      const metadataA = await waitForMetadataBinding(
        fixture.cacheDir,
        fingerprintA,
      )
      expect(metadataA.rootBinding.rootFingerprint).toBe(fingerprintA)
      expect(metadataA.rootBinding.realRoot).toBe(fixture.rootA)
    } finally {
      await serverA.close()
    }

    // Switch the root symlink to project-b while no session is alive.
    switchLink(fixture, 'project-b')
    expect(fs.realpathSync(fixture.link)).toBe(fixture.rootB)

    // Session B reuses the same lexical root path and the same shared
    // cacheDir; the ownership binding must force a rebuild for root B.
    const serverB = await startSession(fixture)
    try {
      const codeB = await transformCanary(serverB)
      expect(codeB).toContain(CANARY_B)
      expect(codeB).not.toContain(CANARY_A)

      const metadataB = await waitForMetadataBinding(
        fixture.cacheDir,
        fingerprintB,
      )
      expect(metadataB.rootBinding.rootFingerprint).toBe(fingerprintB)
      expect(metadataB.rootBinding.realRoot).toBe(fixture.rootB)
    } finally {
      await serverB.close()
    }

    // Switch back to A and restart: A's content must come back, never B's.
    switchLink(fixture, 'project-a')
    const serverA2 = await startSession(fixture)
    try {
      const codeA2 = await transformCanary(serverA2)
      expect(codeA2).toContain(CANARY_A)
      expect(codeA2).not.toContain(CANARY_B)
    } finally {
      await serverA2.close()
    }
  }, 60000)

  test('symlink switch while a session is live stays bound to its physical root', async () => {
    switchLink(fixture, 'project-a')
    const server = await startSession(fixture)
    try {
      const before = await transformCanary(server)
      expect(before).toContain(CANARY_A)

      // Replace the root link so the lexical root path now names project-b.
      switchLink(fixture, 'project-b')
      expect(fs.realpathSync(fixture.link)).toBe(fixture.rootB)

      // The live session bound itself to physical project-a at startup; its
      // module graph and transform cache are session-private. It must never
      // expose the newly linked project-b content.
      const cached = await transformCanary(server)
      expect(cached).toContain(CANARY_A)
      expect(cached).not.toContain(CANARY_B)

      // A module not previously cached still resolves through the bound
      // physical root (config.root was canonicalized at startup).
      fs.writeFileSync(
        path.join(fixture.rootA, 'src', 'live.js'),
        `export const LIVE_A = 'LIVE_A_349'\n`,
      )
      const live =
        await server.environments.client.transformRequest('/src/live.js')
      expect(live?.code).toContain('LIVE_A_349')
      expect(live?.code).not.toContain(CANARY_B)
    } finally {
      await server.close()
      // Restore the shared fixture link for later tests.
      switchLink(fixture, 'project-a')
    }
  }, 60000)

  test('same physical root restart keeps the ownership binding and transforms', async () => {
    switchLink(fixture, 'project-b')
    const fingerprintB = resolveRootBinding(fixture.rootB).rootFingerprint

    const server1 = await startSession(fixture)
    try {
      expect(await transformCanary(server1)).toContain(CANARY_B)
    } finally {
      await server1.close()
    }

    const metadataBefore = readMetadata(fixture.cacheDir)
    expect(metadataBefore.rootBinding.rootFingerprint).toBe(fingerprintB)

    const server2 = await startSession(fixture)
    try {
      const code = await transformCanary(server2)
      expect(code).toContain(CANARY_B)
      expect(code).not.toContain(CANARY_A)
      const metadataAfter = readMetadata(fixture.cacheDir)
      expect(metadataAfter.rootBinding.rootFingerprint).toBe(fingerprintB)
    } finally {
      await server2.close()
    }
  }, 60000)

  test('garbage optimization metadata is rebuilt without cross-root exposure', async () => {
    switchLink(fixture, 'project-a')
    const fingerprintA = resolveRootBinding(fixture.rootA).rootFingerprint

    const server = await startSession(fixture)
    await server.close()
    await waitForMetadataBinding(fixture.cacheDir, fingerprintA)

    // Corrupt the metadata file (bad JSON).
    fs.writeFileSync(
      path.join(fixture.cacheDir, 'deps', '_metadata.json'),
      '{ this is not valid json',
    )

    const recovered = await startSession(fixture)
    try {
      const code = await transformCanary(recovered)
      expect(code).toContain(CANARY_A)
      expect(code).not.toContain(CANARY_B)
      const metadata = await waitForMetadataBinding(
        fixture.cacheDir,
        fingerprintA,
      )
      expect(metadata.rootBinding.rootFingerprint).toBe(fingerprintA)
    } finally {
      await recovered.close()
    }
  }, 60000)

  test('traversal and escaping entries in metadata are rejected and rebuilt', async () => {
    switchLink(fixture, 'project-a')
    const fingerprintA = resolveRootBinding(fixture.rootA).rootFingerprint

    const server = await startSession(fixture)
    await server.close()
    await waitForMetadataBinding(fixture.cacheDir, fingerprintA)

    // Craft metadata whose artifact path escapes the cache directory.
    const traversalTarget = path.join(fixture.base, 'evil-canary.js')
    fs.writeFileSync(
      traversalTarget,
      `export const EVIL = ${JSON.stringify('EVIL_FROM_OTHER_ROOT_349')}`,
    )
    const malicious = {
      hash: 'h',
      lockfileHash: 'l',
      configHash: 'c',
      browserHash: 'b',
      rootBinding: {
        v: 1,
        root: fixture.link,
        realRoot: fixture.rootA,
        rootDeviceInode: '0:0',
        rootFingerprint: fingerprintA,
        cacheDir: fixture.cacheDir,
      },
      optimized: {
        evil: {
          src: traversalTarget,
          file: path.relative(
            path.join(fixture.cacheDir, 'deps'),
            traversalTarget,
          ),
          fileHash: 'deadbeef',
          needsInterop: false,
        },
      },
      chunks: {},
    }
    fs.writeFileSync(
      path.join(fixture.cacheDir, 'deps', '_metadata.json'),
      JSON.stringify(malicious),
    )

    const recovered = await startSession(fixture)
    try {
      const code = await transformCanary(recovered)
      expect(code).toContain(CANARY_A)
      expect(code).not.toContain('EVIL_FROM_OTHER_ROOT_349')
      expect(code).not.toContain(CANARY_B)
    } finally {
      await recovered.close()
    }
  }, 60000)

  test('missing and symlink-escaping cache artifacts trigger a safe rebuild', async () => {
    switchLink(fixture, 'project-b')
    const fingerprintB = resolveRootBinding(fixture.rootB).rootFingerprint

    const server = await startSession(fixture)
    await server.close()
    const metadata = await waitForMetadataBinding(
      fixture.cacheDir,
      fingerprintB,
    )

    // Inject an optimized entry whose file is missing, plus one whose file is
    // a symlink pointing into project-a (the other root).
    const depsDir = path.join(fixture.cacheDir, 'deps')
    fs.writeFileSync(
      path.join(fixture.rootA, 'stolen.js'),
      `export const STOLEN = 'STOLEN_A_349'\n`,
    )
    fs.symlinkSync(
      path.join(fixture.rootA, 'stolen.js'),
      path.join(depsDir, 'stolen.js'),
    )
    metadata.optimized.missing = {
      id: 'missing',
      file: path.join(depsDir, 'missing-dep.js'),
      fileHash: 'aaaaaaaa',
      browserHash: metadata.browserHash,
      needsInterop: false,
    }
    metadata.optimized.stolen = {
      id: 'stolen',
      file: path.join(depsDir, 'stolen.js'),
      fileHash: 'bbbbbbbb',
      browserHash: metadata.browserHash,
      needsInterop: false,
    }
    fs.writeFileSync(
      path.join(depsDir, '_metadata.json'),
      JSON.stringify(metadata, null, 2),
    )

    const recovered = await startSession(fixture)
    try {
      const code = await transformCanary(recovered)
      expect(code).toContain(CANARY_B)
      expect(code).not.toContain('STOLEN_A_349')
      expect(code).not.toContain(CANARY_A)
      // The poisoned entries must be gone after the rebuild.
      const fresh = readMetadata(fixture.cacheDir)
      expect(fresh.optimized.missing).toBeUndefined()
      expect(fresh.optimized.stolen).toBeUndefined()
    } finally {
      await recovered.close()
    }
  }, 60000)

  test('cancelling in-flight transforms and closing leaves a healthy next session', async () => {
    const cancelFixture = createFixture()
    try {
      // A larger local graph so transforms are still in flight at close time.
      const srcDir = path.join(cancelFixture.rootA, 'src')
      for (let i = 0; i < 120; i++) {
        fs.writeFileSync(
          path.join(srcDir, `mod_${i}.js`),
          `export const v${i} = ${i} * 7\n`,
        )
      }
      const server = await startSession(cancelFixture)
      const inFlight = Promise.all(
        Array.from({ length: 120 }, (_, i) =>
          server.environments.client
            .transformRequest(`/src/mod_${i}.js`)
            .catch(() => null),
        ),
      )
      // Close immediately; close() waits for pending requests to settle.
      await expect(server.close()).resolves.toBeUndefined()
      await inFlight

      // Cache metadata must be a valid committed file (or absent on a cold
      // rebuild), never a half-written document.
      const metadataPath = path.join(
        cancelFixture.cacheDir,
        'deps',
        '_metadata.json',
      )
      if (fs.existsSync(metadataPath)) {
        expect(() =>
          JSON.parse(fs.readFileSync(metadataPath, 'utf-8')),
        ).not.toThrow()
      }

      const next = await startSession(cancelFixture)
      try {
        const code =
          await next.environments.client.transformRequest('/src/canary.js')
        expect(code?.code).toContain(CANARY_A)
      } finally {
        await next.close()
      }
    } finally {
      cancelFixture.cleanup()
    }
  }, 60000)

  test('HTTP /@fs traversal cannot reach the other project root', async () => {
    switchLink(fixture, 'project-a')
    const server = await startSession(fixture, {
      server: {
        middlewareMode: true,
        ws: false,
        allowedHosts: true,
      },
    } as any)
    const httpServer = http.createServer(server.middlewares)
    await new Promise<void>((resolve) =>
      httpServer.listen(0, '127.0.0.1', resolve),
    )
    const port = (httpServer.address() as http.AddressInfo).port
    try {
      // The default fs.allow is the resolved project-a root, not the shared
      // parent containing project-b.
      const url = `http://127.0.0.1:${port}/@fs${fixture.rootB.replaceAll('\\', '/')}/src/canary.js`
      const res = await fetch(url)
      const body = await res.text()
      expect(res.status).toBe(403)
      expect(body).not.toContain(CANARY_B)

      // The session's own canary is still served through the transform pipeline.
      const own = await fetch(`http://127.0.0.1:${port}/src/canary.js`)
      const ownBody = await own.text()
      expect(own.status).toBe(200)
      expect(ownBody).toContain(CANARY_A)
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
      await server.close()
    }
  }, 60000)
})

describe('transform compatibility with aliases and sourcemaps', () => {
  test('alias resolution, TypeScript transform and sourcemap stay intact', async () => {
    const fixture = createFixture()
    try {
      writeProject(fixture.rootA, CANARY_A, {
        'src/alias-target.ts':
          'export const hello: string = "hello-alias-349"\nexport const add = (a: number, b: number): number => a + b\n',
        'src/main.ts':
          "import { hello, add } from '@/alias-target'\nconsole.log(hello, add(1, 2))\n",
      })
      const server = await createServer({
        configFile: false,
        root: fixture.rootA,
        logLevel: 'error',
        server: { middlewareMode: true, ws: false },
        optimizeDeps: { noDiscovery: true },
        resolve: {
          alias: { '@': path.join(fixture.rootA, 'src') },
        },
      } as any)
      try {
        const main =
          await server.environments.client.transformRequest('/src/main.ts')
        expect(main).toBeTruthy()
        expect(main!.code).toContain('/src/alias-target.ts')
        expect(main!.code).not.toContain('@/alias-target')

        const target = await server.environments.client.transformRequest(
          '/src/alias-target.ts',
        )
        expect(target).toBeTruthy()
        expect(target!.code).toContain('hello-alias-349')
        expect(target!.code).toContain('export const hello')
        expect(target!.map).toBeTruthy()
        const map: any = target!.map
        expect(map.version).toBe(3)
        expect(typeof map.mappings).toBe('string')
        expect(map.mappings.length).toBeGreaterThan(0)
        // Sources are rewritten relative to the module file.
        expect(
          map.sources.some((s: string) => s.includes('alias-target.ts')),
        ).toBe(true)
      } finally {
        await server.close()
      }
    } finally {
      fixture.cleanup()
    }
  }, 60000)
})
