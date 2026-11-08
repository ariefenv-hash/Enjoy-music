import { useEffect, useRef, useState } from 'react'
import { AnalysisPanelDone, AnalysisPanelRunning } from './components/AnalysisPanel'
import { EditDialog } from './components/EditDialog'
import { LyricsStage } from './components/LyricsStage'
import { PlayerBar } from './components/PlayerBar'
import { PlaylistCard } from './components/PlaylistCard'
import { SettingsSheet } from './components/SettingsSheet'
import { TopBar } from './components/TopBar'
import { UploadPanel } from './components/UploadPanel'
import { asrEngine, detectWebGPU } from './core/asr/engine'
import {
  deleteTrack, getTrackBlob, getResultEntry, listAnalyzedIds, listTracks, loadPlaylistState,
  putResult, putTrack, resultKey, savePlaylistState, type TrackMeta,
} from './core/idb'
import { parseLyricsFile, serializeEnhancedLrc, type LyricLine } from './core/lyrics'
import { Playback } from './core/player'
import { analyze } from './core/pipeline'
import { DEFAULT_SETTINGS, type AnalysisProgress, type AppSettings, type SongProject } from './types'
import { applyTheme, extractPaletteFromImage } from './theme'

const SETTINGS_KEY = 'md3-karaoke-settings'

function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) }
  } catch {}
  return { ...DEFAULT_SETTINGS }
}

