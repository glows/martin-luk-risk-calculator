const RESPONSE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'public, max-age=15, stale-while-revalidate=45',
  'X-Content-Type-Options': 'nosniff',
};
const ERROR_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};
const SYMBOL_PATTERN = /^[A-Z0-9.^=-]{1,20}$/;
const US_TICKER_PATTERN = /^[A-Z][A-Z0-9.]{0,14}$/;
const FETCH_USER_AGENT = 'Mozilla/5.0 (compatible; MartinLukRiskEngine/1.0)';

export function normalizeSymbol(raw) {
  const symbol = String(raw ?? '').trim().toUpperCase();
  return SYMBOL_PATTERN.test(symbol) ? symbol : '';
}

export async function onRequestGet(context) {
  const { request } = context;
  const reqUrl = new URL(request.url);
  const symbol = normalizeSymbol(reqUrl.searchParams.get('symbol'));
  if (!symbol) {
    return Response.json({ error: 'Invalid symbol' }, { status: 400, headers: ERROR_HEADERS });
  }

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKeyUrl = new URL('/api/quote', reqUrl.origin);
  cacheKeyUrl.searchParams.set('symbol', symbol);
  const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  }

  const errors = [];
  for (const [name, provider] of [
    ['Yahoo query2', yahoo],
    ['Tencent', tencent],
    ['Nasdaq', nasdaq],
    ['Stooq', stooq],
  ]) {
    try {
      const chart = await provider(symbol);
      if (validChart(chart)) {
        const response = new Response(JSON.stringify(chart), {
          headers: { ...RESPONSE_HEADERS, 'X-Quote-Provider': name },
        });
        if (cache && typeof context.waitUntil === 'function') {
          context.waitUntil(cache.put(cacheKey, response.clone()));
        }
        return response;
      }
      errors.push(name + ': incomplete or invalid chart');
    } catch (error) {
      errors.push(name + ': ' + formatError(error));
    }
  }

  return Response.json(
    { error: 'All quote providers failed', symbol, details: errors },
    { status: 502, headers: ERROR_HEADERS },
  );
}

function formatError(error) {
  if (error instanceof AggregateError) {
    return error.errors.map(e => (e instanceof Error ? e.message : String(e))).join('; ');
  }
  return error instanceof Error ? error.message : String(error);
}

async function get(url, timeoutMs = 2500, headers = {}, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = externalSignal
    ? AbortSignal.any([timeoutSignal, externalSignal])
    : timeoutSignal;
  const response = await fetch(url, {
    headers: {
      Accept: 'application/json, text/plain, */*',
      'User-Agent': FETCH_USER_AGENT,
      ...headers,
    },
    signal,
    cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 15, '400-599': 0 } },
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response;
}

async function raceFirst(items, worker) {
  const controller = new AbortController();
  try {
    const result = await Promise.any(items.map(item => worker(item, controller.signal)));
    controller.abort();
    return result;
  } catch (error) {
    controller.abort();
    throw error;
  }
}

async function yahoo(symbol) {
  const url = 'https://query2.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol) + '?interval=1d&range=3mo';
  const data = await (await get(url, 2200)).json();
  if (data?.chart?.result?.[0]?.meta?.symbol?.toUpperCase() !== symbol) throw new Error('symbol mismatch');
  return data;
}

async function tencent(symbol) {
  if (!US_TICKER_PATTERN.test(symbol)) throw new Error('unsupported symbol');
  const suffixes = [symbol, symbol + '.OQ', symbol + '.N', symbol + '.AM'];
  try {
    return await raceFirst(suffixes, async (ticker, signal) => {
      const code = 'us' + ticker;
      const url = 'https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?_var=kline_dayqfq&param=' + encodeURIComponent(code + ',day,,,65,qfq');
      const body = await (await get(url, 2000, {}, signal)).text();
      const data = JSON.parse(body.replace(/^kline_dayqfq=/, ''))?.data?.[code];
      if (!data) throw new Error('empty payload');
      const bars = parseBars(data.qfqday || data.day || [], ([date, open, close, high, low, volume]) =>
        ({ date, open, high, low, close, volume }));
      if (bars.length < 50) throw new Error('insufficient bars');
      const quote = data.qt?.[code];
      const quoteDay = typeof quote?.[30] === 'string' ? quote[30].slice(0, 10) : '';
      const last = bars.at(-1);
      const sameDay = quoteDay === last.date;
      return makeChart(symbol, bars, 'Tencent (daily/delayed)', sameDay ? {
        price: number(quote[3]),
        previousClose: number(quote[4]),
        high: number(quote[33]),
        low: number(quote[34]),
      } : {});
    });
  } catch {
    throw new Error('no valid US daily bars');
  }
}

