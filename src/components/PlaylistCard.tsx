/**
 * PlaylistCard — 本地曲库列表（#2 一期建议④：可点选切歌、显示名称/大小/是否已分析）
 * 删除即时落盘（IDB + 序列），切歌由 App.selectTrack 承接（命中缓存直接载入）。
 * a11y：行容器不再携带 role=button（button 内嵌套 interactive 违反 ARIA、
 * accessible name 会把子按钮 aria-label 并入父名导致命中歧义）——
 * 切歌与移除拆为两个独立 button，各自带明确 aria-label。
 */
import type { TrackMeta } from '../core/idb'

interface Props {
  tracks: TrackMeta[]
  currentId: string | null
  analyzedIds: Set<string>
  onSelect: (id: string) => void
  onRemove: (id: string) => void
  onImportClick: () => void
}

function fmtSize(n: number): string {
  return n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1024).toFixed(0)} KB`
}

export function PlaylistCard({ tracks, currentId, analyzedIds, onSelect, onRemove, onImportClick }: Props) {
  if (tracks.length === 0) return null
  return (
    <div className="m-card" style={{ padding: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <div className="t-label" style={{ color: 'var(--md-onSurfaceVariant)' }}>
          本地曲库（{tracks.length}）
        </div>
        <button className="m-btn m-btn--text" style={{ padding: '4px 8px', minHeight: 0 }} onClick={onImportClick}>
          追加
        </button>
      </div>
      <ul role="list" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
        {tracks.map((t) => {
          const active = t.id === currentId
          return (
            <li
              key={t.id}
              style={{
                display: 'flex', alignItems: 'center', gap: 4, padding: '4px 6px', borderRadius: 10,
                background: active ? 'var(--md-surfaceContainerHighest, rgba(128,128,128,0.14))' : 'transparent',
              }}
            >
              <button
                onClick={() => onSelect(t.id)}
                aria-label={`切歌到 ${t.name}${active ? '（当前）' : ''}`}
                style={{
                  flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px',
                  border: 'none', background: 'transparent', cursor: 'pointer', textAlign: 'left', borderRadius: 8,
                }}
              >
                <span style={{ fontSize: 18, color: active ? 'var(--md-primary)' : 'var(--md-onSurfaceVariant)' }}>
                  {active ? 'graphic_eq' : 'music_note'}
                </span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span
                    className="t-body"
                    style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--md-onSurface)' }}
                  >
                    {t.name}
                  </span>
                  <span className="t-label" style={{ display: 'block', color: 'var(--md-onSurfaceVariant)', marginTop: 2 }}>
                    {fmtSize(t.size)}
                    {analyzedIds.has(t.id) ? ' · 已分析' : ' · 未分析'}
                  </span>
                </span>
              </button>
              <button
                aria-label={`移除曲目 ${t.name}`}
                title="从曲库移除"
                onClick={() => onRemove(t.id)}
                style={{
                  border: 'none', background: 'transparent', cursor: 'pointer', padding: 6, borderRadius: 8,
                  color: 'var(--md-onSurfaceVariant)', fontSize: 15, lineHeight: 1, flexShrink: 0,
                }}
              >
                ✕
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
