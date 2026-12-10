import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api } from '../api.js'
import { TriggerList } from './LiteTriggers.jsx'
import { useDragReorder } from '../lib/useDragReorder.js'

const POLL_MS = 15000

const fmtPrice = (x) => (x == null ? '—' : x.toLocaleString(undefined, { maximumFractionDigits: 2 }))
const fmtChangePct = (x) => (x == null ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`)
const changeCls = (x) => (x == null ? 'flat' : x > 0 ? 'up' : x < 0 ? 'down' : 'flat')

// Which markets the quotes tab shows, each as its own section. Remembered
// per browser (a viewing preference, not app state); defaults to all.
const MARKETS = [{ key: 'TW', label: '台股' }, { key: 'US', label: '美股' }]
const MARKETS_PREF_KEY = 'pip.markets'
const marketOf = (r) => r.market || 'TW'

function loadMarkets() {
  try {
    const v = JSON.parse(localStorage.getItem(MARKETS_PREF_KEY))
    if (Array.isArray(v)) return MARKETS.map((m) => m.key).filter((k) => v.includes(k))
  } catch { /* fall through to the default */ }
  return MARKETS.map((m) => m.key)
}

function saveMarkets(keys) {
  try { localStorage.setItem(MARKETS_PREF_KEY, JSON.stringify(keys)) } catch { /* not persisted, still applied */ }
}

// Header button that opens a Document Picture-in-Picture mini window
// (Chrome/Edge only) -- always on top, even over other apps. Lives in the
// app header rather than any one page so it keeps working whichever tab is
// open; it does its own polling, and only while the window is open. The
// PiP window has no script of its own: content is rendered into it from
// here via a portal.
export default function PipLauncher() {
  const supported = typeof window !== 'undefined' && 'documentPictureInPicture' in window
  const [pipWindow, setPipWindow] = useState(null)
  const [tab, setTab] = useState('quotes')
  const [trackedRows, setTrackedRows] = useState([])
  const [live, setLive] = useState(null)
  const [lastPollAt, setLastPollAt] = useState(null)
  const [error, setError] = useState(null)
  const [markets, setMarkets] = useState(loadMarkets)

  function changeMarkets(keys) {
    setMarkets(keys)
    saveMarkets(keys)
  }

  useEffect(() => {
    if (!pipWindow) return
    let cancelled = false
    async function poll() {
      try {
        const [rows, lv, us] = await Promise.all([
          api.getTrackedSymbols(), api.getPairStrategyLiteLive(), api.getUsMarketStatus().catch(() => null),
        ])
        if (cancelled) return
        setTrackedRows(rows)
        setLive({ ...lv, us_market_open: !!us?.open })
        setLastPollAt(new Date())
        setError(null)
      } catch (e) {
        if (!cancelled) setError(e.message)
      }
    }
    poll()
    const t = setInterval(poll, POLL_MS)
    return () => { cancelled = true; clearInterval(t) }
  }, [pipWindow])

  // Close it if the whole app unmounts (e.g. HMR), so it isn't orphaned.
  useEffect(() => () => pipWindow?.close(), [pipWindow])

  // A drag in the PiP reorders just one section (one market's non-hidden
  // symbols) -- slot those back into the full list in place, leaving every
  // other row (hidden, or the other market) where it was.
  async function reorderTracked(nextSection, inSection) {
    const queue = [...nextSection]
    const next = trackedRows.map((r) => (inSection(r) ? queue.shift() : r))
    setTrackedRows(next) // optimistic
    try {
      setTrackedRows(await api.setTrackedOrder(next.map((r) => r.symbol)))
    } catch (e) {
      setError(e.message)
    }
  }

  async function open() {
    try {
      const w = await window.documentPictureInPicture.requestWindow({ width: 300, height: 420 })
      // Fresh document -- copy the app's stylesheets over so the panel
      // looks the same (CSS vars, .up/.down colors, fonts).
      for (const sheet of document.styleSheets) {
        try {
          const style = w.document.createElement('style')
          style.textContent = [...sheet.cssRules].map((r) => r.cssText).join('\n')
          w.document.head.appendChild(style)
        } catch {
          if (sheet.href) {
            const link = w.document.createElement('link')
            link.rel = 'stylesheet'
            link.href = sheet.href
            w.document.head.appendChild(link)
          }
        }
      }
      w.document.title = '看盤小視窗'
      w.document.body.style.margin = '0'
      w.addEventListener('pagehide', () => setPipWindow(null))
      setPipWindow(w)
    } catch (e) {
      setError(e.message)
    }
  }

  if (!supported) return null

  return (
    <>
      <button
        onClick={pipWindow ? () => pipWindow.close() : open}
        className={pipWindow ? 'active' : ''}
        title="開一個永遠在最上層的小視窗（切到別的程式也看得到）"
      >
        {pipWindow ? '關閉子母視窗' : '子母視窗'}
      </button>
      {pipWindow && createPortal(
        <PipPanel
          tab={tab}
          onTab={setTab}
          trackedRows={trackedRows}
          onReorder={reorderTracked}
          markets={markets}
          onMarkets={changeMarkets}
          live={live}
          lastPollAt={lastPollAt}
          error={error}
        />,
        pipWindow.document.body,
      )}
    </>
  )
}

function PipPanel({ tab, onTab, trackedRows, onReorder, markets, onMarkets, live, lastPollAt, error }) {
  const liveResults = live?.results ?? []
  const triggerCount = liveResults.filter((r) => r.entered_today || r.reset_today).length
  const tabStyle = (active) => ({
    flex: 1, padding: '4px 0', fontSize: 12,
    ...(active ? {} : { background: 'transparent', color: 'var(--muted)' }),
  })
  const status = error
    ? `⚠ ${error}`
    : live && !live.quote_service_ok
      ? '⚠ 即時報價服務連不上'
      : live?.market_open
        ? '台股盤中・每15秒更新'
        : live?.us_market_open ? '美股盤中・每15秒更新' : '非交易時間'
  return (
    <div style={{
      padding: 10, minHeight: '100vh', boxSizing: 'border-box',
      borderLeft: `4px solid ${triggerCount ? '#30a46c' : 'var(--border)'}`,
    }}>
      <div className="row" style={{ gap: 4, marginBottom: 8, flexWrap: 'nowrap' }}>
        <button className={tab === 'quotes' ? 'active' : ''} style={tabStyle(tab === 'quotes')} onClick={() => onTab('quotes')}>
          即時漲跌
        </button>
        <button className={tab === 'signals' ? 'active' : ''} style={tabStyle(tab === 'signals')} onClick={() => onTab('signals')}>
          觸發訊號{triggerCount > 0 && <span className="up"> ({triggerCount})</span>}
        </button>
      </div>

      {tab === 'quotes' ? (
        <>
          {markets.length === 0 && <div style={{ color: 'var(--muted)', fontSize: 13 }}>請從右下角選單勾選要顯示的市場</div>}
          {MARKETS.filter((m) => markets.includes(m.key)).map((m) => {
            const inSection = (r) => !r.pip_hidden && marketOf(r) === m.key
            return (
              <div key={m.key} style={{ marginBottom: 8 }}>
                <div style={{ color: 'var(--muted)', fontSize: 11, borderBottom: '1px solid var(--border)', marginBottom: 2 }}>
                  {m.label}
                </div>
                <TrackedQuoteList
                  rows={trackedRows.filter(inSection)}
                  onReorder={(next) => onReorder(next, inSection)}
                  emptyText={`沒有追蹤中的${m.label}`}
                />
              </div>
            )
          })}
        </>
      ) : (
        <TriggerList liveResults={liveResults} />
      )}

      <div className="row" style={{ marginTop: 10, gap: 6, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'nowrap' }}>
        <span style={{ color: 'var(--muted)', fontSize: 11 }}>
          {status}
          {lastPollAt && `・${lastPollAt.toLocaleTimeString('zh-TW', { hour12: false })}`}
        </span>
        {tab === 'quotes' && <MarketPicker selected={markets} onChange={onMarkets} />}
      </div>
    </div>
  )
}

// "南亞科 Nanya Tech" -> "南亞科": keep just the Chinese name when there is
// one -- the symbols table stores both for search.
const shortName = (name) => {
  const head = (name || '').split(' ')[0]
  return /[一-鿿]/.test(head) ? head : name
}

// Multi-select dropdown (checkboxes) for the markets to show. Rendered
// inside the PiP document, so the outside-click listener goes on that
// document, not the main window's.
function MarketPicker({ selected, onChange }) {
  const [open, setOpen] = useState(false)
  const ref = useRef(null)

  useEffect(() => {
    if (!open) return
    const doc = ref.current?.ownerDocument
    const onDown = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    doc?.addEventListener('mousedown', onDown)
    return () => doc?.removeEventListener('mousedown', onDown)
  }, [open])

  const toggle = (key) => {
    const next = selected.includes(key) ? selected.filter((k) => k !== key) : [...selected, key]
    onChange(MARKETS.map((m) => m.key).filter((k) => next.includes(k)))
  }
  const label = MARKETS.filter((m) => selected.includes(m.key)).map((m) => m.label).join('、') || '未選擇市場'

  return (
    <div ref={ref} style={{ position: 'relative', flexShrink: 0 }}>
      <button onClick={() => setOpen((o) => !o)} style={{ fontSize: 11, padding: '1px 8px' }}>
        {label} ▴
      </button>
      {/* sits in the bottom-right corner, so the menu opens upward */}
      {open && (
        <div style={{
          position: 'absolute', bottom: '100%', right: 0, zIndex: 10, marginBottom: 2, minWidth: 110, padding: '4px 0',
          background: 'var(--panel-2)', border: '1px solid var(--border)', borderRadius: 6,
          boxShadow: '0 4px 12px rgba(0,0,0,.4)',
        }}>
          {MARKETS.map((m) => (
            <label key={m.key} style={{ display: 'flex', gap: 6, alignItems: 'center', padding: '3px 10px', fontSize: 12, cursor: 'pointer' }}>
              <input type="checkbox" checked={selected.includes(m.key)} onChange={() => toggle(m.key)} />
              {m.label}
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

function TrackedQuoteList({ rows, onReorder, emptyText }) {
  const reorder = useDragReorder(rows, (r) => r.symbol, onReorder)
  if (rows.length === 0) return <div style={{ color: 'var(--muted)', fontSize: 13 }}>{emptyText}</div>
  return (
    <table style={{ width: '100%', fontSize: 13 }}>
      <tbody>
        {rows.map((r) => {
          const pct = r.quote?.change_pct
          return (
            <tr key={r.symbol} {...reorder.rowProps(r)}>
              <td {...reorder.handleProps(r)} style={{ ...reorder.handleProps(r).style, padding: '3px 2px' }}>⋮⋮</td>
              <td style={{ padding: '3px 4px' }}>{shortName(r.name)}</td>
              <td style={{ padding: '3px 4px', textAlign: 'right' }}>{fmtPrice(r.quote?.price)}</td>
              <td style={{ padding: '3px 4px', textAlign: 'right', width: 64 }} className={changeCls(pct)}>
                {fmtChangePct(pct)}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
