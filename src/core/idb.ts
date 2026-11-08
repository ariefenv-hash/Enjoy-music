/**
 * idb.ts — 本地曲库 IndexedDB 封装（#2 实时持久化数据层）
 *
 * 存储纪律（#2 议题 §五）：
 * - 音频 Blob 只进 IndexedDB（localStorage 上限 ~5MB，一首 mp3 就几 MB）
 * - React state 只存 TrackMeta（id/name/size/mime/addedAt），不持有 Blob/File 引用副本，
 *   播放/分析时按 id 从 IDB 现取，避免大文件双份驻留内存
 * - 播放列表顺序与当前选中项（轻量 id 序列）走 localStorage，改动即写
 * - 分析结果（SongProject）随曲目入 IDB results store（键=trackId）：
 *   本卡交付数据层 + 切歌命中直接载入（#2 一期建议⑤原文）；
 *   缓存键细化 / 失效规则 / 强制重分析入口归 #3 车道
 */

const DB_NAME = 'enjoy-music'
const DB_VERSION = 1
const STORE_TRACKS = 'tracks'
const STORE_RESULTS = 'results'

/** 曲目元数据（Blob 不在此结构内，按 id 现取） */
export interface TrackMeta {
  id: string
  name: string
  size: number
  mime: string
  addedAt: number
}

/** 打开（升级建 store；onupgradeneeded 内索引声明） */
function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_TRACKS)) {
        db.createObjectStore(STORE_TRACKS, { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains(STORE_RESULTS)) {
        db.createObjectStore(STORE_RESULTS, { keyPath: 'trackId' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB 打开失败'))
  })
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务失败'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务中止'))
  })
}

