'use strict';

// Market capitalization service.
//
// Goal: real market-cap data for the graph node sizing feature, with NO
// mandatory API key. Strategy per symbol, in order:
//   1. Optional keyed provider (Financial Modeling Prep) if FMP_API_KEY is set.
//   2. Keyless composite: SEC EDGAR shares outstanding (dei:EntityCommonStockSharesOutstanding)
//      x live price (Yahoo Finance chart endpoint, falling back to Stooq), converted
//      to USD with a live FX rate (same sources).
//   3. Keyless Yahoo quoteSummary fallback (cookie + crumb dance).
//   4. null  ->  the frontend shows a clearly-defined fallback size and marks the
//      value as unavailable. Values are never invented.
//
// Every provider can be pointed at a different base URL through environment
// variables, which also makes the service testable with a local mock server.

const { DiskCache } = require('./cache');

const SEC_EDGAR_BASE = process.env.SEC_EDGAR_BASE || 'https://www.sec.gov';
const YAHOO_BASE = process.env.YAHOO_BASE || 'https://query1.finance.yahoo.com';
const STOOQ_BASE = process.env.STOOQ_BASE || 'https://stooq.com';
const FMP_BASE = process.env.FMP_BASE_URL || 'https://financialmodelingprep.com';
const FINNHUB_BASE = process.env.FINNHUB_BASE_URL || 'https://finnhub.io';
const SEC_USER_AGENT = process.env.SEC_USER_AGENT || 'SupplyChain Intelligence research-support@example.com';

const QUOTE_TIMEOUT_MS = 9_000;
const QUOTE_TTL_MS = 12 * 60 * 60 * 1000;      // refresh market caps twice a day
const TICKER_MAP_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Currencies that quote in minor units on some exchanges.
const MINOR_UNIT_CURRENCIES = { GBp: ['GBP', 0.01], ZAc: ['ZAR', 0.01], ILA: ['ILS', 0.01] };

