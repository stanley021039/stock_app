// ==UserScript==
// @name         Stock App ↔ Firstrade bridge
// @namespace    stock_app
// @version      1.0
// @description  Lets the local stock app (localhost:5173) read your Firstrade positions / realized P&L with your own logged-in browser session. Read-only.
// @match        http://localhost:5173/*
// @match        http://127.0.0.1:5173/*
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
//   /app/api/balances
// Nothing here stores, logs or forwards your credentials -- if you're not
// logged in to Firstrade in this browser, the sync just reports that.

(function () {
  'use strict'
  const BASE = 'https://invest.firstrade.com/app/api/'
  const PER_PAGE = 100

  document.documentElement.dataset.firstradeBridge = '1.0'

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
    const balances = await get('balances', { account })
    return { positions, realized, balances }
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
