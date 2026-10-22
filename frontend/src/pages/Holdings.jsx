import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api.js'

const REFRESH_MS = 30000

const fmtMoney = (x) => (x == null ? '—' : Math.round(x).toLocaleString())
const fmtPrice = (x) => (x == null ? '—' : x.toLocaleString(undefined, { maximumFractionDigits: 2 }))
const fmtPct = (x) => (x == null ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`)
const cls = (x) => (x == null || x === 0 ? 'flat' : x > 0 ? 'up' : 'down')

// Read-only view of the Sinopac account's inventory (backend/holdings.py).
// Display only -- not wired into the pair strategy's position state, since
// part of the real portfolio lives at other brokers/accounts.
export default function Holdings() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)
  const [updatedAt, setUpdatedAt] = useState(null)

  async function load() {
    try {
      setData(await api.getHoldings())
      setUpdatedAt(new Date())
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
    const t = setInterval(load, REFRESH_MS)
    return () => clearInterval(t)
  }, [])

  const totals = data?.totals

  return (
    <div>
      <div className="section-title">
        <h2>庫存（永豐帳戶）</h2>
        <button onClick={load} disabled={loading}>⟳ 重新整理</button>
      </div>

      <div style={{ color: 'var(--muted)', fontSize: 12, marginBottom: 12, lineHeight: 1.8 }}>
        <div>僅顯示永豐帳戶的庫存（零股以「股」計），每 {REFRESH_MS / 1000} 秒自動更新。</div>
        <div>目前不與配對策略的「目前配置」連動——實際持股還有一部分在其他帳戶。</div>
        <div>損益為永豐回報的數字（已扣預估手續費與證交稅），所以不會剛好等於「市值 − 成本」。</div>
      </div>

      {error && <div className="toast err" style={{ marginBottom: 12 }}>{error}</div>}
      {loading && !data && <div className="spinner">載入中…</div>}

      {totals && (
        <div className="editor" style={{ display: 'flex', gap: 40, flexWrap: 'wrap', marginBottom: 16 }}>
          <Stat label="總成本" value={fmtMoney(totals.cost)} />
          <Stat label="總市值" value={fmtMoney(totals.market_value)} />
          <Stat
            label="總損益"
            value={`${totals.pnl >= 0 ? '+' : ''}${fmtMoney(totals.pnl)}`}
            sub={fmtPct(totals.pnl_pct)}
            valueCls={cls(totals.pnl)}
          />
        </div>
      )}

      {data && (
        <div style={{ overflowX: 'auto' }}>
          <table>
            <thead>
              <tr>
                <th>股票</th>
                <th style={{ textAlign: 'right' }}>股數</th>
                <th style={{ textAlign: 'right' }}>成本均價</th>
                <th style={{ textAlign: 'right' }}>現價</th>
                <th style={{ textAlign: 'right' }}>今日漲跌</th>
                <th style={{ textAlign: 'right' }}>成本</th>
                <th style={{ textAlign: 'right' }}>市值</th>
                <th style={{ textAlign: 'right' }}>損益</th>
              </tr>
            </thead>
            <tbody>
              {data.positions.map((p) => (
                <tr key={p.code}>
                  <td>
                    {p.symbol ? (
                      <Link to={`/stock/${encodeURIComponent(p.symbol)}`}>{p.name}</Link>
                    ) : (
                      p.name
                    )}
                    <span className="sym" style={{ marginLeft: 6 }}>{p.code}</span>
                  </td>
                  <td style={{ textAlign: 'right' }}>{p.quantity.toLocaleString()}</td>
                  <td style={{ textAlign: 'right' }}>{fmtPrice(p.avg_cost)}</td>
                  <td style={{ textAlign: 'right' }}>{fmtPrice(p.last_price)}</td>
                  <td style={{ textAlign: 'right' }} className={cls(p.day_change_pct)}>{fmtPct(p.day_change_pct)}</td>
                  <td style={{ textAlign: 'right' }}>{fmtMoney(p.cost)}</td>
                  <td style={{ textAlign: 'right' }}>{fmtMoney(p.market_value)}</td>
                  <td style={{ textAlign: 'right' }} className={cls(p.pnl)}>
                    {p.pnl == null ? '—' : `${p.pnl >= 0 ? '+' : ''}${fmtMoney(p.pnl)}`}
                    <div style={{ fontSize: 12 }}>{fmtPct(p.pnl_pct)}</div>
                  </td>
                </tr>
              ))}
              {data.positions.length === 0 && (
                <tr><td colSpan={8} style={{ color: 'var(--muted)' }}>目前沒有庫存</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {updatedAt && (
        <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 8 }}>
          最後更新：{updatedAt.toLocaleTimeString('zh-TW', { hour12: false })}
        </div>
      )}

      <RealizedSection />
    </div>
  )
}

const localDate = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

// Realized PnL over a chosen date range (default: this year to date).
// Not auto-refreshed -- it only changes when a sale settles, so it loads
// on open and whenever the range is re-queried.
function RealizedSection() {
  const today = new Date()
  const [begin, setBegin] = useState(`${today.getFullYear()}-01-01`)
  const [end, setEnd] = useState(localDate(today))
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)

  async function load(b = begin, e = end) {
    setLoading(true)
    setError(null)
    try {
      setData(await api.getRealizedPnl(b, e))
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  const t = data?.totals

  return (
    <div style={{ marginTop: 32 }}>
      <div className="section-title">
        <h2>已實現損益</h2>
      </div>

      <div className="row" style={{ gap: 8, alignItems: 'center', marginBottom: 12 }}>
        <input type="date" value={begin} max={end} onChange={(e) => setBegin(e.target.value)} />
        <span style={{ color: 'var(--muted)' }}>～</span>
        <input type="date" value={end} min={begin} onChange={(e) => setEnd(e.target.value)} />
        <button className="active" onClick={() => load()} disabled={loading || !begin || !end}>
          {loading ? '查詢中…' : '查詢'}
        </button>
        <button
          onClick={() => {
            const b = `${today.getFullYear()}-01-01`, e = localDate(today)
            setBegin(b); setEnd(e); load(b, e)
          }}
          disabled={loading}
        >
          今年
        </button>
      </div>

      {error && <div className="toast err" style={{ marginBottom: 12 }}>{error}</div>}

      {t && (
        <div className="editor" style={{ display: 'flex', gap: 40, flexWrap: 'wrap', marginBottom: 16 }}>
          <Stat label="買進成本" value={fmtMoney(t.buy_cost)} />
          <Stat label="賣出淨額" value={fmtMoney(t.sell_cost)} />
          <Stat
            label="已實現損益"
            value={t.pnl == null ? '—' : `${t.pnl >= 0 ? '+' : ''}${fmtMoney(t.pnl)}`}
            sub={fmtPct(t.pnl_pct)}
            valueCls={cls(t.pnl)}
          />
        </div>
      )}

      {data && (
        <div style={{ overflowX: 'auto' }}>
          <table>
            <thead>
              <tr>
                <th>日期</th>
                <th>股票</th>
                <th style={{ textAlign: 'right' }}>股數</th>
                <th style={{ textAlign: 'right' }}>賣出價</th>
                <th style={{ textAlign: 'right' }}>損益</th>
              </tr>
            </thead>
            <tbody>
              {data.trades.map((r, i) => (
                <tr key={`${r.date}-${r.code}-${i}`}>
                  <td>{r.date}</td>
                  <td>
                    {r.symbol ? <Link to={`/stock/${encodeURIComponent(r.symbol)}`}>{r.name}</Link> : r.name}
                    <span className="sym" style={{ marginLeft: 6 }}>{r.code}</span>
                  </td>
                  <td style={{ textAlign: 'right' }}>{r.quantity?.toLocaleString() ?? '—'}</td>
                  <td style={{ textAlign: 'right' }}>{fmtPrice(r.sell_price)}</td>
                  <td style={{ textAlign: 'right' }} className={cls(r.pnl)}>
                    {r.pnl == null ? '—' : `${r.pnl >= 0 ? '+' : ''}${fmtMoney(r.pnl)}`}
                    <div style={{ fontSize: 12 }}>{fmtPct(r.pnl_pct)}</div>
                  </td>
                </tr>
              ))}
              {data.trades.length === 0 && (
                <tr><td colSpan={5} style={{ color: 'var(--muted)' }}>這段期間沒有已實現的交易</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 8 }}>
        金額為永豐回報的數字，已扣手續費與證交稅；僅含永豐帳戶。
      </div>
    </div>
  )
}

function Stat({ label, value, sub, valueCls }) {
  return (
    <div>
      <div style={{ color: 'var(--muted)', fontSize: 12 }}>{label}</div>
      <div className={valueCls} style={{ fontSize: 20, fontWeight: 600 }}>{value}</div>
      {sub && <div className={valueCls} style={{ fontSize: 12 }}>{sub}</div>}
    </div>
  )
}