async function nasdaq(symbol) {
  if (!US_TICKER_PATTERN.test(symbol)) throw new Error('unsupported symbol');
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 105 * 86400_000).toISOString().slice(0, 10);
  try {
    return await raceFirst(['stocks', 'etf'], async (assetclass, signal) => {
      const url = 'https://api.nasdaq.com/api/quote/' + encodeURIComponent(symbol) +
        '/historical?assetclass=' + assetclass + '&fromdate=' + from + '&todate=' + to + '&limit=70';
      const data = await (await get(url, 2500, {
        Origin: 'https://www.nasdaq.com',
        Referer: 'https://www.nasdaq.com/',
      }, signal)).json();
      if (data?.data?.symbol?.toUpperCase() !== symbol) throw new Error('symbol mismatch');
      const rows = Array.isArray(data.data.tradesTable?.rows) ? [...data.data.tradesTable.rows].reverse() : [];
      const bars = parseBars(rows, row => ({
        date: row.date, open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume,
      }));
      if (bars.length < 50) throw new Error('insufficient rows');
      return makeChart(symbol, bars, 'Nasdaq (daily/delayed)');
    });
  } catch {
    throw new Error('no valid historical rows');
  }
}

async function stooq(symbol) {
  if (!US_TICKER_PATTERN.test(symbol)) throw new Error('unsupported symbol');
  const to = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const from = new Date(Date.now() - 110 * 86400_000).toISOString().slice(0, 10).replace(/-/g, '');
  const url = 'https://stooq.com/q/d/l/?s=' + encodeURIComponent(symbol.toLowerCase() + '.us') +
    '&i=d&d1=' + from + '&d2=' + to;
  const csv = await (await get(url, 2500, { Accept: 'text/csv' })).text();
  if (!csv.startsWith('Date,Open,High,Low,Close,Volume')) throw new Error('CSV unavailable');
  const lines = csv.trim().split(/\r?\n/).slice(1).slice(-70);
  const bars = parseBars(lines, line => {
    const [date, open, high, low, close, volume] = line.split(',');
    return { date, open, high, low, close, volume };
  });
  if (bars.length < 50) throw new Error('insufficient CSV rows');
  return makeChart(symbol, bars, 'Stooq (daily/delayed)');
}

export function number(value) {
  const n = Number(String(value ?? '').replace(/[$,]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function parseDate(value) {
  const text = String(value ?? '').trim();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? text
    : /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.test(text)
      ? text.replace(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, (_, m, d, y) => y + '-' + m.padStart(2, '0') + '-' + d.padStart(2, '0'))
      : '';
  if (!date) return null;
  const timestamp = Date.parse(date + 'T16:00:00Z');
  return Number.isFinite(timestamp) ? { date, timestamp: Math.floor(timestamp / 1000) } : null;
}

export function parseBars(rows, convert) {
  return rows.map(convert).map(row => {
    const day = parseDate(row.date);
    const open = number(row.open), high = number(row.high), low = number(row.low), close = number(row.close);
    const volume = Number(String(row.volume ?? '0').replace(/,/g, ''));
    if (!day || !open || !high || !low || !close || high < Math.max(open, close, low) || low > Math.min(open, close) || !Number.isFinite(volume) || volume < 0) return null;
    return { ...day, open, high, low, close, volume };
  }).filter(Boolean).sort((a, b) => a.timestamp - b.timestamp).slice(-65);
}

export function makeChart(symbol, bars, source, quote = {}) {
  const last = bars.at(-1), prior = bars.at(-2) || last;
  return {
    chart: {
      result: [{
        meta: {
          symbol,
          exchangeName: source,
          regularMarketPrice: quote.price || last.close,
          chartPreviousClose: quote.previousClose || prior.close,
          previousClose: quote.previousClose || prior.close,
          regularMarketDayHigh: quote.high || last.high,
          regularMarketDayLow: quote.low || last.low,
        },
        timestamp: bars.map(bar => bar.timestamp),
        indicators: {
          quote: [{
            open: bars.map(bar => bar.open),
            high: bars.map(bar => bar.high),
            low: bars.map(bar => bar.low),
            close: bars.map(bar => bar.close),
            volume: bars.map(bar => bar.volume),
          }],
        },
      }],
      error: null,
    },
  };
}

export function validChart(data) {
  const result = data?.chart?.result?.[0];
  const quote = result?.indicators?.quote?.[0];
  if (!result?.meta || !Array.isArray(result.timestamp) || result.timestamp.length < 50 || !quote) return false;
  return ['open', 'high', 'low', 'close'].every(
    key => Array.isArray(quote[key]) &&
      quote[key].length === result.timestamp.length &&
      quote[key].filter(value => number(value)).length >= 50,
  );
}
