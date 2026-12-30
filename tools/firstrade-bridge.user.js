// ==UserScript==
// @name         Stock App ↔ Firstrade bridge
// @namespace    stock_app
// @version      1.4
// @description  Lets the local stock app (localhost:5173) read your Firstrade positions / realized P&L with your own logged-in browser session. Read-only.
// @match        http://localhost:5173/*
// @match        http://127.0.0.1:5173/*
// @match        https://invest.firstrade.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      invest.firstrade.com
// @run-at       document-start
// ==/UserScript==

// How it works: the 庫存 page dispatches `firstrade-sync-request` on
// document; this script (running inside the extension, which may send
// cross-site requests with your Firstrade cookies) GETs Firstrade's own
// web-app JSON API and answers with `firstrade-sync-result` carrying the
// raw items as a JSON string. The app then posts them to its own backend.
//
// Only GET requests to these read-only endpoints are ever made:
//   /app/api/accounts, /app/api/positions, /app/api/gain-loss/realized,
//   /app/api/balances, /app/api/account/history
// Nothing here stores, logs or forwards your credentials -- if you're not
// logged in to Firstrade in this browser, the sync just reports that.

(function () {
  'use strict'
  const BASE = 'https://invest.firstrade.com/app/api/'
  // The API's maximum. Rows that tie on the sort column are not returned in
  // a stable order across pages, so smaller pages repeat some and drop others.
  const PER_PAGE = 1000

  // Order Status is a live view. Keep only closing order metadata in Tampermonkey.
  const cacheKey = 'closing-orders-v1'
  const eastern = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  })

  function parseOrder(text) {
    const row = text.normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/g, '').replace(/\s+/g, ' ').replace(/,/g, '')
    const m = row.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})\s*(上午|下午)?\s*(\d{1,2}):(\d\d):(\d\d)[^\d]{0,20}?(Buy\s*Close|買回|回補|賣出|Sell)\s+(\d+(?:\.\d+)?)\s*([A-Z][A-Z.\-]*)\b.*?(?:已成交|Filled)\s*@\s*\$?([\d.]+)/i)
    if (!m || /部分成交|partially filled/i.test(row)) return null
    const [, y, month, day, period, hour, minute, second, side, qty, ticker, price] = m
    const h = period ? Number(hour) % 12 + (period === '下午' ? 12 : 0) : Number(hour)
    const local = new Date(+y, month - 1, +day, h, +minute, +second)
    const [date, time] = eastern.format(local).split(' ')
    return { date: date.replaceAll('-', ''), time, symbol: ticker.toUpperCase(),
      quantity: /^(賣出|sell)$/i.test(side) ? +qty : -qty, price: +price }
  }

  function captureOrders() {
    if (!location.pathname.startsWith('/app/order-status')) return
    const rows = [...document.querySelectorAll('tr, [role="row"], .ag-row')]
    const orders = rows.map(row => parseOrder(row.innerText || '')).filter(Boolean)
    if (document.body) {
      const blocks = document.body.innerText.split(/(?=\d{4}\/\d{1,2}\/\d{1,2}\s*(?:上午|下午)?\s*\d{1,2}:\d\d:\d\d)/)
      for (const block of blocks) {
        const order = parseOrder(block)
        if (order) orders.push(order)
      }
    }
    if (!orders.length) return
    const saved = GM_getValue(cacheKey, {})
    const cutoff = String(new Date().getFullYear() - 1) + '0101'
    for (const date of Object.keys(saved)) if (date < cutoff) delete saved[date]
    for (const order of orders) {
      const bucket = saved[order.date] ||= []
      if (!bucket.some(o => o.time === order.time && o.symbol === order.symbol &&
        o.quantity === order.quantity && o.price === order.price)) bucket.push(order)
    }
    GM_setValue(cacheKey, saved)
    let badge = document.getElementById('stock-app-order-count')
    if (!badge) {
      badge = document.createElement('div')
      badge.id = 'stock-app-order-count'
      badge.style.cssText = 'position:fixed;bottom:6px;left:6px;background:#183044;color:white;padding:5px 10px;border-radius:6px;z-index:9999;pointer-events:none;font-size:12px'
      document.body.append(badge)
    }
    const count = new Set(orders.map(o => JSON.stringify(o))).size
    const label = 'Stock App 已讀取 ' + count + ' 筆平倉訂單'
    if (badge.textContent !== label) badge.textContent = label
  }

  // A single fill can close several lots. Require a unique price match and
  // the full signed quantity, so ambiguous or incomplete groups stay untimed.
  function attachTimes(realized, saved) {
    const groups = new Map()
    for (const r of realized) {
      const date = String(r.closeDate).replaceAll('-', '')
      const qty = Number(r.quantity)
      const price = Number(qty < 0 ? r.cost : r.netProcess) / Math.abs(qty)
      const matches = (saved[date] || []).filter(o =>
        o.symbol === String(r.symbol).trim().toUpperCase() &&
        Math.sign(o.quantity) === Math.sign(qty) &&
        Math.abs(o.price - price) <= 0.011)
      if (matches.length !== 1) continue
      const order = matches[0]
      if (!groups.has(order)) groups.set(order, [])
      groups.get(order).push(r)
    }
    for (const [order, lots] of groups) {
      const total = lots.reduce((sum, r) => sum + Number(r.quantity), 0)
      if (Math.abs(total - order.quantity) > 1e-8) continue
      for (const r of lots) r.orderUpdateET = order.time
    }
  }

  if (location.hostname === 'invest.firstrade.com') {
    window.addEventListener("load", captureOrders)
    setTimeout(captureOrders, 1500)
    let timer
    const observer = new MutationObserver(() => {
      if (timer || !location.pathname.startsWith('/app/order-status')) return
      timer = setTimeout(() => { timer = null; captureOrders() }, 600)
    })
    observer.observe(document, { childList: true, subtree: true, characterData: true })
    return
  }

  document.documentElement.dataset.firstradeBridge = '1.4'

  function get(path, params) {
    const url = BASE + path + (params ? '?' + new URLSearchParams(params) : '')
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        headers: { Accept: 'application/json' },
        timeout: 20000,
        onload: (r) => {
          let body = null
          try { body = JSON.parse(r.responseText) } catch { /* login page HTML etc. */ }
          if (r.status === 401 || r.status === 403 || body === null) {
            reject(new Error('not_logged_in'))
          } else if (body.error && body.statusCode === 401) {
            reject(new Error('not_logged_in'))
          } else if (r.status >= 400 || (body.error && !Array.isArray(body.items))) {
            reject(new Error(`${path}: ${body.message || r.status}`))
          } else {
            resolve(body)
          }
        },
        onerror: () => reject(new Error(`${path}: network error`)),
        ontimeout: () => reject(new Error(`${path}: timeout`)),
      })
    })
  }

  // First page with the endpoint's own defaults; further pages only when the
  // response says there are more (`pages` / `total`).
  async function allPages(path, params) {
    const first = await get(path, params)
    const items = [...(first.items || [])]
    const lastPage = first.pages || (first.total && first.perPage ? Math.ceil(first.total / first.perPage) : 1)
    for (let page = 2; page <= Math.min(lastPage, 50); page++) {
      const r = await get(path, { ...params, page: String(page) })
      items.push(...(r.items || []))
    }
    return items
  }

  // Every account entry (fills, dividends, transfers) of last year and this
  // year. The API returns a day's rows in a different order on every call, so
  // paging could drop or repeat some: read a year in one request, or month by
  // month if it doesn't fit.
  async function historyRange(account, params) {
    const r = await get('account/history', [['per_page', PER_PAGE], ['page', 1], ['account', account], ...params])
    if (!Array.isArray(r.items)) throw new Error(`帳戶紀錄：${r.message || '格式不符'}`)
    return { items: r.items, complete: r.items.length >= (r.total || 0) }
  }

  async function history(account) {
    const today = eastern.format(new Date()).slice(0, 10)
    const thisYear = Number(today.slice(0, 4))
    const items = []
    for (const [range, year] of [['ly', thisYear - 1], ['ytd', thisYear]]) {
      const whole = await historyRange(account, [['range', range]])
      if (whole.complete) {
        items.push(...whole.items)
        continue
      }
      for (let m = 1; m <= 12; m++) {
        const mm = String(m).padStart(2, '0')
        const from = `${year}-${mm}-01`
        if (from > today) break
        const last = `${year}-${mm}-${new Date(year, m, 0).getDate()}`
        const to = last > today ? today : last // a future end date is rejected
        const part = await historyRange(account, [['range', 'cust'], ['range_arr', from], ['range_arr', to]])
        if (!part.complete) throw new Error(`帳戶紀錄：${year}-${mm} 超過 ${PER_PAGE} 筆，無法完整讀取`)
        items.push(...part.items)
      }
    }
    return { items, from: `${thisYear - 1}-01-01` }
  }

  async function sync() {
    const accounts = (await get('accounts')).accounts || []
    if (!accounts.length) throw new Error('Firstrade 沒有可讀的帳戶')
    const account = (accounts.find((a) => a.default) || accounts[0]).account

    const positions = await allPages('positions', { account })
    const realized = []
    for (const year of ['current', 'last']) {
      realized.push(...await allPages('gain-loss/realized', {
        account, year, realized_flag: 'R', term_flag: 'L,S,X', sort: 'asc', sort_col: 'symbol',
        per_page: String(PER_PAGE), page: '1',
      }))
    }
    attachTimes(realized, GM_getValue(cacheKey, {}))
    const balances = await get('balances', { account })
    const hist = await history(account)
    return { positions, realized, balances, history: hist.items, history_from: hist.from }
  }

  document.addEventListener('firstrade-sync-request', async () => {
    let result
    try {
      result = { ok: true, data: await sync() }
    } catch (e) {
      result = { ok: false, error: e.message }
    }
    // A string crosses the extension/page boundary reliably; objects may not.
    document.dispatchEvent(new CustomEvent('firstrade-sync-result', { detail: JSON.stringify(result) }))
  })
})()