function genId(): string {
  return `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/** 写入一首曲目（Blob 入库，返回元数据；同 id 覆盖） */
export async function putTrack(blob: Blob, name: string, id?: string): Promise<TrackMeta> {
  const trackId = id ?? genId()
  const meta: TrackMeta = { id: trackId, name, size: blob.size, mime: blob.type || 'audio/mpeg', addedAt: Date.now() }
  const db = await openDb()
  try {
    const tx = db.transaction(STORE_TRACKS, 'readwrite')
    tx.objectStore(STORE_TRACKS).put({ ...meta, blob })
    await txDone(tx)
  } finally {
    db.close()
  }
  return meta
}

/** 全量曲目元数据（不含 Blob） */
export async function listTracks(): Promise<TrackMeta[]> {
  const db = await openDb()
  try {
    return await new Promise<TrackMeta[]>((resolve, reject) => {
      const req = db.transaction(STORE_TRACKS, 'readonly').objectStore(STORE_TRACKS).getAll()
      req.onsuccess = () => resolve((req.result as (TrackMeta & { blob?: Blob })[]).map(({ blob: _blob, ...m }) => m))
      req.onerror = () => reject(req.error ?? new Error('IndexedDB 读取失败'))
    })
  } finally {
    db.close()
  }
}

/** 按 id 现取音频 Blob（播放/分析时调用，避免常驻内存） */
export async function getTrackBlob(id: string): Promise<Blob | null> {
  const db = await openDb()
  try {
    return await new Promise<Blob | null>((resolve, reject) => {
      const req = db.transaction(STORE_TRACKS, 'readonly').objectStore(STORE_TRACKS).get(id)
      req.onsuccess = () => {
        const row = req.result as (TrackMeta & { blob?: Blob }) | undefined
        resolve(row?.blob ?? null)
      }
      req.onerror = () => reject(req.error ?? new Error('IndexedDB 读取失败'))
    })
  } finally {
    db.close()
  }
}

/** 删除曲目（含关联分析结果——#3：前缀删除，覆盖该 trackId 全部 settings 档位复合键条目） */
export async function deleteTrack(id: string): Promise<void> {
  const db = await openDb()
  try {
    const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const req = db.transaction(STORE_RESULTS, 'readonly').objectStore(STORE_RESULTS).getAllKeys()
      req.onsuccess = () => resolve(req.result as IDBValidKey[])
      req.onerror = () => reject(req.error ?? new Error('IndexedDB 读取失败'))
    })
    const tx = db.transaction([STORE_TRACKS, STORE_RESULTS], 'readwrite')
    tx.objectStore(STORE_TRACKS).delete(id)
    for (const k of keys) {
      if (String(k).split('|')[0] === id) tx.objectStore(STORE_RESULTS).delete(k)
    }
    await txDone(tx)
  } finally {
    db.close()
  }
}

/** 写入分析结果（keyPath trackId；SongProject 纯 JSON 可结构化克隆）
 *  #3：键语义升级为复合键（resultKey 产出），settings 四字段任一变化即新条目不串档 */
export async function putResult(trackId: string, project: unknown): Promise<void> {
  const db = await openDb()
  try {
    const tx = db.transaction(STORE_RESULTS, 'readwrite')
    tx.objectStore(STORE_RESULTS).put({ trackId, project, savedAt: Date.now() })
    await txDone(tx)
  } finally {
    db.close()
  }
}

/** 读分析结果条目（含 savedAt 供「已载入缓存（分析于 X）」提示；无则 null）
 *  #3：与 getResult 二选一，命中提示需要 savedAt，统一走本函数 */
export async function getResultEntry<T = unknown>(
  trackId: string,
): Promise<{ project: T; savedAt: number } | null> {
  const db = await openDb()
  try {
    return await new Promise<{ project: T; savedAt: number } | null>((resolve, reject) => {
      const req = db.transaction(STORE_RESULTS, 'readonly').objectStore(STORE_RESULTS).get(trackId)
      req.onsuccess = () => {
        const row = req.result as { trackId: string; project: T; savedAt?: number } | undefined
        resolve(row ? { project: row.project, savedAt: row.savedAt ?? 0 } : null)
      }
      req.onerror = () => reject(req.error ?? new Error('IndexedDB 读取失败'))
    })
  } finally {
    db.close()
  }
}

/** 读分析结果（无则 null；纯结果便捷封装） */
export async function getResult<T = unknown>(trackId: string): Promise<T | null> {
  const entry = await getResultEntry<T>(trackId)
  return entry?.project ?? null
}

/** 全量已分析 trackId 集（列表「已分析」标记用，不读结果内容）
 *  #3：复合键体系下返回**前缀集**（split('|')[0] 去重）——任意 settings 档位有缓存即标记，
 *  精确命中仍由调用方按当前 resultKey 查询 */
export async function listAnalyzedIds(): Promise<Set<string>> {
  const db = await openDb()
  try {
    return await new Promise<Set<string>>((resolve, reject) => {
      const req = db.transaction(STORE_RESULTS, 'readonly').objectStore(STORE_RESULTS).getAllKeys()
      req.onsuccess = () => resolve(new Set((req.result as IDBValidKey[]).map((k) => String(k).split('|')[0])))
      req.onerror = () => reject(req.error ?? new Error('IndexedDB 读取失败'))
    })
  } finally {
    db.close()
  }
}

// ---------- 播放列表序列与选中项（轻量，localStorage 改动即写） ----------

/** #3 分析结果复合缓存键：`trackId|preset|model|lang|v|lyricsHash`
 *  - 议题 §五失效规则口径：model 档位（preset+customModel）/ language / vocalEnhance / lyricsText
 *    四字段一起进键，任一变化自动走新缓存条目，最简单且不串档；
 *  - 主键保留 trackId（比议题 §二 fileName+size+duration 建议键更强：同 trackId 的 Blob 本体
 *    不可变，内容恒定，「同名不同曲」天然区分——内容采样不再需要，等价性论证入交付帖）；
 *  - lyricsText 用 djb2 十六进制摘要（整篇歌词不直接入键，防键过长）。
 *  - demo 内置演示数据用恒定键 `${trackId}|demo`（非真实分析产物，settings 无关，恒命中） */
export function resultKey(
  trackId: string,
  s: { preset: string; customModel: string; language: string; vocalEnhance: boolean },
  lyricsText: string | null,
): string {
  let h = 5381
  const text = lyricsText ?? ''
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0
  return `${trackId}|${s.preset}|${s.customModel}|${s.language}|${s.vocalEnhance ? 'v' : 'nv'}|${h.toString(16)}`
}

const PLAYLIST_KEY = 'md3-karaoke-playlist'

export interface PlaylistState {
  /** 展示顺序（trackId 数组） */
  order: string[]
  /** 当前选中项 */
  currentId: string | null
}

export function loadPlaylistState(): PlaylistState {
  try {
    const raw = localStorage.getItem(PLAYLIST_KEY)
    if (raw) {
      const p = JSON.parse(raw) as PlaylistState
      if (Array.isArray(p.order)) return { order: p.order.map(String), currentId: p.currentId ? String(p.currentId) : null }
    }
  } catch {}
  return { order: [], currentId: null }
}

export function savePlaylistState(order: string[], currentId: string | null): void {
  try {
    localStorage.setItem(PLAYLIST_KEY, JSON.stringify({ order, currentId } satisfies PlaylistState))
  } catch {}
}
