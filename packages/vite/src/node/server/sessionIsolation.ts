import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ResolvedConfig } from '../config'
import { getHash, normalizePath } from '../utils'

/**
 * Session-scoped root identity and cache ownership fencing.
 *
 * The dev server keeps its transform and HMR state in memory, so a single
 * `ViteDevServer` session is already isolated from every other session. The
 * only state that crosses session and process boundaries is the on-disk
 * dependency optimization cache (`<cacheDir>/deps`). Its `_metadata.json`
 * used to be validated only through config/lockfile hashes that contain the
 * *lexical* root path. That is not enough when:
 *
 * - the root or a cache directory is reached through a symlink that is
 *   replaced between two sessions (the same lexical path then names a
 *   different physical project),
 * - two projects share a custom `cacheDir`,
 * - a cache metadata file is corrupted or its `file` entries point outside
 *   the cache directory (path traversal),
 * - a server is restarted against a switched link.
 *
 * `SessionIsolation` binds one server session to the *physical* root
 * (realpath plus `dev:ino`) and produces an ownership record that is embedded
 * in the optimizer metadata. Cache consumers validate the record and the
 * referenced files before reuse, so a cache that belongs to another root is
 * discarded and rebuilt instead of being served.
 *
 * The hot transform path does not call any of these helpers: binding and
 * validation happen once per session and once per cache load, keeping the
 * 10k-module transform budget unchanged.
 */

/**
 * Physical identity of the project root bound to a server session.
 */
export interface RootBinding {
  /**
   * The resolved root as stored on `config.root` (normalized, forward
   * slashes). This is already realpath-canonicalized unless
   * `resolve.preserveSymlinks` is set.
   */
  root: string
  /**
   * The physical root obtained by resolving every symlink at session start.
   * Falls back to {@link RootBinding.root} when the root does not exist yet.
   */
  realRoot: string
  /** `stat.dev:stat.ino` of the physical root, or `''` if it cannot be stat'd. */
  rootDeviceInode: string
  /**
   * Stable, non-reversible fingerprint of the physical root identity
   * (`realpath` + device/inode). Same project across restarts keeps the same
   * fingerprint; a replaced symlink target or a recreated directory changes it.
   */
  rootFingerprint: string
  /** Whether the physical root was successfully resolved and stat'd. */
  resolved: boolean
}

/**
 * Ownership record embedded in `_metadata.json`. The schema version lets
 * future Vite versions evolve the binding without misreading old caches.
 */
export interface CacheOwnershipRecord {
  v: 1
  /** `config.root` at the time the cache was written. */
  root: string
  /** Physical root at the time the cache was written. */
  realRoot: string
  rootDeviceInode: string
  rootFingerprint: string
  /** Normalized `config.cacheDir` at the time the cache was written. */
  cacheDir: string
}

const ownershipSchemaVersion = 1

/**
 * Resolve the physical identity of a root path. Never throws: callers (and
 * tests) may point Vite at a root that does not exist yet, and the lexical
 * identity remains usable in that case.
 */
export function resolveRootBinding(root: string): RootBinding {
  const normalizedRoot = normalizePath(root)
  let realRoot = normalizedRoot
  let rootDeviceInode = ''
  let resolved = false

  try {
    realRoot = normalizePath(fs.realpathSync.native(root))
    const stat = fs.statSync(realRoot)
    rootDeviceInode = `${stat.dev}:${stat.ino}`
    resolved = true
  } catch {
    // The root may be created later (e.g. a fixture set up after config
    // resolution). Keep the lexical path as the identity fallback.
  }

  const rootFingerprint = getHash(`${realRoot}\0${rootDeviceInode}`, 16)

  return {
    root: normalizedRoot,
    realRoot,
    rootDeviceInode,
    rootFingerprint,
    resolved,
  }
}

/**
 * Check whether `target` is the directory itself or inside `dir` using
 * normalized absolute paths and path-separator boundaries.
 *
 * Both arguments must be normalized absolute paths.
 */
export function isPathInsideDirectory(dir: string, target: string): boolean {
  const normalizedDir = normalizePath(dir).replace(/\/+$/, '')
  const normalizedTarget = normalizePath(target)
  return (
    normalizedTarget === normalizedDir ||
    normalizedTarget.startsWith(normalizedDir + '/')
  )
}

/**
 * Resolve a path to its physical location. For existing paths this follows
 * every symlink; for paths with missing trailing segments it realpaths the
 * longest existing ancestor and re-appends the missing suffix in order, so a
 * traversal through a not-yet-created suffix is still checked against the
 * physical tree.
 */