export default function App() {
  const [settings, setSettings] = useState<AppSettings>(loadSettings)
  const [webgpu, setWebgpu] = useState<boolean | null>(null)
  // #2 多曲导入：曲库元数据（Blob 只存 IndexedDB，state 不持引用副本——存储纪律 §五）
  const [tracks, setTracks] = useState<TrackMeta[]>([])
  const [currentId, setCurrentId] = useState<string | null>(null)
  const [analyzedIds, setAnalyzedIds] = useState<Set<string>>(new Set())
  /** #3：缓存命中时记 savedAt，供「已载入缓存（分析于 X）」提示（开始新分析/未命中即清） */
  const [cacheHitAt, setCacheHitAt] = useState<number | null>(null)
  const [lyricsText, setLyricsText] = useState<string | null>(null)
  const [lyricsName, setLyricsName] = useState<string | null>(null)
  const [project, setProject] = useState<SongProject | null>(null)
  const [progress, setProgress] = useState<AnalysisProgress | null>(null)
  const [analyzing, setAnalyzing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [playing, setPlaying] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const cancelRef = useRef({ aborted: false })
  const hydratedRef = useRef(false) // #2：曲库从 IDB 恢复完成前不落盘（防 mount 空值覆写已有曲库）
  const playbackRef = useRef<Playback | null>(null)
  if (!playbackRef.current) playbackRef.current = new Playback()
  const playback = playbackRef.current
  const currentTrack = tracks.find((t) => t.id === currentId) ?? null

  // 主题
  useEffect(() => {
    applyTheme(settings.seed, settings.mode, settings.customPalette)
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
  }, [settings])

  const handleWallpaper = async (f: File) => {
    setError(null)
    try {
      const palette = await extractPaletteFromImage(f)
      setSettings((s) => ({ ...s, seed: 'custom', customPalette: palette }))
    } catch (e) {
      setError(`壁纸配色失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // WebGPU 检测 + worker 预热（提前触发依赖加载，避免分析中途被 vite reload 打断）
  useEffect(() => {
    void detectWebGPU().then(setWebgpu)
    asrEngine.warmup()
  }, [])

  // 播放状态
  useEffect(() => playback.onState(() => setPlaying(playback.playing)), [playback])

  // #2 播放列表顺序 + 当前选中项实时落盘（改动即写，不等关闭）
  // 水合守卫：mount 首挂（tracks=[]）不得覆写 localStorage 里已有的曲库序列
  useEffect(() => {
    if (!hydratedRef.current) return
    savePlaylistState(tracks.map((t) => t.id), currentId)
  }, [tracks, currentId])

  // #2 二期：启动时恢复上次曲库（音频从 IDB 读，不要求用户重选；不自动播——浏览器自动播放限制）
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const metas = await listTracks()
        if (cancelled) return
        const saved = loadPlaylistState()
        const byId = new Map(metas.map((m) => [m.id, m]))
        const orderIdx = new Map(saved.order.map((id, i) => [id, i]))
        // 序列内的按保存顺序，序列外的（旧版本遗留）按入库时间排尾
        const ordered = [...metas].sort((a, b) => {
          const ia = orderIdx.has(a.id) ? orderIdx.get(a.id)! : Number.MAX_SAFE_INTEGER
          const ib = orderIdx.has(b.id) ? orderIdx.get(b.id)! : Number.MAX_SAFE_INTEGER
          return ia !== ib ? ia - ib : a.addedAt - b.addedAt
        })
        setTracks(ordered)
        setAnalyzedIds(await listAnalyzedIds())
        const restoreId = saved.currentId && byId.has(saved.currentId)
          ? saved.currentId
          : ordered[0]?.id ?? null
        if (restoreId) await selectTrack(restoreId, { autoplay: false })
        hydratedRef.current = true // 恢复完成后开启落盘（此后改动即写）
      } catch {
        /* 曲库恢复失败不阻塞首屏（隐私模式 IDB 不可用等） */
      } finally {
        hydratedRef.current = true // 恢复异常也开启落盘（空曲库态为合法初态）
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 全屏拖拽上传
  useEffect(() => {
    const over = (e: DragEvent) => {
      e.preventDefault()
      if (e.dataTransfer?.types?.includes('Files')) setDragOver(true)
    }
    const leave = (e: DragEvent) => {
      if (e.relatedTarget == null) setDragOver(false)
    }
    const drop = (e: DragEvent) => {
      e.preventDefault()
      setDragOver(false)
      // #2 多文件：全量读取而非 [0]
      const fs = Array.from(e.dataTransfer?.files ?? []).filter((f) => f.type.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|flac|aac|opus|webm)$/i.test(f.name))
      if (fs.length) void handlePickAudioFiles(fs)
    }
    window.addEventListener('dragover', over)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', drop)
    return () => {
      window.removeEventListener('dragover', over)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', drop)
    }
  }, [])

  /** #2 多曲导入：全部入库（Blob 即写 IDB），首个若无选中则选中；state 只存元数据 */
  const handlePickAudioFiles = async (files: File[] | FileList) => {
    setError(null)
    const list = Array.from(files)
    if (!list.length) return
    const added: TrackMeta[] = []
    for (const f of list) {
      try {
        added.push(await putTrack(f, f.name))
      } catch {
        setError(`曲目「${f.name}」入库失败（IndexedDB 不可用或空间不足）`)
      }
    }
    if (added.length) {
      setTracks((prev) => [...prev, ...added])
      void refreshAnalyzedIds()
      if (!currentId) await selectTrack(added[0].id, { autoplay: false })
    }
  }

  const refreshAnalyzedIds = async () => {
    try { setAnalyzedIds(await listAnalyzedIds()) } catch { /* 无阻化 */ }
  }

  /** #2 切歌：Blob 按 id 从 IDB 现取；已有缓存结果直接载入（一期建议⑤，数据层归 #3 车道细化） */
  const selectTrack = async (id: string, opts: { autoplay?: boolean } = {}) => {
    setError(null)
    setCurrentId(id)
    setProject(null)
    setProgress(null)
    try {
      const blob = await getTrackBlob(id)
      if (!blob) {
        setError('曲目音频读取失败（可能已被浏览器清理 IndexedDB 数据）')
        return
      }
      await playback.load(blob)
      // #3：切歌两级查询——demo 内置演示数据恒定键优先（settings 无关恒命中，原版 demo 体验零回归），
      // 其余曲目按当前 settings 精确复合键查（settings 变更后旧结果不误载入）
      const entry =
        (await getResultEntry<SongProject>(`${id}|demo`)) ??
        (await getResultEntry<SongProject>(resultKey(id, settings, lyricsText)))
      if (entry && isProjectValid(entry.project)) {
        setProject(entry.project)
        setCacheHitAt(entry.savedAt)
        if (opts.autoplay) void playback.play()
      } else {
        setCacheHitAt(null)
      }
    } catch (e) {
      setError(`切歌失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** 缓存结果有效性兜底（缺核心字段即视为无效，不直接载入；失效规则细化归 #3 车道） */
  const isProjectValid = (p: SongProject | null | undefined): p is SongProject =>
    !!p && Array.isArray(p.lines) && typeof p.duration === 'number' && !!p.meta

  /** #2 移除曲目：IDB（含关联结果）+ 序列即时落盘；删当前项则选中邻位 */
  const removeTrack = async (id: string) => {
    try {
      await deleteTrack(id)
    } catch { /* IDB 不可用时仍清理 UI 序列 */ }
    // 闭包快照而非 updater 内做副作用（React setState updater 必须纯函数）
    const idx = tracks.findIndex((t) => t.id === id)
    const next = tracks.filter((t) => t.id !== id)
    setTracks(next)
    if (id === currentId) {
      const neighbor = next[Math.min(idx, next.length - 1)] ?? null
      if (neighbor) void selectTrack(neighbor.id, { autoplay: false })
      else {
        setCurrentId(null)
        setProject(null)
      }
    }
    void refreshAnalyzedIds()
  }

  const handlePickLyrics = async (f: File) => {
    setError(null)
    const text = await f.text()
    setLyricsText(text)
    setLyricsName(f.name)
  }

  /** #3 分析入口：非 force 先按当前 settings 复合键查缓存，命中直接载入不跑 Whisper（§四原文）；
   *  未命中走 analyze() → 成功写入新键条目。force = 强制重新分析（AnalysisPanel 入口，跳过命中查询，
   *  新条目覆盖同键）；settings 四字段任一变化自动走新缓存条目（§五失效规则） */
  const startAnalysis = async (opts: { force?: boolean } = {}) => {
    if (!currentId || analyzing) return
    setError(null)
    if (!opts.force) {
      try {
        const hit = await getResultEntry<SongProject>(resultKey(currentId, settings, lyricsText))
        if (hit && isProjectValid(hit.project)) {
          setProject(hit.project)
          setCacheHitAt(hit.savedAt)
          void playback.play()
          return
        }
      } catch { /* IDB 不可用时直接走真实分析 */ }
    }
    setCacheHitAt(null)
    setAnalyzing(true)
    setProgress(null)
    cancelRef.current = { aborted: false }
    try {
      const blob = await getTrackBlob(currentId)
      if (!blob) throw new Error('音频读取失败（IndexedDB）')
      const p = await analyze(
        { file: blob, fileName: currentTrack?.name ?? 'audio', lyricsText: lyricsText ?? undefined, settings },
        { onProgress: setProgress, signal: cancelRef.current },
      )
      setProject(p)
      // #2/#3：分析成功即随曲目入库（复合键 = trackId + settings 四字段摘要，切歌/刷新/重开命中直接复现）
      await putResult(resultKey(currentId, settings, lyricsText), p)
      void refreshAnalyzedIds()
      void playback.play()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (msg !== 'cancelled') setError(`分析失败：${msg}`)
    } finally {
      setAnalyzing(false)
    }
  }

  const cancelAnalysis = () => {
    cancelRef.current.aborted = true
    setAnalyzing(false)
    setProgress(null)
  }

  const loadDemo = async () => {
    try {
      setError(null)
      // BASE_URL 兼容子路径部署（如 GitHub Pages /Enjoy-music/）
      const base = import.meta.env.BASE_URL
      const [mp3, lrcText] = await Promise.all([
        fetch(`${base}demo/demo.mp3`).then((r) => r.blob()),
        fetch(`${base}demo/demo.elrc`).then((r) => r.text()),
      ])
      const lines = parseLyricsFile(lrcText).map((l, i) => ({ ...l, index: i }))
      // #2：演示曲同样入曲库持久化（刷新后仍在曲库且已分析）
      const meta = await putTrack(mp3, 'demo.mp3（演示曲）')
      setTracks((prev) => [...prev.filter((t) => t.id !== meta.id), meta])
      setCurrentId(meta.id)
      await playback.load(mp3)
      const demoProject: SongProject = {
        fileName: 'demo.mp3（演示曲）',
        duration: playback.duration || 32.5,
        lines,
        meta: {
          model: '-',
          modelLabel: '演示数据（实测词级）',
          language: 'zh',
          device: 'wasm',
          wordTimestamps: 'native',
          source: 'demo',
          elapsedMs: 0,
          audioSec: playback.duration || 32.5,
          voicedSec: playback.duration || 32.5,
          stages: {},
          createdAt: Date.now(),
        },
      }
      setProject(demoProject)
      // #3：demo 内置演示数据用恒定键 `${id}|demo`（非真实分析产物 settings 无关恒命中）
      await putResult(`${meta.id}|demo`, demoProject)
      void refreshAnalyzedIds()
      await playback.play()
    } catch {
      setError('演示曲加载失败')
    }
  }

  const exportLrc = () => {
    if (!project) return
    const text = serializeEnhancedLrc(project.lines, project.fileName)
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${project.fileName.replace(/\.[^.]+$/, '')}.lrc`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 3000)
  }

  const deviceLabel =
    webgpu == null ? '检测设备中…' : webgpu ? 'WebGPU 已就绪' : 'WASM 模式'

  const showUpload = !analyzing && !project
  const lineStarts = project?.lines.map((l) => l.start) ?? []

  return (
    <div className="app">
      <TopBar
        mode={settings.mode}
        onToggleMode={() => setSettings((s) => ({ ...s, mode: s.mode === 'dark' ? 'light' : 'dark' }))}
        onOpenSettings={() => setSettingsOpen(true)}
        deviceLabel={deviceLabel}
      />

      <div className="main">
        <section className="stage">
          <LyricsStage
            lines={project?.lines ?? []}
            getTime={() => playback.time()}
            playing={playing}
            onSeekWord={(w) => playback.seek(Math.max(0, w.start - 0.02))}
            onSeekLine={(l) => playback.seek(Math.max(0, l.start - 0.05))}
            emptyHint={
              showUpload
                ? '从右侧上传一首歌曲开始分析，或直接播放演示曲体验逐字跟随。'
                : '上传音频后将自动分析出逐字时间轴。'
            }
          />
        </section>

        <aside className="side">
          {/* #2 本地曲库：点选切歌（缓存命中直接载入）· 移除即时落盘 */}
          <PlaylistCard
            tracks={tracks}
            currentId={currentId}
            analyzedIds={analyzedIds}
            onSelect={(id) => void selectTrack(id, { autoplay: false })}
            onRemove={(id) => void removeTrack(id)}
            onImportClick={() => {
              // 追加导入：触发隐藏 input（复用 UploadPanel audioRef 语义）——直接派发到全局 picker
              const input = document.createElement('input')
              input.type = 'file'
              input.accept = 'audio/*,.mp3,.wav,.m4a,.flac,.ogg,.aac'
              input.multiple = true
              input.style.display = 'none'
              input.onchange = () => {
                const fs = Array.from(input.files ?? [])
                if (fs.length) void handlePickAudioFiles(fs)
                input.remove()
              }
              document.body.appendChild(input)
              input.click()
            }}
          />
          {error && (
            <div className="m-card" style={{ border: '1px solid var(--md-error)', color: 'var(--md-onSurface)' }}>
              {error}
            </div>
          )}
          {analyzing && progress && (
            <AnalysisPanelRunning progress={progress} fileName={currentTrack?.name ?? ''} onCancel={cancelAnalysis} />
          )}
          {project && !analyzing && (
            <>
              {/* #3：缓存命中提示（§四 UI 可感知——避免用户以为没生效） */}
              {cacheHitAt != null && (
                <div className="m-card" style={{ border: '1px solid var(--md-primary)', color: 'var(--md-onSurface)' }}>
                  已载入缓存（分析于 {new Date(cacheHitAt).toLocaleString()}）· 可点下方「强制重新分析」
                </div>
              )}
              <AnalysisPanelDone
                project={project}
                deviceLabel={deviceLabel}
                onReanalyze={() => void startAnalysis({ force: true })}
                onExportLrc={exportLrc}
              />
              <button className="m-btn m-btn--outlined" style={{ justifyContent: 'center' }} onClick={() => setProject(null)}>
                上传 / 分析新歌曲
              </button>
            </>
          )}
          {showUpload && (
            <UploadPanel
              settings={settings}
              onSettings={(patch) => setSettings((s) => ({ ...s, ...patch }))}
              audioName={currentTrack?.name ?? null}
              audioSize={currentTrack?.size ?? null}
              lyricsName={lyricsName}
              onPickAudio={(files) => void handlePickAudioFiles(files)}
              onPickLyrics={(f) => void handlePickLyrics(f)}
              onStart={() => void startAnalysis()}
              canStart={!!currentId && !analyzing}
              onDemo={() => void loadDemo()}
            />
          )}
          {project && !analyzing && (
            <div className="m-card" style={{ padding: 16 }}>
              <div className="t-label" style={{ color: 'var(--md-onSurfaceVariant)', marginBottom: 8 }}>音频信息</div>
              <div className="t-body" style={{ wordBreak: 'break-all' }}>{currentTrack?.name ?? project.fileName}</div>
              {currentTrack?.size != null && (
                <div className="t-body" style={{ color: 'var(--md-onSurfaceVariant)', marginTop: 4 }}>
                  {currentTrack.size > 1048576 ? `${(currentTrack.size / 1048576).toFixed(1)} MB` : `${(currentTrack.size / 1024).toFixed(0)} KB`}
                </div>
              )}
              {lyricsName && (
                <div className="t-body" style={{ color: 'var(--md-onSurfaceVariant)', marginTop: 4 }}>
                  歌词来源：{lyricsName}
                </div>
              )}
            </div>
          )}
        </aside>
      </div>

      <PlayerBar
        playback={playback}
        title={project?.fileName ?? currentTrack?.name ?? '未加载音频'}
        lineStarts={lineStarts}
        playing={playing}
        onDownloadLrc={exportLrc}
        onEdit={() => setEditOpen(true)}
        canExport={!!project && project.meta.source !== 'demo'}
      />

      <SettingsSheet
        open={settingsOpen}
        settings={settings}
        onChange={(patch) => setSettings((s) => ({ ...s, ...patch }))}
        onClose={() => setSettingsOpen(false)}
        webgpuAvailable={webgpu === true}
        onPickWallpaper={(f) => void handleWallpaper(f)}
      />

      <EditDialog
        open={editOpen}
        lines={project?.lines ?? []}
        onClose={() => setEditOpen(false)}
        onSave={(lines: LyricLine[]) => {
          if (!project) return
          const next: SongProject = { ...project, lines, meta: { ...project.meta, source: project.meta.source === 'demo' ? 'demo' : project.meta.source } }
          setProject(next)
          if (currentId) void putResult(resultKey(currentId, settings, lyricsText), next) // #2/#3：编辑即写回当前 settings 档位复合键
        }}
      />

      {dragOver && (
        <div className="global-drag">
          <div className="global-drag__card">
            <div className="stage-empty__art" style={{ width: 72, height: 72, borderRadius: 24 }}>
              ⬆
            </div>
            松开手指，上传音频文件
          </div>
        </div>
      )}
    </div>
  )
}
