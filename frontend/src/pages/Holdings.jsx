import { mergeFirstradeLots } from '../firstradeOrders.js'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api.js'

const REFRESH_MS = 30000
const DEFAULT_MANUAL_ACCOUNT = '中信'
const FT_AUTO_SYNC_MS = 10 * 60 * 1000 // opening the page re-syncs Firstrade if older than this

// TWD and USD are never added together -- every total is per currency.
const CURRENCIES = ['TWD', 'USD']
const CUR_LABEL = { TWD: '台幣', USD: '美元' }
const curOf = (r) => r.currency || 'TWD'
const fmtMoney = (x, cur = 'TWD') =>
  x == null
    ? '—'
    : cur === 'USD'
      ? x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : Math.round(x).toLocaleString()
const fmtSigned = (x, cur) => (x == null ? '—' : `${x >= 0 ? '+' : ''}${fmtMoney(x, cur)}`)
const fmtPrice = (x) => (x == null ? '—' : x.toLocaleString(undefined, { maximumFractionDigits: 2 }))
const fmtPct = (x) => (x == null ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`)
const cls = (x) => (x == null || x === 0 ? 'flat' : x > 0 ? 'up' : 'down')
const currenciesIn = (rows) => CURRENCIES.filter((c) => rows.some((r) => curOf(r) === c))

const localDate = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

function sumTotals(positions) {
  const cost = positions.reduce((s, p) => s + (p.cost || 0), 0)
  const value = positions.reduce((s, p) => s + (p.market_value || 0), 0)
  const pnl = positions.reduce((s, p) => s + (p.pnl || 0), 0)
  // % of gross cost: a short position's cost is negative and would flip the sign
  const gross = positions.reduce((s, p) => s + Math.abs(p.cost || 0), 0)
  return { cost, market_value: value, pnl, pnl_pct: gross ? (pnl / gross) * 100 : null }
}

// One card for all currencies, laid out in a single row: one group per
// currency (TWD / USD are never summed together). `children` are the Stat
// cells; `note` is an optional detail block shown under the row.
function CurrencyRows({ rows }) {
  const notes = rows.filter((r) => r.note)
  return (
    <div className="editor" style={{ marginBottom: 16, padding: '12px 16px' }}>
      <div style={{ display: 'flex', gap: 32, flexWrap: 'wrap', alignItems: 'flex-start' }}>
        {rows.map((r, i) => (
          <div
            key={r.cur}
            style={{
              display: 'flex', gap: 24, alignItems: 'flex-start',
              paddingLeft: i ? 32 : 0, borderLeft: i ? '1px solid var(--border)' : 'none',
            }}
          >
            <div style={{ paddingTop: 2, fontSize: 13, color: 'var(--muted)' }}>{CUR_LABEL[r.cur]}</div>
            {r.children}
          </div>
        ))}
      </div>
      {notes.map((r) => (
        <div key={r.cur} style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
          {r.note}
        </div>
      ))}
    </div>
  )
}

// Read-only inventory across accounts (backend/holdings.py): Sinopac live,
// brokers without an API (e.g. 中信) replayed from manually entered fills,
// and Firstrade via the Tampermonkey bridge. Display only -- not wired into
// the pair strategy's position state.
export default function Holdings() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)
  const [updatedAt, setUpdatedAt] = useState(null)
  const [account, setAccount] = useState('全部')
  // Bumped after a manual trade is added/deleted so the realized section
  // re-queries too.
  const [ledgerVersion, setLedgerVersion] = useState(0)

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

  const accounts = data?.accounts ?? []
  const positions = (data?.positions ?? []).filter((p) => account === '全部' || p.account === account)

  return (
    <div>
      <div className="section-title">
        <h2>庫存</h2>
        <button onClick={load} disabled={loading}>⟳ 重新整理</button>
      </div>

      <div style={{ color: 'var(--muted)', fontSize: 12, marginBottom: 12, lineHeight: 1.8 }}>
        <div>永豐為帳戶即時資料；中信等沒有 API 的帳戶，由下方手動輸入的買賣紀錄推算（移動平均成本）。股數以「股」計，每 {REFRESH_MS / 1000} 秒自動更新。</div>
        <div>台股損益皆已扣預估賣出手續費與證交稅，所以不會剛好等於「市值 − 成本」；Firstrade 免手續費、美股無證交稅，損益＝市值 − 成本；Firstrade 已實現損益由實際成交計算，包含空單回補。</div>
        <div>台幣、美元分開加總。不與配對策略的「目前配置」連動。</div>
      </div>

      <FirstradeSync
        ready={!!data}
        syncedAt={data?.firstrade?.synced_at}
        onSynced={() => {
          load()
          setLedgerVersion((v) => v + 1)
        }}
      />

      {error && <div className="toast err" style={{ marginBottom: 12 }}>{error}</div>}
      {data?.errors?.map((e) => (
        <div key={e} className="toast err" style={{ marginBottom: 12 }}>{e}</div>
      ))}
      {loading && !data && <div className="spinner">載入中…</div>}

      {accounts.length > 1 && (
        <div className="row" style={{ gap: 6, marginBottom: 12 }}>
          {['全部', ...accounts].map((a) => (
            <button key={a} className={account === a ? 'active' : ''} onClick={() => setAccount(a)}>{a}</button>
          ))}
        </div>
      )}

      {data && positions.length > 0 && (
        <CurrencyRows
          rows={currenciesIn(positions).map((cur) => {
            const rows = positions.filter((p) => curOf(p) === cur)
            const totals = sumTotals(rows)
            const curAccounts = accounts.filter((a) => rows.some((p) => p.account === a))
            return {
              cur,
              children: (
                <>
                  <Stat label="總成本" value={fmtMoney(totals.cost, cur)} />
                  <Stat label="總市值" value={fmtMoney(totals.market_value, cur)} />
                  <Stat
                    label="總損益"
                    value={fmtSigned(totals.pnl, cur)}
                    sub={fmtPct(totals.pnl_pct)}
                    valueCls={cls(totals.pnl)}
                  />
                </>
              ),
              note: account === '全部' && curAccounts.length > 1 && (
                <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.8 }}>
                  {curAccounts.map((a) => {
                    const t = sumTotals(rows.filter((p) => p.account === a))
                    return (
                      <div key={a}>
                        {a}：市值 {fmtMoney(t.market_value, cur)}，損益{' '}
                        <span className={cls(t.pnl)}>{fmtSigned(t.pnl, cur)}（{fmtPct(t.pnl_pct)}）</span>
                      </div>
                    )
                  })}
                </div>
              ),
            }
          })}
        />
      )}

      {data && (
        <div style={{ overflowX: 'auto' }}>
          <table>
            <thead>
              <tr>
                <th>帳戶</th>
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
              {positions.map((p) => (
                <tr key={`${p.account}-${p.code}`}>
                  <td style={{ color: 'var(--muted)' }}>
                    {p.account}
                    {curOf(p) !== 'TWD' && <span style={{ fontSize: 11 }}> ({curOf(p)})</span>}
                  </td>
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
                  <td style={{ textAlign: 'right' }}>{fmtMoney(p.cost, curOf(p))}</td>
                  <td style={{ textAlign: 'right' }}>{fmtMoney(p.market_value, curOf(p))}</td>
                  <td style={{ textAlign: 'right' }} className={cls(p.pnl)}>
                    {fmtSigned(p.pnl, curOf(p))}
                    <div style={{ fontSize: 12 }}>{fmtPct(p.pnl_pct)}</div>
                  </td>
                </tr>
              ))}
              {positions.length === 0 && (
                <tr><td colSpan={9} style={{ color: 'var(--muted)' }}>目前沒有庫存</td></tr>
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

      <RealizedSection refreshKey={ledgerVersion} />

      <ManualTradesSection
        onChange={() => {
          load()
          setLedgerVersion((v) => v + 1)
        }}
      />
    </div>
  )
}

// Asks the Tampermonkey bridge (tools/firstrade-bridge.user.js) to read
// Firstrade with this browser's own login, then hands the result to the
// backend. The page and the script only talk through DOM events: the
// script marks <html data-firstrade-bridge> so we know it's installed.
function requestFirstrade() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      document.removeEventListener('firstrade-sync-result', onResult)
      reject(new Error('Tampermonkey 腳本沒有回應（逾時）'))
    }, 60000)
    function onResult(e) {
      clearTimeout(timer)
      document.removeEventListener('firstrade-sync-result', onResult)
      try {
        resolve(JSON.parse(e.detail))
      } catch {
        reject(new Error('腳本回應格式錯誤'))
      }
    }
    document.addEventListener('firstrade-sync-result', onResult)
    document.dispatchEvent(new CustomEvent('firstrade-sync-request'))
  })
}

function FirstradeSync({ ready, syncedAt, onSynced }) {
  const [bridge, setBridge] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null) // { ok, text } | { login: true }
  const autoTried = useRef(false)

  useEffect(() => {
    const check = () => setBridge(!!document.documentElement.dataset.firstradeBridge)
    check()
    const t = setTimeout(check, 1500) // in case the script lands after first render
    return () => clearTimeout(t)
  }, [])

  async function sync() {
    setBusy(true)
    setMsg(null)
    try {
      const r = await requestFirstrade()
      if (!r.ok) {
        if (r.error === 'not_logged_in') {
          setMsg({ login: true })
          return
        }
        throw new Error(r.error)
      }
      const s = await api.syncFirstrade(r.data)
      setMsg({
        ok: true,
        text: `已同步 ${s.positions} 檔持股、${s.realized} 筆已實現損益`
          + (r.data.history ? `、${r.data.history.length} 筆帳戶紀錄` : '（腳本是舊版，請更新到 1.3 才能讀帳戶紀錄）')
          + (s.unregistered.length ? `（查不到報價、未加入股票清單：${s.unregistered.join(', ')}）` : ''),
      })
      onSynced()
    } catch (e) {
      setMsg({ ok: false, text: e.message })
    } finally {
      setBusy(false)
    }
  }

  // Opening the page syncs once if the last snapshot is stale.
  useEffect(() => {
    if (!bridge || !ready || autoTried.current) return
    autoTried.current = true
    const age = syncedAt ? Date.now() - new Date(syncedAt).getTime() : Infinity
    if (age > FT_AUTO_SYNC_MS) sync()
  }, [bridge, ready])

  return (
    <div className="editor" style={{ marginBottom: 12, fontSize: 12 }}>
      <div className="row" style={{ gap: 10, alignItems: 'center' }}>
        <b>Firstrade</b>
        <span style={{ color: 'var(--muted)' }}>
          {syncedAt ? `上次同步 ${new Date(syncedAt).toLocaleString('zh-TW', { hour12: false })}` : '尚未同步'}
        </span>
        {bridge ? (
          <button onClick={sync} disabled={busy}>{busy ? '同步中…' : '⟳ 同步 Firstrade'}</button>
        ) : (
          <span style={{ color: 'var(--muted)' }}>
            未偵測到 Tampermonkey 腳本（專案內 tools/firstrade-bridge.user.js）
          </span>
        )}
      </div>
      {msg?.login && (
        <div className="toast err" style={{ marginTop: 8 }}>
          Firstrade 未登入或登入已逾時，請先在這個瀏覽器
          <a href="https://invest.firstrade.com/" target="_blank" rel="noreferrer"> 登入 Firstrade </a>
          再按同步。
        </div>
      )}
      {msg && !msg.login && (
        <div className={`toast ${msg.ok ? 'ok' : 'err'}`} style={{ marginTop: 8 }}>{msg.text}</div>
      )}
    </div>
  )
}

// Realized PnL over a chosen date range (default: this year to date).
// Not auto-refreshed -- it only changes when a sale settles (or a manual
// fill is entered), so it loads on open, on re-query and on refreshKey.
function RealizedSection({ refreshKey }) {
  const [account, setAccount] = useState('')
  const [newestFirst, setNewestFirst] = useState(true)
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

  useEffect(() => { load() }, [refreshKey])

  const accounts = [...new Set([DEFAULT_MANUAL_ACCOUNT, '永豐', 'Firstrade',
    ...(data?.trades ?? []).map((r) => r.account)])]
  const filtered = (data?.trades ?? []).filter((r) => !account || r.account === account)
  const trades = mergeFirstradeLots(filtered)
  trades.sort((a, b) => {
    if (!a.date || !b.date) return Number(!a.date) - Number(!b.date)
    const direction = newestFirst ? -1 : 1
    if (a.date !== b.date) return direction * a.date.localeCompare(b.date)
    if (!a.time || !b.time) return Number(!a.time) - Number(!b.time)
    return direction * a.time.localeCompare(b.time)
  })
  // Older servers only return currency totals. Never show combined TWD costs for one broker.
  let totals = account ? data?.account_totals?.[account] : data?.totals
  if (account && data && !data.account_totals) {
    totals = {}
    for (const cur of currenciesIn(trades)) {
      const rows = trades.filter((r) => curOf(r) === cur)
      totals[cur] = data.trades.some((r) => curOf(r) === cur && r.account !== account)
        ? { pnl: rows.reduce((sum, r) => sum + (r.pnl ?? 0), 0) }
        : data.totals[cur]
    }
  }

  return (
    <div style={{ marginTop: 32 }}>
      <div className="section-title">
        <h2>每日已實現損益</h2>
        <span className="sym">點選日期展開交易明細</span>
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

      <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        {['', ...accounts].map((name) => (
          <button key={name} className={account === name ? 'active' : ''}
            aria-pressed={account === name} onClick={() => setAccount(name)}>
            {name || '全部'}
          </button>
        ))}
        {data && <span style={{ color: 'var(--muted)' }}>{trades.length} 筆</span>}
      </div>

      {error && <div className="toast err" style={{ marginBottom: 12 }}>{error}</div>}
      {data?.errors?.map((e) => (
        <div key={e} className="toast err" style={{ marginBottom: 12 }}>{e}</div>
      ))}

      {data && CURRENCIES.some((c) => totals?.[c]) && (
        <CurrencyRows
          rows={CURRENCIES.filter((c) => totals?.[c]).map((cur) => {
            const t = totals[cur]
            return {
              cur,
              children: (
                <>
                  <Stat label="買進成本" value={fmtMoney(t.buy_cost, cur)} />
                  <Stat label="賣出淨額" value={fmtMoney(t.sell_cost, cur)} />
                  <Stat
                    label="已實現損益"
                    value={fmtSigned(t.pnl, cur)}
                    sub={fmtPct(t.pnl_pct)}
                    valueCls={cls(t.pnl)}
                  />
                </>
              ),
            }
          })}
        />
      )}

      {data?.firstrade && (!account || account === 'Firstrade') && <FirstradeSummary s={data.firstrade} />}

      {data && (
        <DailyRealized trades={trades} accounts={account ? [account] : accounts}
          newestFirst={newestFirst} onSort={() => setNewestFirst(v => !v)} />
      )}

      <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 8 }}>
        金額皆已扣手續費與證交稅。永豐為券商回報的數字；手動帳戶以移動平均成本計算，與券商對帳單可能有幾元誤差。
        {data?.firstrade?.basis === 'reported'
          ? ' Firstrade 目前是券商報表的數字（含洗售調整），更新 Tampermonkey 腳本並重新同步後，會改用實際成交計算。'
          : ' Firstrade 由實際成交計算，每檔每天一列（做多與放空合計），留倉以先進先出配對，不受洗售調整影響；標「約」的是當天只留下部分買單、無法確定是哪幾筆，與留倉賣出那天之間的分配可能有誤差，合計不變。'}
      </div>
    </div>
  )
}

// Firstrade's own (tax-basis) figure next to ours, and the account's overall
// result, which needs no trade matching at all.
function FirstradeSummary({ s }) {
  if (s.basis !== 'fills') return null
  const usd = (x) => fmtSigned(x, 'USD')
  return (
    <div style={{ color: 'var(--muted)', fontSize: 12, lineHeight: 1.8, marginBottom: 12 }}>
      {s.account_pnl != null && (
        <div>
          Firstrade 帳戶總損益（至今）：
          <b className={cls(s.account_pnl)}>{usd(s.account_pnl)}{s.account_pnl_pct != null && `（${fmtPct(s.account_pnl_pct)}）`}</b>
          　＝ 總值 {fmtMoney(s.account_value, 'USD')} − 淨入金 {fmtMoney(s.net_deposits, 'USD')}，其中股息與利息等 {usd(s.income)}
        </div>
      )}
      <div>Firstrade 報表的已實現損益（此期間）：{usd(s.reported_pnl)}，與上方美元數字的差額來自洗售調整</div>
      {s.pending.length > 0 && (
        <div>{s.pending.join('、')} 的持股與帳戶紀錄不一致，可能是剛成交還沒入帳，入帳後重新同步即可</div>
      )}
    </div>
  )
}

function DailyRealized({ trades, accounts, newestFirst, onSort }) {
  const days = new Map()
  for (const trade of trades) {
    const date = trade.date || '日期不明'
    if (!days.has(date)) days.set(date, [])
    days.get(date).push(trade)
  }

  if (!days.size) return <p className="sym">這段期間沒有已實現的交易</p>
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
        <thead>
          <tr>
            <th aria-sort={newestFirst ? 'descending' : 'ascending'}>
              <button onClick={onSort}>平倉日期 {newestFirst ? '↓ 最新在上' : '↑ 最舊在上'}</button>
            </th>
            {accounts.map(name => (
              <th key={name} style={{ textAlign: 'right' }}>
                {name} · {name === 'Firstrade' ? 'USD' : 'TWD'}
              </th>
            ))}
            <th style={{ textAlign: 'right' }}>當日合計</th>
          </tr>
        </thead>
        {Array.from(days, ([date, rows]) => (
          <RealizedDay key={date} date={date} trades={rows} accounts={accounts} />
        ))}
      </table>
    </div>
  )
}

function DayPnl({ rows, showCurrency = false }) {
  if (!rows.length) return <span className="sym">—</span>
  return currenciesIn(rows).map(cur => {
    const group = rows.filter(r => curOf(r) === cur)
    if (group.some(r => r.pnl == null)) return <div key={cur}>{cur} 資料不全</div>
    const pnl = group.reduce((sum, r) => sum + Math.round(r.pnl * 100), 0) / 100
    return (
      <div key={cur} className={cls(pnl)}>
        {showCurrency && <span className="sym">{cur} </span>}
        {fmtSigned(pnl, cur)}
      </div>
    )
  })
}

// Total over average price; Sinopac rows only have the price.
function TradeAmount({ row, amount, price }) {
  return (
    <td style={{ textAlign: 'right' }}>
      {amount != null ? fmtMoney(amount, curOf(row)) : '—'}
      {price != null && <div className="sym">均價 {fmtPrice(price)}</div>}
    </td>
  )
}

function RealizedDay({ date, trades, accounts }) {
  const [open, setOpen] = useState(false)
  return (
    <tbody>
      <tr onClick={() => setOpen(v => !v)} style={{ background: open ? 'var(--panel-2)' : undefined }}>
        <td>
          <button aria-expanded={open} style={{ background: 'transparent', border: 0, padding: 0 }}>
            {open ? '▾' : '▸'}　{date}　<span className="sym">{trades.length} 筆</span>
          </button>
        </td>
        {accounts.map(name => (
          <td key={name} style={{ textAlign: 'right' }}>
            <DayPnl rows={trades.filter(r => r.account === name)} />
          </td>
        ))}
        <td style={{ textAlign: 'right', fontWeight: 600 }}>
          <DayPnl rows={trades} showCurrency />
        </td>
      </tr>
      {open && (
        <tr style={{ cursor: 'default', background: 'var(--panel)' }}>
          <td colSpan={accounts.length + 2}>
            <table>
              <thead>
                <tr>
                  <th>帳戶</th>
                  <th>股票</th>
                  <th style={{ textAlign: 'right' }}>平倉股數</th>
                  <th style={{ textAlign: 'right' }}>買進成本</th>
                  <th style={{ textAlign: 'right' }}>賣出淨額</th>
                  <th style={{ textAlign: 'right' }}>損益</th>
                </tr>
              </thead>
              <tbody>
                {trades.map((r, i) => (
                  <tr key={`${r.date}-${r.account}-${r.code}-${i}`}>
                    <td style={{ color: 'var(--muted)' }}>
                      {r.account}
                      {curOf(r) !== 'TWD' && <span style={{ fontSize: 11 }}> ({curOf(r)})</span>}
                    </td>
                    <td>
                      {r.symbol ? <Link to={`/stock/${encodeURIComponent(r.symbol)}`}>{r.name}</Link> : r.name}
                      <span className="sym" style={{ marginLeft: 6 }}>{r.code}</span>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      {r.quantity?.toLocaleString() ?? '—'}
                      {!!r.held && <div className="sym">收盤{r.held < 0 ? '空單' : ''}留倉 {Math.abs(r.held).toLocaleString()}</div>}
                    </td>
                    <TradeAmount row={r} amount={r.cost} price={r.cost != null && r.quantity ? r.cost / Math.abs(r.quantity) : null} />
                    <TradeAmount row={r} amount={r.proceeds} price={r.sell_price} />
                    <td style={{ textAlign: 'right' }} className={cls(r.pnl)}>
                      <span title={r.estimated ? '無法確定留倉的是當天哪幾筆買單' : undefined}>
                        {r.estimated && '約 '}{fmtSigned(r.pnl, curOf(r))}
                      </span>
                      <div style={{ fontSize: 12 }}>{fmtPct(r.pnl_pct)}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </td>
        </tr>
      )}
    </tbody>
  )
}

const emptyForm = () => ({
  account: DEFAULT_MANUAL_ACCOUNT,
  date: localDate(new Date()),
  code: '',
  side: 'buy',
  shares: '',
  price: '',
  fee: '',
  discount: '', // in 折 (6 = 6折); filled from the account's default
  note: '',
})

// 0.6 -> '6', 0.28 -> '2.8'
const toZhe = (d) => String(Math.round(d * 1000) / 100)

// Fill ledger for accounts without an API. Every buy/sell is entered here;
// holdings and realized PnL above are replayed from it on the backend.
function ManualTradesSection({ onChange }) {
  const [trades, setTrades] = useState([])
  const [form, setForm] = useState(emptyForm)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null) // { ok: bool, text }
  const [discounts, setDiscounts] = useState(null) // { accounts: {name: 0.6}, default_fee_discount }

  async function loadTrades() {
    try {
      setTrades(await api.getManualTrades())
    } catch (e) {
      setMsg({ ok: false, text: e.message })
    }
  }

  async function loadDiscounts() {
    try {
      const d = await api.getManualAccounts()
      setDiscounts(d)
      setForm((f) => (f.discount === '' ? { ...f, discount: defaultZhe(f.account, d) } : f))
    } catch (e) {
      setMsg({ ok: false, text: e.message })
    }
  }

  useEffect(() => { loadTrades(); loadDiscounts() }, [])

  function defaultZhe(account, d = discounts) {
    if (!d) return ''
    return toZhe(d.accounts[account] ?? d.default_fee_discount)
  }

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }))
  const setAccount = (e) => {
    const account = e.target.value
    setForm((f) => ({ ...f, account, discount: defaultZhe(account) }))
  }

  async function saveDefaultDiscount() {
    setMsg(null)
    try {
      await api.setManualAccountDiscount(form.account, Number(form.discount) / 10)
      await loadDiscounts()
      setMsg({ ok: true, text: `${form.account} 的預設手續費折數已設為 ${form.discount} 折` })
      onChange() // unrealized PnL's would-be selling fee uses it too
    } catch (err) {
      setMsg({ ok: false, text: err.message })
    }
  }

  const discountChanged = discounts && form.discount !== '' && form.discount !== defaultZhe(form.account)

  async function submit(e) {
    e.preventDefault()
    setBusy(true)
    setMsg(null)
    try {
      const t = await api.addManualTrade({
        account: form.account,
        date: form.date,
        code: form.code,
        side: form.side,
        shares: Number(form.shares),
        price: Number(form.price),
        fee: form.fee === '' ? null : Number(form.fee),
        fee_discount: form.discount === '' ? null : Number(form.discount) / 10,
        note: form.note || null,
      })
      setMsg({
        ok: true,
        text: `已新增：${t.date} ${t.side === 'buy' ? '買進' : '賣出'} ${t.name} ${t.shares.toLocaleString()} 股 @ ${fmtPrice(t.price)}，`
          + `${t.side === 'buy' ? '手續費' : '手續費＋稅'} ${fmtMoney(t.fee)}${t.fee_estimated ? '（估）' : ''}`,
      })
      // Keep account/date/side for entering several fills in a row.
      setForm((f) => ({ ...emptyForm(), account: f.account, date: f.date, side: f.side, discount: f.discount }))
      await loadTrades()
      onChange()
    } catch (err) {
      setMsg({ ok: false, text: err.message })
    } finally {
      setBusy(false)
    }
  }

  async function remove(t) {
    if (!confirm(`刪除 ${t.date} ${t.side === 'buy' ? '買進' : '賣出'} ${t.name} ${t.shares.toLocaleString()} 股？`)) return
    setMsg(null)
    try {
      await api.deleteManualTrade(t.id)
      await loadTrades()
      onChange()
    } catch (err) {
      setMsg({ ok: false, text: err.message })
    }
  }

  const accountOptions = [...new Set([DEFAULT_MANUAL_ACCOUNT, ...trades.map((t) => t.account)])]

  return (
    <div style={{ marginTop: 32 }}>
      <div className="section-title">
        <h2>手動帳戶買賣紀錄</h2>
      </div>

      <form onSubmit={submit} className="editor" style={{ marginBottom: 12 }}>
        <div className="row" style={{ gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <Field label="帳戶">
            <input list="manual-accounts" value={form.account} onChange={setAccount} style={{ width: 70 }} required />
            <datalist id="manual-accounts">
              {accountOptions.map((a) => <option key={a} value={a} />)}
            </datalist>
          </Field>
          <Field label="成交日">
            <input type="date" value={form.date} max={localDate(new Date())} onChange={set('date')} required />
          </Field>
          <Field label="代號">
            <input value={form.code} onChange={set('code')} placeholder="2330" style={{ width: 80 }} required />
          </Field>
          <Field label="買賣">
            <select value={form.side} onChange={set('side')}>
              <option value="buy">買進</option>
              <option value="sell">賣出</option>
            </select>
          </Field>
          <Field label="股數">
            <input type="number" min="1" step="1" value={form.shares} onChange={set('shares')} placeholder="1000 = 1張" style={{ width: 100 }} required />
          </Field>
          <Field label="成交價">
            <input type="number" min="0" step="any" value={form.price} onChange={set('price')} style={{ width: 90 }} required />
          </Field>
          <Field label={form.side === 'buy' ? '手續費' : '手續費＋證交稅'}>
            <input type="number" min="0" step="any" value={form.fee} onChange={set('fee')} placeholder="留空自動估" style={{ width: 100 }} />
          </Field>
          <Field label="手續費折數">
            <div className="row" style={{ gap: 4, alignItems: 'center' }}>
              <input
                type="number" min="0.1" max="10" step="0.1" value={form.discount} onChange={set('discount')}
                style={{ width: 60 }} disabled={form.fee !== ''} title={form.fee !== '' ? '已填手續費，不需估算' : ''}
              />
              <span>折</span>
              {discountChanged && (
                <button type="button" onClick={saveDefaultDiscount} title={`之後 ${form.account} 預設用 ${form.discount} 折`}>
                  設為預設
                </button>
              )}
            </div>
          </Field>
          <Field label="備註">
            <input value={form.note} onChange={set('note')} style={{ width: 120 }} />
          </Field>
          <button type="submit" className="active" disabled={busy}>{busy ? '新增中…' : '新增'}</button>
        </div>
        <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 8 }}>
          手續費留空會以 0.1425% × 折數估算（賣出另加證交稅 0.3%，ETF 0.1%），對帳單上有實際金額的話建議直接填。
          折數會依帳戶自動帶入預設值；帳戶的預設折數也用來估算庫存損益裡「賣出時」的手續費。
          第一次輸入的新代號會自動加入並下載歷史股價。
        </div>
      </form>

      {msg && <div className={`toast ${msg.ok ? 'ok' : 'err'}`} style={{ marginBottom: 12 }}>{msg.text}</div>}

      <div style={{ overflowX: 'auto' }}>
        <table>
          <thead>
            <tr>
              <th>成交日</th>
              <th>帳戶</th>
              <th>股票</th>
              <th>買賣</th>
              <th style={{ textAlign: 'right' }}>股數</th>
              <th style={{ textAlign: 'right' }}>成交價</th>
              <th style={{ textAlign: 'right' }}>手續費／稅</th>
              <th>備註</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {trades.map((t) => (
              <tr key={t.id}>
                <td>{t.date}</td>
                <td style={{ color: 'var(--muted)' }}>{t.account}</td>
                <td>
                  <Link to={`/stock/${encodeURIComponent(t.symbol)}`}>{t.name}</Link>
                  <span className="sym" style={{ marginLeft: 6 }}>{t.symbol.split('.')[0]}</span>
                </td>
                <td className={t.side === 'buy' ? 'up' : 'down'}>{t.side === 'buy' ? '買進' : '賣出'}</td>
                <td style={{ textAlign: 'right' }}>{t.shares.toLocaleString()}</td>
                <td style={{ textAlign: 'right' }}>{fmtPrice(t.price)}</td>
                <td style={{ textAlign: 'right' }}>
                  {fmtMoney(t.fee)}
                  {t.fee_estimated ? <span style={{ color: 'var(--muted)', fontSize: 12 }}>（估）</span> : null}
                </td>
                <td style={{ color: 'var(--muted)' }}>{t.note}</td>
                <td>
                  <button onClick={() => remove(t)} title="刪除這筆紀錄">✕</button>
                </td>
              </tr>
            ))}
            {trades.length === 0 && (
              <tr><td colSpan={9} style={{ color: 'var(--muted)' }}>還沒有紀錄</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function Field({ label, children }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--muted)' }}>
      {label}
      {children}
    </label>
  )
}

function Stat({ label, value, sub, valueCls }) {
  return (
    <div style={{ minWidth: 96 }}>
      <div style={{ color: 'var(--muted)', fontSize: 12 }}>{label}</div>
      <div className={valueCls} style={{ fontSize: 20, fontWeight: 600 }}>{value}</div>
      {sub && <div className={valueCls} style={{ fontSize: 12 }}>{sub}</div>}
    </div>
  )
}