export function resolvePhysicalPath(filePath: string): string {
  const normalized = normalizePath(filePath)
  try {
    return normalizePath(fs.realpathSync.native(normalized))
  } catch {
    // Collect the missing segments while walking from the leaf upward.
    const missingSuffix: string[] = []
    let current = normalized
    for (;;) {
      try {
        const realAncestor = normalizePath(fs.realpathSync.native(current))
        // `missingSuffix` was unshifted from leaf to ancestor, so it is
        // already in root-to-leaf order.
        return normalizePath(path.posix.join(realAncestor, ...missingSuffix))
      } catch {
        const parent = path.posix.dirname(current)
        if (parent === current) {
          return normalizePath(path.posix.resolve(normalized))
        }
        missingSuffix.unshift(path.posix.basename(current))
        current = parent
      }
    }
  }
}

/**
 * Validate that a cache output file is a regular file whose physical path
 * stays inside the physical cache directory. This rejects:
 *
 * - missing/truncated cache entries (corrupt optimization cache),
 * - metadata `file` values containing `..` or absolute paths that escape the
 *   cache directory (path traversal in `_metadata.json`),
 * - symlinks inside the cache directory pointing at another project or an
 *   arbitrary filesystem location (link switching).
 */
export function isCachedOutputIntact(
  depsCacheDir: string,
  file: string,
): boolean {
  if (!file || !path.isAbsolute(file)) return false
  // Lexical containment first so a traversal attempt is rejected without I/O.
  if (!isPathInsideDirectory(depsCacheDir, file)) return false
  try {
    const realCacheDir = normalizePath(fs.realpathSync.native(depsCacheDir))
    const realFile = normalizePath(fs.realpathSync.native(file))
    if (!isPathInsideDirectory(realCacheDir, realFile)) return false
    return fs.statSync(realFile).isFile()
  } catch {
    return false
  }
}

/**
 * Return true when a parsed cache ownership record was written by the same
 * physical root as the current session. Records without a fingerprint
 * (caches written by older Vite versions or hand-crafted metadata) are
 * reported as unknown so the caller can fall back to the legacy hash checks
 * plus file integrity validation.
 */
export function matchCacheOwnership(
  ownership: unknown,
  binding: RootBinding,
): boolean | 'unknown' {
  if (typeof ownership !== 'object' || ownership == null) return 'unknown'
  const record = ownership as Partial<CacheOwnershipRecord>
  if (
    record.v !== ownershipSchemaVersion ||
    typeof record.rootFingerprint !== 'string' ||
    !record.rootFingerprint
  ) {
    return 'unknown'
  }
  return record.rootFingerprint === binding.rootFingerprint
}

/**
 * One isolation scope per resolved top-level config (i.e. one server session;
 * a restart resolves a fresh config and therefore gets a fresh scope).
 */
const sessionsByConfig = new WeakMap<ResolvedConfig, SessionIsolation>()

export class SessionIsolation {
  /** Random per-session id, useful for logs and session-private scratch names. */
  readonly id: string = crypto.randomUUID()
  readonly binding: RootBinding
  readonly startedAt: number = Date.now()
  private _closed = false

  constructor(readonly config: ResolvedConfig) {
    this.binding = resolveRootBinding(config.root)
  }

  get closed(): boolean {
    return this._closed
  }

  /** Mark the session as ended. No resources are held beyond identity data. */
  close(): void {
    this._closed = true
  }

  /** Ownership record to persist alongside optimizer metadata for this session. */
  createCacheOwnership(): CacheOwnershipRecord {
    return {
      v: ownershipSchemaVersion,
      root: this.binding.root,
      realRoot: this.binding.realRoot,
      rootDeviceInode: this.binding.rootDeviceInode,
      rootFingerprint: this.binding.rootFingerprint,
      cacheDir: normalizePath(this.config.cacheDir),
    }
  }

  /**
   * Whether a filesystem path belongs to this session's bound physical root.
   * Uses realpath-aware containment for existing paths so a switched symlink
   * cannot make a lexical prefix match for another project's tree.
   */
  isWithinBoundRoot(filePath: string): boolean {
    const normalized = normalizePath(filePath)
    if (!this.binding.resolved) {
      return isPathInsideDirectory(this.binding.root, normalized)
    }
    return isPathInsideDirectory(
      this.binding.realRoot,
      resolvePhysicalPath(normalized),
    )
  }
}

/**
 * Get (or lazily create) the {@link SessionIsolation} for a resolved config.
 * The WeakMap means scopes are released with the config and never leak across
 * server restarts that re-resolve the configuration.
 */
export function getSessionIsolation(config: ResolvedConfig): SessionIsolation {
  let session = sessionsByConfig.get(config)
  if (!session) {
    session = new SessionIsolation(config)
    sessionsByConfig.set(config, session)
  }
  return session
}