function isSymbolSafe(symbol) {
  return typeof symbol === 'string' && /^[A-Za-z0-9.^=\-]{1,16}$/.test(symbol);
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || QUOTE_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function asNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

class MarketCapService {
  constructor(cacheDir, { fetchImpl } = {}) {
    this.cache = new DiskCache(cacheDir, QUOTE_TTL_MS);
    this.staticCache = new DiskCache(cacheDir, TICKER_MAP_TTL_MS);
    this.fetchImpl = fetchImpl || ((url, options) => fetchWithTimeout(url, options));
    this.tickerMapPromise = null;
  }

  providers() {
    const list = [];
    if (process.env.FMP_API_KEY) list.push('fmp');
    if (process.env.FINNHUB_API_KEY) list.push('finnhub');
    list.push('edgar-shares', 'yahoo-price', 'stooq-price', 'yahoo-quote', 'yahoo-fx');
    return list;
  }

  // -------------------------------------------------------------------------
  // SEC EDGAR: ticker -> CIK -> shares outstanding (works for US filers and
  // foreign private issuers that tag dei:EntityCommonStockSharesOutstanding).
  // -------------------------------------------------------------------------
  async tickerMap() {
    if (!this.tickerMapPromise) {
      this.tickerMapPromise = (async () => {
        const key = this.staticCache.key({ kind: 'sec-company-tickers' });
        const cached = this.staticCache.get(key);
        if (cached && cached.map) return cached.map;
        const response = await this.fetchImpl(`${SEC_EDGAR_BASE}/files/company_tickers.json`, {
          headers: { 'user-agent': SEC_USER_AGENT, accept: 'application/json' }
        });
        if (!response.ok) throw new Error(`SEC company_tickers request failed (${response.status})`);
        const raw = await response.json();
        const map = {};
        for (const row of Object.values(raw || {})) {
          if (row && row.ticker && row.cik_str) map[String(row.ticker).toUpperCase()] = String(row.cik_str).padStart(10, '0');
        }
        this.staticCache.set(key, { map });
        return map;
      })().catch(error => {
        this.tickerMapPromise = null;
        throw error;
      });
    }
    return this.tickerMapPromise;
  }

  async sharesFor(secTicker) {
    const map = await this.tickerMap();
    const cik = map[String(secTicker).toUpperCase()];
    if (!cik) return null;
    const key = this.cache.key({ kind: 'shares', cik });
    const cached = this.cache.get(key);
    if (cached) return cached;
    const url = `${SEC_EDGAR_BASE}/api/xbrl/companyconcept/CIK${cik}/dei/EntityCommonStockSharesOutstanding.json`;
    const response = await this.fetchImpl(url, {
      headers: { 'user-agent': SEC_USER_AGENT, accept: 'application/json' }
    });
    if (!response.ok) return null;
    const payload = await response.json();
    const units = payload && payload.units && payload.units.shares;
    if (!Array.isArray(units) || !units.length) return null;
    let latest = null;
    for (const entry of units) {
      if (!asNumber(entry.val)) continue;
      if (!latest || String(entry.end) > String(latest.end) || (entry.end === latest.end && String(entry.filed) > String(latest.filed))) {
        latest = entry;
      }
    }
    if (!latest) return null;
    const result = { shares: Number(latest.val), asOf: latest.end, form: latest.form, filed: latest.filed };
    this.cache.set(key, result);
    return result;
  }

  // -------------------------------------------------------------------------
  // Price providers (keyless).
  // -------------------------------------------------------------------------
  async priceYahoo(symbol) {
    const url = `${YAHOO_BASE}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1d`;
    const response = await this.fetchImpl(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; SupplyChainIntelligence)', accept: 'application/json' }
    });
    if (!response.ok) throw new Error(`Yahoo chart request failed (${response.status})`);
    const payload = await response.json();
    const meta = payload && payload.chart && payload.chart.meta;
    const price = asNumber(meta && meta.regularMarketPrice);
    if (!price) throw new Error('Yahoo chart response had no price');
    return { price, currency: (meta.currency || 'USD').trim() };
  }

  async priceStooq(symbol) {
    // Stooq CSV quote endpoint. Symbols use lowercase + country suffix
    // (nvda.us, sap.de, 2330.tw, 5930.jp ...). Failures are tolerated: this is
    // only a fallback for the Yahoo price.
    const lower = symbol.toLowerCase();
    const guess = /^[a-z0-9.]+$/.test(lower) && lower.includes('.')
      ? lower.replace(/\.([a-z]+)$/, (m, suffix) => {
        const map = { ks: 'kr', sz: 'cn', tw: 'tw', l: 'uk', de: 'de', pa: 'fr', mi: 'it', as: 'nl', to: 'ca', hk: 'hk', t: 'jp' };
        return `.${map[suffix] || suffix}`;
      })
      : `${lower}.us`;
    const url = `${STOOQ_BASE}/q/l/?s=${encodeURIComponent(guess)}&f=sd2t2ohlcv&h&e=csv`;
    const response = await this.fetchImpl(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; SupplyChainIntelligence)' } });
    if (!response.ok) throw new Error(`Stooq request failed (${response.status})`);
    const text = (await response.text()).trim();
    const lines = text.split(/\r?\n/);
    if (lines.length < 2) throw new Error('Stooq response had no data rows');
    const cols = lines[1].split(',');
    const price = asNumber(cols[cols.length - 1]);
    if (!price) throw new Error('Stooq response had no usable close price');
    const suffixMap = { de: 'EUR', fr: 'EUR', nl: 'EUR', it: 'EUR', uk: 'GBp', kr: 'KRW', tw: 'TWD', cn: 'CNY', hk: 'HKD', jp: 'JPY', us: 'USD' };
    const match = /\.([a-z]{2})$/.exec(guess);
    return { price, currency: match ? (suffixMap[match[1]] || 'USD') : 'USD' };
  }

  async fxRateToUsd(currency) {
    const upper = String(currency || 'USD').trim();
    if (upper === 'USD') return { rate: 1, source: 'identity' };
    const minor = MINOR_UNIT_CURRENCIES[upper];
    const base = minor ? minor[0] : upper;
    const factor = minor ? minor[1] : 1;
    const pair = `${base}USD=X`;
    const key = this.cache.key({ kind: 'fx', pair });
    const cached = this.cache.get(key);
    if (cached && asNumber(cached.rate)) return { rate: cached.rate * factor, source: cached.source, asOf: cached.asOf };
    // Yahoo: EURUSD=X style pairs.
    try {
      const url = `${YAHOO_BASE}/v8/finance/chart/${encodeURIComponent(pair)}?interval=1d&range=1d`;
      const response = await this.fetchImpl(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; SupplyChainIntelligence)' } });
      if (response.ok) {
        const payload = await response.json();
        const rate = asNumber(payload && payload.chart && payload.chart.meta && payload.chart.meta.regularMarketPrice);
        if (rate) {
          this.cache.set(key, { rate, source: 'yahoo-fx', asOf: new Date().toISOString().slice(0, 10) });
          return { rate: rate * factor, source: 'yahoo-fx' };
        }
      }
    } catch { /* fall through to Stooq */ }
    // Stooq fallback: eurusd.
    const response = await this.fetchImpl(`${STOOQ_BASE}/q/l/?s=${base.toLowerCase()}usd&f=sd2t2ohlcv&h&e=csv`, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; SupplyChainIntelligence)' }
    });
    if (response.ok) {
      const text = (await response.text()).trim();
      const cols = (text.split(/\r?\n/)[1] || '').split(',');
      const rate = asNumber(cols[cols.length - 1]);
      if (rate) {
        this.cache.set(key, { rate, source: 'stooq-fx', asOf: new Date().toISOString().slice(0, 10) });
        return { rate: rate * factor, source: 'stooq-fx' };
      }
    }
    throw new Error(`No FX rate available for ${base}`);
  }

  // -------------------------------------------------------------------------
  // Yahoo quoteSummary via the cookie+crumb dance (keyless fallback that
  // returns marketCap directly, including for many international listings).
  // -------------------------------------------------------------------------
  async yahooCrumbQuote(symbol) {
    const seed = await this.fetchImpl('https://fc.yahoo.com', {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; SupplyChainIntelligence)' }
    }).catch(error => { throw new Error(`Yahoo cookie seed failed: ${error.message}`); });
    let cookies = [];
    if (typeof seed.headers.getSetCookie === 'function') cookies = seed.headers.getSetCookie();
    const cookieHeader = cookies.map(cookie => cookie.split(';')[0]).join('; ');
    const crumbResponse = await this.fetchImpl(`${YAHOO_BASE}/v1/test/getcrumb`, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; SupplyChainIntelligence)', ...(cookieHeader ? { cookie: cookieHeader } : {}) }
    });
    if (!crumbResponse.ok) throw new Error(`Yahoo crumb request failed (${crumbResponse.status})`);
    const crumb = (await crumbResponse.text()).trim();
    if (!crumb || /<|html/i.test(crumb)) throw new Error('Yahoo crumb response was not usable');
    const url = `${YAHOO_BASE}/v7/finance/quote?symbols=${encodeURIComponent(symbol)}&crumb=${encodeURIComponent(crumb)}`;
    const quoteResponse = await this.fetchImpl(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; SupplyChainIntelligence)', ...(cookieHeader ? { cookie: cookieHeader } : {}) }
    });
    if (!quoteResponse.ok) throw new Error(`Yahoo quote request failed (${quoteResponse.status})`);
    const payload = await quoteResponse.json();
    const quote = payload && payload.quoteResponse && Array.isArray(payload.quoteResponse.result) && payload.quoteResponse.result[0];
    const marketCap = asNumber(quote && quote.marketCap);
    if (!marketCap) throw new Error('Yahoo quote response had no marketCap');
    return {
      mcapNative: marketCap,
      currency: (quote.currency || 'USD').trim(),
      price: asNumber(quote.regularMarketPrice),
      shares: asNumber(quote.sharesOutstanding),
      source: 'yahoo-quote'
    };
  }

  // -------------------------------------------------------------------------
  // Optional keyed provider (best quality, only used when a key is present).
  // -------------------------------------------------------------------------
  async fmpQuote(symbol) {
    const key = process.env.FMP_API_KEY;
    if (!key) return null;
    const url = `${FMP_BASE}/api/v3/quote/${encodeURIComponent(symbol)}?apikey=${encodeURIComponent(key)}`;
    const response = await this.fetchImpl(url, { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`FMP request failed (${response.status})`);
    const payload = await response.json();
    const row = Array.isArray(payload) ? payload[0] : payload;
    const marketCap = asNumber(row && row.marketCap);
    if (!marketCap) throw new Error('FMP response had no marketCap');
    return { mcapNative: marketCap, currency: 'USD', price: asNumber(row.price), shares: null, source: 'fmp' };
  }

  async finnhubPrice(symbol) {
    const key = process.env.FINNHUB_API_KEY;
    if (!key) return null;
    const url = `${FINNHUB_BASE}/api/v1/quote?symbol=${encodeURIComponent(symbol)}&token=${encodeURIComponent(key)}`;
    const response = await this.fetchImpl(url, { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`Finnhub request failed (${response.status})`);
    const payload = await response.json();
    const price = asNumber(payload && payload.c);
    if (!price) throw new Error('Finnhub response had no price');
    return { price, currency: 'USD' };
  }

  async toUsd(mcapNative, currency) {
    const upper = String(currency || 'USD').trim();
    try {
      const fx = await this.fxRateToUsd(upper);
      return { mcapUsd: mcapNative * fx.rate, mcapNative, currency: upper, fxSource: fx.source };
    } catch {
      // Never invent a conversion: report the native-currency value instead.
      return { mcapUsd: null, mcapNative, currency: upper, fxSource: null };
    }
  }

  async get(symbol, secTicker) {
    if (!isSymbolSafe(symbol)) return null;
    const cacheKey = this.cache.key({ kind: 'mcap', symbol, secTicker: secTicker || null });
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    let result = null;
    const warnings = [];
    // 1. Optional keyed provider.
    if (process.env.FMP_API_KEY) {
      try {
        const quote = await this.fmpQuote(symbol);
        result = { symbol, ...(await this.toUsd(quote.mcapNative, quote.currency)), price: quote.price, shares: quote.shares, source: 'fmp' };
      } catch (error) { warnings.push(`fmp:${error.message}`); }
    }
    // 2. Keyless composite: EDGAR shares x live price.
    if (!result) {
      try {
        const shares = await this.sharesFor(secTicker || symbol);
        if (shares && asNumber(shares.shares)) {
          let price = null;
          try { price = await this.priceYahoo(symbol); } catch (yahooError) {
            warnings.push(`yahoo-price:${yahooError.message}`);
            try { price = await this.priceStooq(symbol); } catch (stooqError) { warnings.push(`stooq-price:${stooqError.message}`); }
          }
          if (price) {
            const native = price.price * shares.shares;
            const converted = await this.toUsd(native, price.currency);
            result = {
              symbol,
              ...converted,
              price: price.price,
              shares: shares.shares,
              source: shares.form === '20-F' ? 'sec-edgar-20f+price' : 'sec-edgar+price',
              sharesAsOf: shares.asOf
            };
          }
        }
      } catch (error) { warnings.push(`edgar:${error.message}`); }
    }
    // 3. Yahoo quoteSummary fallback.
    if (!result) {
      try {
        const quote = await this.yahooCrumbQuote(symbol);
        result = { symbol, ...(await this.toUsd(quote.mcapNative, quote.currency)), price: quote.price, shares: quote.shares, source: 'yahoo-quote' };
      } catch (error) { warnings.push(`yahoo-quote:${error.message}`); }
    }
    if (result) {
      result.asOf = new Date().toISOString().slice(0, 10);
      this.cache.set(cacheKey, result);
    }
    return result ? { ...result, warnings } : { symbol, unavailable: true, warnings };
  }

  async getQuotes(requested) {
    const warnings = [];
    const quotes = {};
    const seen = new Set();
    for (const entry of requested.slice(0, 40)) {
      const symbol = String(entry.symbol || '').trim();
      if (!symbol || seen.has(symbol) || !isSymbolSafe(symbol)) continue;
      seen.add(symbol);
      const secTicker = entry.secTicker ? String(entry.secTicker).trim() : null;
      try {
        const quote = await this.get(symbol, secTicker && isSymbolSafe(secTicker) ? secTicker : null);
        quotes[symbol] = quote && quote.unavailable ? null : quote;
        if (quote && Array.isArray(quote.warnings)) warnings.push(...quote.warnings);
      } catch (error) {
        quotes[symbol] = null;
        warnings.push(`${symbol}:${error.message}`);
      }
    }
    return { quotes, warnings: [...new Set(warnings)].slice(0, 12), retrievedAt: new Date().toISOString() };
  }
}

module.exports = { MarketCapService, isSymbolSafe };
