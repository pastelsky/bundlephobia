import createDebug from 'debug'
import firebase from 'firebase-admin'
import { LRUCache } from 'lru-cache'

import {
  isCacheEntry,
  LATEST_BUILT_CACHE_VERSION,
  type CacheEntry,
  type CacheKey,
} from '@bundlephobia/service-contracts/cache'

import { encodeFirebaseKey, latestBuiltVersion } from './cache.utils.ts'
import type { CacheRepositoryConfig } from './cache.config.ts'

const debug = createDebug('bp:cache')

const latestBuiltCacheTtlMs = 10 * 60_000

export interface CacheRepository {
  get(key: CacheKey): Promise<CacheEntry | null>
  set(key: CacheKey, result: CacheEntry): Promise<void>
}

function cacheKey({ name, version }: CacheKey): string {
  return `${name}@${version}`
}

export function createCacheRepository(
  config: CacheRepositoryConfig,
): CacheRepository {
  const memoryCache = new LRUCache<string, CacheEntry>({
    max: config.memoryMax,
  })

  const latestRequests = new LRUCache<string, Promise<CacheEntry | null>>({
    max: config.memoryMax,
  })

  function packageRef(root: string, name: string) {
    return firebase.database().ref().child(root).child(encodeFirebaseKey(name))
  }

  function latestBuilt(root: string, name: string): Promise<CacheEntry | null> {
    const key = `${root}/${name}`
    let pending = latestRequests.get(key)

    if (!pending) {
      pending = loadLatestBuilt(root, name).finally(() => {
        latestRequests.delete(key)
      })
      latestRequests.set(key, pending)
    }

    return pending
  }

  let cachedAccessToken: { token: string; expiresAt: number } | null = null

  async function getAccessToken(): Promise<string | null> {
    if (cachedAccessToken && Date.now() < cachedAccessToken.expiresAt) {
      return cachedAccessToken.token
    }

    const credential = firebase.app().options.credential

    if (!credential) return null

    const tokenInfo = await credential.getAccessToken()
    const ttlMs = Math.max((tokenInfo.expires_in - 60) * 1000, 30_000)
    cachedAccessToken = {
      token: tokenInfo.access_token,
      expiresAt: Date.now() + ttlMs,
    }

    return cachedAccessToken.token
  }

  async function fetchShallowVersionKeys(
    root: string,
    name: string,
  ): Promise<string[] | null> {
    const refUrl = packageRef(root, name).toString()

    try {
      const accessToken = await getAccessToken()

      const response = await fetch(
        `${refUrl}.json?shallow=true`,
        accessToken
          ? { headers: { Authorization: `Bearer ${accessToken}` } }
          : undefined,
      )

      if (!response.ok) return null

      const data: unknown = await response.json()

      if (Object.prototype.toString.call(data) !== '[object Object]') {
        return []
      }

      // SAFETY: Firebase RTDB ?shallow=true returns a plain JSON object keyed by child key.
      return Object.keys(data as Record<string, true>)
    } catch {
      return null
    }
  }

  async function readExactEntry(
    root: string,
    key: CacheKey,
  ): Promise<CacheEntry | null> {
    const snapshot = await packageRef(root, key.name)
      .child(encodeFirebaseKey(key.version))
      .once('value')

    const value = snapshot.val()

    if (value === null) return null

    if (!isCacheEntry(value)) {
      throw new Error(`Invalid cache entry in Firebase root ${root}`)
    }

    return value
  }

  async function loadLatestBuilt(
    root: string,
    name: string,
  ): Promise<CacheEntry | null> {
    // Use shallow=true so we only download version keys instead of every full snapshot.
    const shallowKeys = await fetchShallowVersionKeys(root, name)

    if (shallowKeys !== null) {
      const newest = latestBuiltVersion(shallowKeys)

      if (!newest) return null

      const exactKey = cacheKey({ name, version: newest })
      const cachedExact = memoryCache.get(exactKey)

      if (cachedExact !== undefined) {
        return cachedExact
      }

      const entry = await readExactEntry(root, { name, version: newest })

      if (entry !== null) {
        memoryCache.set(exactKey, entry)
      }

      return entry
    }

    const snapshot = await packageRef(root, name).once('value')
    const versions: string[] = []

    snapshot.forEach(child => {
      if (child.key) versions.push(child.key)
    })

    const newest = latestBuiltVersion(versions)

    if (!newest) return null

    const value = snapshot.child(encodeFirebaseKey(newest)).val()

    if (!isCacheEntry(value))
      throw new Error(`Invalid cache entry in Firebase root ${root}`)

    return value
  }

  async function getFromFirebase(
    root: string,
    key: CacheKey,
  ): Promise<CacheEntry | null> {
    // Internal cache query: newest built stable release, not npm latest.
    if (key.version === LATEST_BUILT_CACHE_VERSION)
      return latestBuilt(root, key.name)

    return readExactEntry(root, key)
  }

  return {
    async get(key) {
      const cached = memoryCache.get(cacheKey(key))

      if (cached !== undefined) {
        debug('cache hit: memory')

        return cached
      }

      const result = await getFromFirebase(config.readKey, key)

      if (result !== null) {
        debug('cache hit: firebase (%s)', config.readKey)
        memoryCache.set(cacheKey(key), result, {
          ttl:
            key.version === LATEST_BUILT_CACHE_VERSION
              ? latestBuiltCacheTtlMs
              : 0,
        })

        return result
      }

      if (config.fallbackReadKey) {
        const fallbackResult = await getFromFirebase(
          config.fallbackReadKey,
          key,
        )

        if (fallbackResult !== null) {
          debug('cache hit: firebase fallback (%s)', config.fallbackReadKey)
          memoryCache.set(cacheKey(key), fallbackResult, {
            ttl:
              key.version === LATEST_BUILT_CACHE_VERSION
                ? latestBuiltCacheTtlMs
                : 0,
          })
        }

        return fallbackResult
      }

      return null
    },

    async set(key, result) {
      await firebase
        .database()
        .ref()
        .child(config.writeKey)
        .child(encodeFirebaseKey(key.name))
        .child(encodeFirebaseKey(key.version))
        .set(result)

      // Keep memory and durable storage write-through consistent.
      memoryCache.set(cacheKey(key), result)
      memoryCache.delete(
        cacheKey({ name: key.name, version: LATEST_BUILT_CACHE_VERSION }),
      )
    },
  }
}
