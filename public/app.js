// Martin Luk Risk & Position Sizing Engine

const STORAGE_KEY = 'ml_risk_engine_prefs_v1';
const FINNHUB_KEY = 'ml_finnhub_key';

const PRESETS_CONFIG = {
  pullback: {
    name: '共振回调买点 (Quality Pullback)',
    direction: 'LONG',
    recMinStop: 1.5,
    recMaxStop: 3.0,
    defaultStopPct: 2.0,
    hintText: '推荐止损: 1.5% - 3.0%',
    stopLogic: 'Shakeout 洗盘 K 线最低点 (LOD)',
  },
  breakout: {
    name: '高窄旗形 / EP 突破 (HTF / EP)',
    direction: 'LONG',
    recMinStop: 2.0,
    recMaxStop: 4.0,
    defaultStopPct: 2.5,
    hintText: '推荐止损: 2.0% - 4.0%',
    stopLogic: '突破 K 线低点或开盘区间低点 (ORL)',
  },
  short: {
    name: '抛物线力竭做空 (Parabolic Short)',
    direction: 'SHORT',
    recMinStop: 0.4,
    recMaxStop: 1.5,
    defaultStopPct: 0.8,
    hintText: '极窄止损: 0.4% - 1.5%',
    stopLogic: '开盘 1m/5m 最高点 (HOD) 或 AVWAP 上方',
  },
};

const CRYPTO_BASE_RE = /^(BTC|ETH|SOL|BNB|XRP|DOGE|ADA|AVAX|LINK|SUI|DOT|LTC|TON|ARB|OP|NEAR|APT|ATOM|UNI|AAVE|PEPE|WIF|SHIB)(USDT|USDC|USD|-USD)$/;

const state = {
  preset: 'pullback',
  direction: 'LONG',
  maxPositionPct: 30,
  firstTrimR: 3,
  autoRefreshTimer: null,
  toastTimer: null,
  fetchController: null,
  fetchSeq: 0,
  liveData: null,
  presetsConfig: PRESETS_CONFIG,
};

// ==================== 纯计算辅助函数 (便于测试与复用) ====================

function isCryptoSymbol(symbol) {
  const sym = String(symbol || '').trim().toUpperCase();
  return sym.endsWith('USDT') || sym.endsWith('USDC') || sym.endsWith('-USD') || CRYPTO_BASE_RE.test(sym);
}

function toBinancePair(symbol) {
  const sym = String(symbol || '').trim().toUpperCase().replace(/-USD$/, 'USDT');
  if (sym.endsWith('USDT') || sym.endsWith('USDC')) return sym;
  if (sym.endsWith('USD')) return sym + 'T';
  return sym;
}

function getUnitLabel(symbol) {
  const sym = String(symbol || '').trim().toUpperCase();
  if (!isCryptoSymbol(sym)) return '股';
  return sym.replace(/(USDT|USDC|-USD|USD)$/, '') || '单位';
}

function priceDecimals(price) {
  const p = Math.abs(Number(price) || 0);
  if (p > 0 && p < 1) return 4;
  if (p > 0 && p < 10) return 3;
  return 2;
}

function fmtPrice(val) {
  if (!Number.isFinite(val)) return '--';
  const d = priceDecimals(val);
  return '$' + val.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}

function fmtQty(qty, isCrypto) {
  if (!Number.isFinite(qty) || qty <= 0) return '0';
  if (!isCrypto) return Math.floor(qty).toLocaleString('en-US');
  const decimals = qty >= 100 ? 2 : qty >= 1 ? 3 : 4;
  return Number(qty.toFixed(decimals)).toLocaleString('en-US', { maximumFractionDigits: decimals });
}

function fmtCurrency(val, decimals = 0) {
  if (!Number.isFinite(val)) return '$0';
  const prefix = val < 0 ? '-$' : '$';
  return prefix + Math.abs(val).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

// 标准 SMA 种子初始化的指数移动平均线 EMA (与 TradingView / TC2000 一致)
function calculateEMA(closes, period) {
  const valid = (closes || []).filter(v => v !== null && Number.isFinite(v));
  if (valid.length === 0) return 0;
  const k = 2 / (period + 1);
  if (valid.length < period) {
    let ema = valid[0];
    for (let i = 1; i < valid.length; i++) {
      ema = valid[i] * k + ema * (1 - k);
    }
    return ema;
  }
  let sma = 0;
  for (let i = 0; i < period; i++) sma += valid[i];
  let ema = sma / period;
  for (let i = period; i < valid.length; i++) {
    ema = valid[i] * k + ema * (1 - k);
  }
  return ema;
}

// 计算最近 20 个交易日的平均日内波幅 20-Day ADR% = Mean((High / Low - 1) * 100, 20)
function calculate20DayADR(highs, lows) {
  const validRanges = [];
  for (let i = 0; i < highs.length; i++) {
    const h = highs[i];
    const l = lows[i];
    if (h && l && l > 0 && h >= l) {
      validRanges.push(((h / l) - 1) * 100);
    }
  }
  const last20 = validRanges.slice(-20);
  if (last20.length === 0) return 5.0;
  const sum = last20.reduce((acc, v) => acc + v, 0);
  return sum / last20.length;
}

// ==================== 本地偏好持久化 ====================

function loadPreferences() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function savePreferences() {
  try {
    const prefs = {
      ticker: (document.getElementById('tickerInput').value || 'NVDA').trim().toUpperCase(),
      equity: parseFloat(document.getElementById('equityInput').value) || 50000,
      riskPct: parseFloat(document.getElementById('riskPctInput').value) || 1.0,
      maxPositionPct: state.maxPositionPct,
      firstTrimR: state.firstTrimR,
      preset: state.preset,
      runnerR: parseInt(document.getElementById('runnerRSlider').value, 10) || 10,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // 忽略隐私模式下存储异常
  }
}

// ==================== 实时行情与技术指标自动解算引擎 ====================

function toggleApiModal() {
  const modal = document.getElementById('apiConfigModal');
  modal.classList.toggle('hidden');
  if (!modal.classList.contains('hidden')) {
    document.getElementById('finnhubKeyInput').value = localStorage.getItem(FINNHUB_KEY) || '';
    document.getElementById('finnhubKeyInput').focus();
  }
}

function saveFinnhubKey() {
  const key = document.getElementById('finnhubKeyInput').value.trim();
  if (key) {
    localStorage.setItem(FINNHUB_KEY, key);
    showToast('Finnhub API Key 已保存，将优先用于实时报价加速');
  } else {
    localStorage.removeItem(FINNHUB_KEY);
    showToast('已清除自定义 Key，恢复默认免 Key 引擎');
  }
  document.getElementById('apiConfigModal').classList.add('hidden');
  fetchMarketData('manual');
}

function syncTickerInput() {
  const val = document.getElementById('tickerInput').value.trim().toUpperCase();
  document.getElementById('liveTickerSearch').value = val;
  savePreferences();
  calculateAll();
}

function quickSelectTicker(symbol) {
  document.getElementById('liveTickerSearch').value = symbol;
  document.getElementById('tickerInput').value = symbol;
  savePreferences();
  fetchMarketData('manual');
}

async function fetchWithTimeout(url, timeoutMs = 5500, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      throw new DOMException('Aborted', 'AbortError');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    const response = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } catch (err) {
    clearTimeout(timer);
    throw err;
  } finally {
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

// Engine 2: Binance 加密货币直连引擎 (优先使用无地区限制的 data-api.binance.vision)
async function fetchFromBinance(symbol, signal) {
  const pair = toBinancePair(symbol);
  const endpoints = [
    `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(pair)}&interval=1d&limit=65`,
    `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(pair)}&interval=1d&limit=65`,
  ];

  let klines = null;
  for (const url of endpoints) {
    try {
      const data = await fetchWithTimeout(url, 4500, signal);
      if (Array.isArray(data) && data.length >= 2) {
        klines = data;
        break;
      }
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }
  if (!klines) throw new Error('Invalid Binance response');

  const highs = klines.map(k => parseFloat(k[2]));
  const lows = klines.map(k => parseFloat(k[3]));
  const closes = klines.map(k => parseFloat(k[4]));

  const lastBar = klines[klines.length - 1];
  const prevBar = klines[klines.length - 2];

  const lastPrice = parseFloat(lastBar[4]);
  const prevClose = parseFloat(prevBar[4]);
  const highOfDay = parseFloat(lastBar[2]);
  const lowOfDay = parseFloat(lastBar[3]);

  return {
    symbol: pair,
    lastPrice,
    prevClose,
    changePct: ((lastPrice - prevClose) / prevClose) * 100,
    highOfDay,
    lowOfDay,
    ema9: calculateEMA(closes, 9),
    ema21: calculateEMA(closes, 21),
    ema50: calculateEMA(closes, 50),
    adr20: calculate20DayADR(highs, lows),
    source: 'Binance 实时直连',
  };
}

// Engine 1: 同源多源日线网关，公共代理作为最后回退
async function fetchFromYahooChart(symbol, signal) {
  const targetUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=3mo&interval=1d`;
  const proxyUrls = [];
  if (location.protocol !== 'file:') {
    proxyUrls.push(`/api/quote?symbol=${encodeURIComponent(symbol)}`);
  }
  proxyUrls.push(
    `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(targetUrl)}`,
    `https://api.allorigins.win/raw?url=${encodeURIComponent(targetUrl)}`,
  );

  let chartData = null;
  for (const pUrl of proxyUrls) {
    try {
      const json = await fetchWithTimeout(pUrl, pUrl.startsWith('/api/') ? 9500 : 5000, signal);
      if (json?.chart?.result?.[0]) {
        chartData = json.chart.result[0];
        break;
      }
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }

  if (!chartData) throw new Error('Market data providers unreachable');

  const meta = chartData.meta || {};
  const quote = chartData.indicators?.quote?.[0] || {};
  const rawHighs = quote.high || [];
  const rawLows = quote.low || [];
  const rawCloses = quote.close || [];

  const highs = [];
  const lows = [];
  const closes = [];
  for (let i = 0; i < rawCloses.length; i++) {
    if (rawCloses[i] !== null && rawHighs[i] !== null && rawLows[i] !== null) {
      highs.push(rawHighs[i]);
      lows.push(rawLows[i]);
      closes.push(rawCloses[i]);
    }
  }

  if (closes.length === 0) throw new Error('Empty historical bars');

  const lastPrice = meta.regularMarketPrice || closes[closes.length - 1];
  const prevClose = meta.chartPreviousClose || meta.previousClose || (closes.length > 1 ? closes[closes.length - 2] : lastPrice);
  const highOfDay = meta.regularMarketDayHigh || highs[highs.length - 1];
  const lowOfDay = meta.regularMarketDayLow || lows[lows.length - 1];

  return {
    symbol: symbol.toUpperCase(),
    lastPrice,
    prevClose,
    changePct: ((lastPrice - prevClose) / prevClose) * 100,
    highOfDay,
    lowOfDay,
    ema9: calculateEMA(closes, 9),
    ema21: calculateEMA(closes, 21),
    ema50: calculateEMA(closes, 50),
    adr20: calculate20DayADR(highs, lows),
    source: meta.exchangeName && meta.exchangeName.includes('(')
      ? meta.exchangeName
      : 'Yahoo Finance 日K线',
  };
}

// Engine 3: 可选 Finnhub 实时报价增强覆盖
async function enrichWithFinnhubQuote(baseData, symbol, apiKey, signal) {
  try {
    const url = `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}&token=${encodeURIComponent(apiKey)}`;
    const q = await fetchWithTimeout(url, 3500, signal);
    if (q && q.c > 0) {
      baseData.lastPrice = q.c;
      baseData.prevClose = q.pc || baseData.prevClose;
      baseData.highOfDay = q.h || baseData.highOfDay;
      baseData.lowOfDay = q.l || baseData.lowOfDay;
      baseData.changePct = ((baseData.lastPrice - baseData.prevClose) / baseData.prevClose) * 100;
      baseData.source = 'Finnhub IEX + 日K线';
    }
  } catch {
    // 保持 baseData
  }
  return baseData;
}

function applyLiveQuoteToCalculator(resultData) {
  const decimals = priceDecimals(resultData.lastPrice);
  document.getElementById('entryPriceInput').value = resultData.lastPrice.toFixed(decimals);
  document.getElementById('adrInput').value = resultData.adr20.toFixed(2);

  if (state.direction === 'LONG' && resultData.lowOfDay < resultData.lastPrice) {
    document.getElementById('stopPriceInput').value = resultData.lowOfDay.toFixed(decimals);
  } else if (state.direction === 'SHORT' && resultData.highOfDay > resultData.lastPrice) {
    document.getElementById('stopPriceInput').value = resultData.highOfDay.toFixed(decimals);
  } else {
    const cfg = state.presetsConfig[state.preset];
    applyQuickStopPct(cfg.defaultStopPct);
  }
}

/**
 * 主控行情拉取函数
 * @param {'manual' | 'init' | 'refresh'} mode
 */
async function fetchMarketData(mode = 'manual') {
  if (mode === true) mode = 'refresh';
  if (mode === false) mode = 'manual';

  if (mode === 'refresh' && document.hidden) return;

  const rawSym = (document.getElementById('liveTickerSearch').value || 'NVDA').trim().toUpperCase();
  document.getElementById('liveTickerSearch').value = rawSym;
  document.getElementById('tickerInput').value = rawSym;

  if (state.fetchController) {
    state.fetchController.abort();
  }
  const controller = new AbortController();
  state.fetchController = controller;
  const seq = ++state.fetchSeq;

  const btnText = document.getElementById('fetchBtnText');
  const spinner = document.getElementById('fetchSpinner');
  const sourceDot = document.getElementById('sourceDot');
  const sourceText = document.getElementById('sourceText');

  if (mode !== 'refresh') {
    btnText.textContent = '拉取中...';
    spinner.classList.add('animate-spin');
    sourceDot.className = 'w-1.5 h-1.5 rounded-full bg-amber-400 animate-ping';
    sourceText.textContent = `正在连接 ${rawSym} 行情与 60日 K 线...`;
  }

  let resultData = null;
  const crypto = isCryptoSymbol(rawSym);
  const finnhubKey = localStorage.getItem(FINNHUB_KEY);

  try {
    if (crypto) {
      resultData = await fetchFromBinance(rawSym, controller.signal);
    } else {
      resultData = await fetchFromYahooChart(rawSym, controller.signal);
      if (finnhubKey && !controller.signal.aborted) {
        resultData = await enrichWithFinnhubQuote(resultData, rawSym, finnhubKey, controller.signal);
      }
    }
  } catch (err) {
    if (controller.signal.aborted || seq !== state.fetchSeq) return;
    if (mode !== 'refresh') {
      state.liveData = null;
      sourceDot.className = 'w-1.5 h-1.5 rounded-full bg-rose-400';
      sourceText.textContent = `${rawSym} 行情获取失败，请稍后重试`;
      btnText.textContent = '获取实时行情';
      spinner.classList.remove('animate-spin');
      showToast(`${rawSym} 行情获取失败，请手动核实价格后再计算`);
    }
    return;
  }

  if (seq !== state.fetchSeq) return;

  state.liveData = resultData;
  renderLiveTerminalBar(resultData);

  // 仅在手动拉取或首次初始化时同步入场价与止损价，避免 10s 自动刷新覆盖用户手动微调的价格
  if (mode === 'manual' || mode === 'init') {
    applyLiveQuoteToCalculator(resultData);
    if (mode === 'manual') {
      showToast(`已同步 ${resultData.symbol} 最新现价 (${fmtPrice(resultData.lastPrice)}) 与 20D ADR (${resultData.adr20.toFixed(2)}%)`);
    }
  } else {
    document.getElementById('adrInput').value = resultData.adr20.toFixed(2);
  }

  btnText.textContent = '获取实时行情';
  spinner.classList.remove('animate-spin');
  calculateAll();
}

function renderLiveTerminalBar(d) {
  const isUp = d.changePct >= 0;
  const changeBadge = document.getElementById('liveChangeBadge');
  changeBadge.textContent = `${isUp ? '+' : ''}${d.changePct.toFixed(2)}%`;
  changeBadge.className = isUp ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold';

  document.getElementById('liveLastPrice').textContent = fmtPrice(d.lastPrice);
  document.getElementById('livePrevClose').textContent = `昨收: ${fmtPrice(d.prevClose)}`;

  const lodDist = ((d.lowOfDay - d.lastPrice) / d.lastPrice) * 100;
  document.getElementById('liveLoDPrice').textContent = fmtPrice(d.lowOfDay);
  document.getElementById('liveLoDDist').textContent = `距现价: ${lodDist.toFixed(2)}%`;

  const hodDist = ((d.highOfDay - d.lastPrice) / d.lastPrice) * 100;
  document.getElementById('liveHoDPrice').textContent = fmtPrice(d.highOfDay);
  document.getElementById('liveHoDDist').textContent = `距现价: +${Math.max(0, hodDist).toFixed(2)}%`;

  const ema9Dist = d.ema9 > 0 ? ((d.lastPrice - d.ema9) / d.ema9) * 100 : 0;
  document.getElementById('liveEma9').textContent = fmtPrice(d.ema9);
  document.getElementById('liveEma9Dist').textContent = `偏离 9EMA: ${ema9Dist >= 0 ? '+' : ''}${ema9Dist.toFixed(2)}%`;

  document.getElementById('liveEma21').textContent = fmtPrice(d.ema21);
  document.getElementById('liveEma50Sub').textContent = `50 EMA: ${fmtPrice(d.ema50)}`;

  document.getElementById('liveAdr20').textContent = `${d.adr20.toFixed(2)}%`;
  document.getElementById('liveHalfAdr').textContent = `0.5x ADR 阈值: ${(d.adr20 * 0.5).toFixed(2)}%`;

  const emaBadge = document.getElementById('emaGroupBadge');
  if (d.ema9 > d.ema21 && d.ema21 > d.ema50) {
    emaBadge.className = 'px-3 py-1.5 rounded-xl text-xs font-mono font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 flex items-center gap-2';
    emaBadge.innerHTML = '<span class="w-2 h-2 rounded-full bg-emerald-400"></span><span>Group A · 强势多头组 (9 &gt; 21 &gt; 50 EMA)</span>';
  } else if (d.ema21 > d.ema50 || d.lastPrice > d.ema50) {
    emaBadge.className = 'px-3 py-1.5 rounded-xl text-xs font-mono font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30 flex items-center gap-2';
    emaBadge.innerHTML = '<span class="w-2 h-2 rounded-full bg-amber-400"></span><span>Group B · 震荡过渡组 (9/21 交错 &gt; 50 EMA)</span>';
  } else {
    emaBadge.className = 'px-3 py-1.5 rounded-xl text-xs font-mono font-bold bg-rose-500/15 text-rose-300 border border-rose-500/30 flex items-center gap-2';
    emaBadge.innerHTML = '<span class="w-2 h-2 rounded-full bg-rose-400"></span><span>Group C · 弱势空头组 (9 &lt; 21 &lt; 50 EMA)</span>';
  }

  const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const sourceDot = document.getElementById('sourceDot');
  const sourceText = document.getElementById('sourceText');
  sourceDot.className = d.source.includes('delayed')
    ? 'w-1.5 h-1.5 rounded-full bg-amber-400'
    : 'w-1.5 h-1.5 rounded-full bg-emerald-400';
  sourceText.textContent = `${d.source} · 更新于 ${nowStr}`;

  // 更新日内区间位置指示条 (LoD -> HoD)
  const span = d.highOfDay - d.lowOfDay;
  const rangePct = span > 0 ? Math.min(100, Math.max(0, ((d.lastPrice - d.lowOfDay) / span) * 100)) : 50;
  const rangePctEl = document.getElementById('intradayRangePct');
  if (rangePctEl) {
    rangePctEl.textContent = `${rangePct.toFixed(0)}%`;
    document.getElementById('rangeLoDLabel').textContent = fmtPrice(d.lowOfDay);
    document.getElementById('rangeHoDLabel').textContent = fmtPrice(d.highOfDay);
    document.getElementById('intradayRangeFill').style.width = `${rangePct}%`;
    document.getElementById('intradayRangeDot').style.left = `${rangePct}%`;
  }
}

function updateSliderFill(el) {
  if (!el) return;
  const min = parseFloat(el.min) || 0;
  const max = parseFloat(el.max) || 100;
  const val = parseFloat(el.value) || min;
  const pct = Math.min(100, Math.max(0, ((val - min) / (max - min)) * 100));
  el.style.setProperty('--range-pct', `${pct}%`);
}

function updateActiveChips(ticker, equity, riskPct, runnerR) {
  document.querySelectorAll('.ticker-chip').forEach(btn => {
    const sym = btn.dataset.ticker;
    const active = sym === ticker;
    const cryptoChip = isCryptoSymbol(sym);
    if (active) {
      btn.className = cryptoChip
        ? 'ticker-chip px-2.5 py-1 rounded-lg bg-amber-500/25 text-amber-200 border border-amber-400/70 ring-1 ring-amber-400/40 text-xs font-mono font-bold transition'
        : 'ticker-chip px-2.5 py-1 rounded-lg bg-emerald-500/20 text-emerald-300 border border-emerald-400/70 ring-1 ring-emerald-400/40 text-xs font-mono font-bold transition';
    } else {
      btn.className = cryptoChip
        ? 'ticker-chip px-2.5 py-1 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/30 text-xs font-mono transition'
        : 'ticker-chip px-2.5 py-1 rounded-lg bg-slate-900/90 hover:bg-slate-800 text-slate-300 hover:text-emerald-400 border border-slate-800 text-xs font-mono transition';
    }
  });

  document.querySelectorAll('.equity-chip').forEach(btn => {
    const active = Number(btn.dataset.equity) === equity;
    btn.className = active
      ? 'equity-chip px-2 py-0.5 text-[11px] font-mono font-bold rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/50 transition'
      : 'equity-chip px-2 py-0.5 text-[11px] font-mono rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition';
  });

  document.querySelectorAll('.risk-chip').forEach(btn => {
    const active = Math.abs(Number(btn.dataset.risk) - riskPct) < 0.001;
    btn.className = active
      ? 'risk-chip px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-bold transition'
      : 'risk-chip px-1.5 py-0.5 rounded hover:text-emerald-400 transition';
  });

  document.querySelectorAll('.runner-chip').forEach(btn => {
    const val = Number(btn.dataset.runner);
    const active = val === runnerR;
    btn.className = active
      ? 'runner-chip px-2 py-0.5 rounded text-[11px] font-mono font-bold bg-amber-500/25 text-amber-200 border border-amber-400/60 transition'
      : val === 20
        ? 'runner-chip px-2 py-0.5 rounded text-[11px] font-mono bg-slate-800 hover:bg-slate-700 text-amber-300 border border-amber-500/30 transition'
        : 'runner-chip px-2 py-0.5 rounded text-[11px] font-mono bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700/60 transition';
  });
}

function toggleAutoRefresh() {
  const enabled = document.getElementById('autoRefreshToggle').checked;
  if (state.autoRefreshTimer) {
    clearInterval(state.autoRefreshTimer);
    state.autoRefreshTimer = null;
  }
  if (enabled) {
    fetchMarketData('refresh');
    state.autoRefreshTimer = setInterval(() => fetchMarketData('refresh'), 10000);
    showToast('已开启 10 秒自动行情刷新（不覆盖手动入场价）');
  } else {
    showToast('已关闭自动行情刷新');
  }
}

function injectLivePriceAsEntry() {
  const d = state.liveData;
  if (!d || !d.lastPrice) {
    showToast('请先获取实时行情');
    return;
  }
  const decimals = priceDecimals(d.lastPrice);
  document.getElementById('entryPriceInput').value = d.lastPrice.toFixed(decimals);
  calculateAll();
  showToast(`已将最新现价 ${fmtPrice(d.lastPrice)} 填入入场价`);
}

function injectStopFromLive(type) {
  const d = state.liveData;
  if (!d) {
    showToast('请先获取实时行情');
    return;
  }
  const decimals = priceDecimals(d.lastPrice);
  document.getElementById('entryPriceInput').value = d.lastPrice.toFixed(decimals);

  if (type === 'LOD') {
    setDirection('LONG', false);
    const stopVal = d.lowOfDay < d.lastPrice ? d.lowOfDay : d.lastPrice * 0.995;
    document.getElementById('stopPriceInput').value = stopVal.toFixed(decimals);
    showToast(`已切换做多并以当日最低点 LoD (${fmtPrice(stopVal)}) 锚定止损`);
  } else if (type === 'HOD') {
    setDirection('SHORT', false);
    const stopVal = d.highOfDay > d.lastPrice ? d.highOfDay : d.lastPrice * 1.005;
    document.getElementById('stopPriceInput').value = stopVal.toFixed(decimals);
    showToast(`已切换做空并以当日最高点 HoD (${fmtPrice(stopVal)}) 锚定止损`);
  } else if (type === 'EMA9') {
    if (d.ema9 < d.lastPrice) {
      setDirection('LONG', false);
      const stopVal = d.ema9 * 0.997;
      document.getElementById('stopPriceInput').value = stopVal.toFixed(decimals);
      showToast(`已按日线 9 EMA 下方 0.3% (${fmtPrice(stopVal)}) 设为做多止损`);
    } else {
      setDirection('SHORT', false);
      const stopVal = d.ema9 * 1.003;
      document.getElementById('stopPriceInput').value = stopVal.toFixed(decimals);
      showToast(`已按日线 9 EMA 上方 0.3% (${fmtPrice(stopVal)}) 设为做空止损`);
    }
  } else if (type === 'EMA21') {
    if (d.ema21 < d.lastPrice) {
      setDirection('LONG', false);
      const stopVal = d.ema21 * 0.997;
      document.getElementById('stopPriceInput').value = stopVal.toFixed(decimals);
      showToast(`已按日线 21 EMA 下方 0.3% (${fmtPrice(stopVal)}) 设为做多止损`);
    } else {
      setDirection('SHORT', false);
      const stopVal = d.ema21 * 1.003;
      document.getElementById('stopPriceInput').value = stopVal.toFixed(decimals);
      showToast(`已按日线 21 EMA 上方 0.3% (${fmtPrice(stopVal)}) 设为做空止损`);
    }
  }
  calculateAll();
}

// ==================== 策略与交互控制 ====================

function selectPreset(presetKey, shouldApplyStop = true) {
  state.preset = presetKey;
  const cfg = state.presetsConfig[presetKey] || state.presetsConfig.pullback;

  ['pullback', 'breakout', 'short'].forEach(k => {
    const el = document.getElementById(`preset-${k}`);
    if (k === presetKey) {
      const borderColor = k === 'short'
        ? 'border-rose-500/80 bg-rose-950/20'
        : k === 'breakout'
          ? 'border-cyan-500/80 bg-cyan-950/20'
          : 'border-emerald-500/80 bg-emerald-950/20';
      el.className = `text-left p-3.5 rounded-xl border-2 transition-all relative overflow-hidden shadow-lg ${borderColor}`;
    } else {
      el.className = 'text-left p-3.5 rounded-xl border border-slate-800 bg-slate-900/50 hover:bg-slate-900/90 transition-all relative overflow-hidden opacity-75 hover:opacity-100';
    }
  });

  const hintBadge = document.getElementById('presetStopHint');
  hintBadge.textContent = cfg.hintText;
  hintBadge.className = presetKey === 'short'
    ? 'text-xs font-mono text-rose-400 bg-rose-500/10 px-2 py-0.5 rounded border border-rose-500/20'
    : 'text-xs font-mono text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-500/20';
  document.getElementById('stopLogicHint').textContent = cfg.stopLogic;

  setDirection(cfg.direction, false);
  if (shouldApplyStop) {
    applyQuickStopPct(cfg.defaultStopPct);
  } else {
    calculateAll();
  }
  savePreferences();
}

function setDirection(dir, recalc = true) {
  state.direction = dir;
  const longBtn = document.getElementById('dirLongBtn');
  const shortBtn = document.getElementById('dirShortBtn');

  if (dir === 'LONG') {
    longBtn.className = 'py-1.5 rounded-md text-xs font-mono font-bold bg-emerald-500 text-slate-950 shadow transition flex items-center justify-center gap-1';
    shortBtn.className = 'py-1.5 rounded-md text-xs font-mono font-bold text-slate-400 hover:text-slate-200 transition flex items-center justify-center gap-1';
  } else {
    shortBtn.className = 'py-1.5 rounded-md text-xs font-mono font-bold bg-rose-500 text-white shadow transition flex items-center justify-center gap-1';
    longBtn.className = 'py-1.5 rounded-md text-xs font-mono font-bold text-slate-400 hover:text-slate-200 transition flex items-center justify-center gap-1';
  }

  renderQuickStopButtons();

  const entry = parseFloat(document.getElementById('entryPriceInput').value) || 100;
  const stop = parseFloat(document.getElementById('stopPriceInput').value) || 98;
  const distRatio = Math.abs(entry - stop) / entry || 0.02;
  const decimals = priceDecimals(entry);

  if (dir === 'LONG' && stop >= entry) {
    document.getElementById('stopPriceInput').value = (entry * (1 - distRatio)).toFixed(decimals);
  } else if (dir === 'SHORT' && stop <= entry) {
    document.getElementById('stopPriceInput').value = (entry * (1 + distRatio)).toFixed(decimals);
  }

  if (recalc) calculateAll();
}

function renderQuickStopButtons() {
  const container = document.getElementById('quickStopButtons');
  const pcts = state.preset === 'short' ? [0.4, 0.6, 0.8, 1.0, 1.5, 2.0] : [0.5, 1.0, 1.5, 2.0, 2.5, 3.0];
  const sign = state.direction === 'LONG' ? '-' : '+';

  container.innerHTML = pcts.map(pct => `
    <button type="button" onclick="applyQuickStopPct(${pct})" class="py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-800 text-xs font-mono transition">
      ${sign}${pct.toFixed(1)}%
    </button>
  `).join('');
}

function applyQuickStopPct(pct) {
  const entry = parseFloat(document.getElementById('entryPriceInput').value) || 0;
  if (entry <= 0) return;
  const factor = state.direction === 'LONG' ? (1 - pct / 100) : (1 + pct / 100);
  const newStop = entry * factor;
  document.getElementById('stopPriceInput').value = newStop.toFixed(priceDecimals(entry));
  calculateAll();
}

function autoFixStopPrice() {
  const cfg = state.presetsConfig[state.preset];
  applyQuickStopPct(cfg.defaultStopPct);
}

function setEquity(val) {
  document.getElementById('equityInput').value = val;
  savePreferences();
  calculateAll();
}

function syncRiskSlider(source) {
  const input = document.getElementById('riskPctInput');
  const slider = document.getElementById('riskPctSlider');
  if (source === 'slider') {
    input.value = parseFloat(slider.value).toFixed(2);
  } else {
    const val = parseFloat(input.value) || 0;
    slider.value = Math.min(3.0, Math.max(0.1, val));
  }
  savePreferences();
  calculateAll();
}

function setRiskPct(val) {
  document.getElementById('riskPctInput').value = val.toFixed(1);
  document.getElementById('riskPctSlider').value = val;
  savePreferences();
  calculateAll();
}

function setMaxPos(pct) {
  state.maxPositionPct = pct;
  [20, 25, 30, 50, 100].forEach(p => {
    const btn = document.getElementById(`maxpos-${p}`);
    if (p === pct) {
      btn.className = 'maxpos-btn py-1.5 rounded-lg text-xs font-mono font-bold bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 transition';
    } else {
      btn.className = 'maxpos-btn py-1.5 rounded-lg text-xs font-mono bg-slate-900 hover:bg-slate-800 text-slate-400 border border-slate-800 transition';
    }
  });
  savePreferences();
  calculateAll();
}

function setFirstTrimR(rVal) {
  state.firstTrimR = rVal;
  const btn3 = document.getElementById('trim-3r-btn');
  const btn5 = document.getElementById('trim-5r-btn');
  if (rVal === 3) {
    btn3.className = 'px-2.5 py-1 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 font-bold transition';
    btn5.className = 'px-2.5 py-1 rounded text-slate-400 hover:text-slate-200 transition';
  } else {
    btn5.className = 'px-2.5 py-1 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 font-bold transition';
    btn3.className = 'px-2.5 py-1 rounded text-slate-400 hover:text-slate-200 transition';
  }
  savePreferences();
  calculateAll();
}

function setRunnerR(rVal) {
  document.getElementById('runnerRSlider').value = rVal;
  savePreferences();
  calculateAll();
}

// ==================== 核心实时响应式计算引擎 ====================

function calculatePositionMetrics({ equity, riskPct, entryPrice, stopPrice, maxPositionPct, isCrypto }) {
  const riskPerShare = Math.abs(entryPrice - stopPrice);
  const stopDistancePct = (riskPerShare / entryPrice) * 100;
  const plannedRiskDollar = equity * (riskPct / 100);

  const rawQty = isCrypto
    ? plannedRiskDollar / riskPerShare
    : Math.floor(plannedRiskDollar / riskPerShare);
  const rawPositionValue = rawQty * entryPrice;
  const rawPositionPct = (rawPositionValue / equity) * 100;

  const maxAllowedPositionValue = equity * (maxPositionPct / 100);
  const maxAllowedQty = isCrypto
    ? maxAllowedPositionValue / entryPrice
    : Math.floor(maxAllowedPositionValue / entryPrice);

  const isCapped = rawQty > maxAllowedQty;
  const finalQty = isCapped ? maxAllowedQty : rawQty;
  const finalPositionValue = finalQty * entryPrice;
  const finalPositionPct = (finalPositionValue / equity) * 100;

  const effectiveRiskDollar = finalQty * riskPerShare;
  const effectiveRiskPct = (effectiveRiskDollar / equity) * 100;

  const trimQty = isCrypto ? finalQty / 3 : Math.floor(finalQty / 3);
  const runnerQty = finalQty - trimQty;

  return {
    riskPerShare,
    stopDistancePct,
    plannedRiskDollar,
    rawQty,
    rawPositionPct,
    isCapped,
    finalQty,
    finalPositionValue,
    finalPositionPct,
    effectiveRiskDollar,
    effectiveRiskPct,
    trimQty,
    runnerQty,
  };
}

function calculateAll() {
  const ticker = (document.getElementById('tickerInput').value || 'TICKER').trim().toUpperCase();
  const crypto = isCryptoSymbol(ticker);
  const unit = getUnitLabel(ticker);

  const equity = Math.max(100, parseFloat(document.getElementById('equityInput').value) || 50000);
  const riskPct = Math.max(0.05, parseFloat(document.getElementById('riskPctInput').value) || 1.0);
  const entryPrice = Math.max(0.0001, parseFloat(document.getElementById('entryPriceInput').value) || 100);
  const stopPrice = Math.max(0.0001, parseFloat(document.getElementById('stopPriceInput').value) || 98);
  const adrPct = Math.max(0.5, parseFloat(document.getElementById('adrInput').value) || 6.0);
  const runnerR = parseInt(document.getElementById('runnerRSlider').value, 10) || 10;

  // 1. 同步滑块进度条、活跃快捷标签与单笔风险警告
  updateSliderFill(document.getElementById('riskPctSlider'));
  updateSliderFill(document.getElementById('runnerRSlider'));
  updateActiveChips(ticker, equity, riskPct, runnerR);

  const riskWarningBox = document.getElementById('riskWarningBox');
  riskWarningBox.classList.toggle('hidden', riskPct <= 2.0);

  // 2. 更新方向徽章与 Hero 顶部状态条
  const dirBadge = document.getElementById('outputDirectionBadge');
  const heroAccent = document.getElementById('heroAccentBar');
  if (state.direction === 'LONG') {
    dirBadge.textContent = `▲ LONG ${ticker}`;
    dirBadge.className = 'px-2.5 py-0.5 rounded text-xs font-mono font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30';
    if (heroAccent) heroAccent.className = 'absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-emerald-400 via-teal-400 to-cyan-400';
  } else {
    dirBadge.textContent = `▼ SHORT ${ticker}`;
    dirBadge.className = 'px-2.5 py-0.5 rounded text-xs font-mono font-bold bg-rose-500/20 text-rose-400 border border-rose-500/30';
    if (heroAccent) heroAccent.className = 'absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-rose-500 via-pink-500 to-amber-400';
  }

  // 3. 校验入场价与止损价方向合理性
  const isInvalidLong = state.direction === 'LONG' && stopPrice >= entryPrice;
  const isInvalidShort = state.direction === 'SHORT' && stopPrice <= entryPrice;
  const errorBanner = document.getElementById('priceErrorBanner');

  if (isInvalidLong || isInvalidShort) {
    errorBanner.classList.remove('hidden');
    document.getElementById('priceErrorText').textContent = isInvalidLong
      ? `价格冲突：当前为做多 (LONG) 模式，止损价格 (${fmtPrice(stopPrice)}) 必须低于入场价格 (${fmtPrice(entryPrice)})。`
      : `价格冲突：当前为做空 (SHORT) 模式，止损价格 (${fmtPrice(stopPrice)}) 必须高于入场价格 (${fmtPrice(entryPrice)})。`;
    return;
  }
  errorBanner.classList.add('hidden');

  // 4. 计算仓位与风控指标
  const m = calculatePositionMetrics({
    equity,
    riskPct,
    entryPrice,
    stopPrice,
    maxPositionPct: state.maxPositionPct,
    isCrypto: crypto,
  });

  // 5. 控制仓位上限截断提示横幅
  const capBanner = document.getElementById('capTruncationBanner');
  if (m.isCapped) {
    capBanner.classList.remove('hidden');
    document.getElementById('uncappedPosHint').textContent = `原理论仓位: ${m.rawPositionPct.toFixed(1)}% (${fmtQty(m.rawQty, crypto)} ${unit})`;
    document.getElementById('capBannerStopPct').textContent = `${m.stopDistancePct.toFixed(2)}%`;
    document.getElementById('capBannerLimitPct').textContent = `${state.maxPositionPct}%`;
  } else {
    capBanner.classList.add('hidden');
  }

  // 6. 渲染核心输出 4 宫格
  document.getElementById('outShares').innerHTML = `${fmtQty(m.finalQty, crypto)} <span class="text-xs font-normal text-slate-400">${unit}</span>`;
  document.getElementById('outSharesSub').textContent = m.isCapped
    ? `已由 ${fmtQty(m.rawQty, crypto)} ${unit}截断至上限`
    : '全部按计划 1R 风险满额分配';

  document.getElementById('outPositionValue').textContent = fmtCurrency(m.finalPositionValue, 0);
  document.getElementById('outPosPctBadge').textContent = `${m.finalPositionPct.toFixed(1)}% 净值`;
  document.getElementById('posSizeBar').style.width = `${Math.min(100, m.finalPositionPct)}%`;

  document.getElementById('outEffectiveRiskDollar').textContent = `-${fmtCurrency(m.effectiveRiskDollar, 0)}`;
  document.getElementById('outEffRiskPct').textContent = `${m.effectiveRiskPct.toFixed(2)}% 净值`;
  document.getElementById('outTargetRiskCompare').textContent = m.isCapped
    ? `原计划预算: ${fmtCurrency(m.plannedRiskDollar, 0)} (${riskPct.toFixed(2)}%)`
    : `与计划 1R 预算 (${fmtCurrency(m.plannedRiskDollar, 0)}) 一致`;

  document.getElementById('outStopDistancePct').textContent = `${m.stopDistancePct.toFixed(2)}%`;
  document.getElementById('outRiskPerShare').textContent = `每${unit}风险敞口: ${fmtPrice(m.riskPerShare)} / ${unit}`;

  // 7. 止损幅度颜色徽章评估
  const stopBadge = document.getElementById('stopQualityBadge');
  const stopDistEl = document.getElementById('outStopDistancePct');
  if (m.stopDistancePct <= 2.0) {
    stopBadge.className = 'px-2.5 py-1 rounded-full text-xs font-mono font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 flex items-center gap-1.5';
    stopBadge.innerHTML = '<span class="w-2 h-2 rounded-full bg-emerald-400"></span>极窄优质止损 (&lt;=2.0%) · 高盈亏比潜力';
    stopDistEl.className = 'text-2xl sm:text-3xl font-mono font-bold text-emerald-400 tracking-tight';
  } else if (m.stopDistancePct <= 3.5) {
    stopBadge.className = 'px-2.5 py-1 rounded-full text-xs font-mono font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30 flex items-center gap-1.5';
    stopBadge.innerHTML = '<span class="w-2 h-2 rounded-full bg-amber-400"></span>常规波段止损 (2.0% - 3.5%)';
    stopDistEl.className = 'text-2xl sm:text-3xl font-mono font-bold text-amber-400 tracking-tight';
  } else {
    stopBadge.className = 'px-2.5 py-1 rounded-full text-xs font-mono font-semibold bg-rose-500/15 text-rose-300 border border-rose-500/30 flex items-center gap-1.5';
    stopBadge.innerHTML = '<span class="w-2 h-2 rounded-full bg-rose-400 animate-ping"></span>止损过宽 (&gt;3.5%) · 建议等待 5m/15m Shakeout V反压缩止损';
    stopDistEl.className = 'text-2xl sm:text-3xl font-mono font-bold text-rose-400 tracking-tight';
  }

  // 8. ADR% 校验诊断
  const adrRatio = m.stopDistancePct / adrPct;
  const adrDiag = document.getElementById('adrDiagnostic');
  if (adrRatio <= 0.35) {
    adrDiag.innerHTML = `<span class="text-emerald-400 font-mono font-bold">✓ 极佳 (${(adrRatio * 100).toFixed(0)}% ADR):</span> <span class="text-slate-300">止损幅度仅为日均波幅的 ${adrRatio.toFixed(2)} 倍，一旦日内启动顺势突破即可轻松跨越 3R。</span>`;
  } else if (adrRatio <= 0.5) {
    adrDiag.innerHTML = `<span class="text-cyan-400 font-mono font-bold">● 合理 (${(adrRatio * 100).toFixed(0)}% ADR):</span> <span class="text-slate-300">止损位于 0.5 倍 ADR 安全阈值内，符合动量股日内正常呼吸区间。</span>`;
  } else {
    adrDiag.innerHTML = `<span class="text-amber-400 font-mono font-bold">⚠ 偏宽 (${(adrRatio * 100).toFixed(0)}% ADR &gt; 50%):</span> <span class="text-slate-300">止损超过 0.5 倍日线 ADR%，不仅降低盈亏比，且日内极难拉开脱离成本的安全垫。建议切换 5m/15m 寻找更紧凑的反转点。</span>`;
  }

  // 9. 购买力与连续 5 次止损回撤模拟
  const bpStatus = document.getElementById('buyingPowerStatus');
  bpStatus.textContent = m.finalPositionPct <= 50
    ? `现金充足 (占用 ${m.finalPositionPct.toFixed(1)}% 净值，留有充裕机动仓位)`
    : `重仓集中 (占用 ${m.finalPositionPct.toFixed(1)}% 净值，请严格设置硬止损单)`;

  const remainRatioAfter5 = Math.pow(1 - (m.effectiveRiskPct / 100), 5);
  const drawdown5Pct = (1 - remainRatioAfter5) * 100;
  const drawdown5Dollar = equity * (drawdown5Pct / 100);
  document.getElementById('streakLossSim').textContent = `-${drawdown5Pct.toFixed(2)}% (-${fmtCurrency(drawdown5Dollar, 0)}) · 1 笔 5R 即可完全覆盖`;

  // 10. 计算分批止盈与动态离场路线图
  const dirSign = state.direction === 'LONG' ? 1 : -1;
  const calcTargetPrice = (r) => Math.max(0.0001, entryPrice + dirSign * r * m.riskPerShare);
  const calcMovePct = (targetP) => ((targetP - entryPrice) / entryPrice) * 100;

  const price3R = calcTargetPrice(3);
  const price5R = calcTargetPrice(5);
  const priceRunner = calcTargetPrice(runnerR);

  // 更新可视化 R 倍数价格标尺
  const ladderSummary = document.getElementById('ladderSummary');
  if (ladderSummary) {
    const totalSpanR = 1 + Math.max(runnerR, 5);
    const stopW = Math.max(7, (1 / totalSpanR) * 100);
    const seg3W = (3 / totalSpanR) * 100;
    const seg5W = (2 / totalSpanR) * 100;
    const segRunW = Math.max(0, 100 - stopW - seg3W - seg5W);
    document.getElementById('ladderStopBar').style.width = `${stopW.toFixed(1)}%`;
    document.getElementById('ladder3RBar').style.width = `${seg3W.toFixed(1)}%`;
    document.getElementById('ladder5RBar').style.width = `${seg5W.toFixed(1)}%`;
    document.getElementById('ladderRunnerBar').style.width = `${segRunW.toFixed(1)}%`;
    ladderSummary.textContent = `1R 风险 : ${runnerR}R 尾仓空间`;
    document.getElementById('ladderStopPrice').textContent = fmtPrice(stopPrice);
    document.getElementById('ladderEntryPrice').textContent = fmtPrice(entryPrice);
    document.getElementById('ladder3RPrice').textContent = fmtPrice(price3R);
    document.getElementById('ladder5RPrice').textContent = fmtPrice(price5R);
    document.getElementById('ladderRunnerLabel').textContent = `+${runnerR}R 尾仓`;
    document.getElementById('ladderRunnerPrice').textContent = fmtPrice(priceRunner);
  }

  document.getElementById('tableStopPrice').textContent = fmtPrice(stopPrice);
  document.getElementById('tableStopPct').textContent = `${calcMovePct(stopPrice) >= 0 ? '+' : ''}${calcMovePct(stopPrice).toFixed(2)}%`;
  document.getElementById('tableStopLossDollar').textContent = `-${fmtCurrency(m.effectiveRiskDollar, 0)}`;

  document.getElementById('tableBreakevenPrice').textContent = fmtPrice(entryPrice);
  document.getElementById('tableBreakevenRule').innerHTML = state.direction === 'LONG'
    ? `当 <strong>日线 9 EMA 上穿 ${fmtPrice(entryPrice)}</strong> 时，止损上移至保本位，转化为 Free Trade`
    : `当 <strong>日线 9 EMA 下穿 ${fmtPrice(entryPrice)}</strong> 时，止损下移至保本位，转化为 Free Trade`;

  const trimLabel = `${fmtQty(m.trimQty, crypto)} ${unit}`;
  const runnerLabel = `${fmtQty(m.runnerQty, crypto)} ${unit}`;

  const profit3ROneThird = m.trimQty * (3 * m.riskPerShare);
  document.getElementById('table3RPrice').textContent = fmtPrice(price3R);
  document.getElementById('table3RPct').textContent = `${calcMovePct(price3R) >= 0 ? '+' : ''}${calcMovePct(price3R).toFixed(2)}%`;
  document.getElementById('table3RAction').innerHTML = state.firstTrimR === 3
    ? `<span class="text-emerald-300 font-semibold">[当前启用]</span> 主动平仓 1/3 (<span class="font-mono font-bold text-emerald-400">${trimLabel}</span>) Sell into strength`
    : `可选减仓点：若平仓 1/3 (${trimLabel}) 可锁利 ${fmtCurrency(profit3ROneThird, 0)}`;
  document.getElementById('table3RProfit').textContent = `+${fmtCurrency(profit3ROneThird, 0)}`;

  const profit5ROneThird = m.trimQty * (5 * m.riskPerShare);
  document.getElementById('table5RPrice').textContent = fmtPrice(price5R);
  document.getElementById('table5RPct').textContent = `${calcMovePct(price5R) >= 0 ? '+' : ''}${calcMovePct(price5R).toFixed(2)}%`;
  document.getElementById('table5RAction').innerHTML = state.firstTrimR === 5
    ? `<span class="text-teal-300 font-semibold">[当前启用]</span> 主动平仓 1/3 (<span class="font-mono font-bold text-teal-400">${trimLabel}</span>) 锁定丰厚垫底利润`
    : `若在 3R 未减仓，则在此处平仓 1/3 (${trimLabel})`;
  document.getElementById('table5RProfit').textContent = `+${fmtCurrency(profit5ROneThird, 0)}`;

  const profitRunner = m.runnerQty * (runnerR * m.riskPerShare);
  document.getElementById('tableRunnerRBadge').textContent = `+${runnerR}R 尾仓奔跑`;
  document.getElementById('tableRunnerPrice').textContent = fmtPrice(priceRunner);
  document.getElementById('tableRunnerPct').textContent = `${calcMovePct(priceRunner) >= 0 ? '+' : ''}${calcMovePct(priceRunner).toFixed(2)}%`;
  document.getElementById('tableRunnerAction').innerHTML = `剩余 2/3 (<span class="font-mono font-bold text-amber-300">${runnerLabel}</span>) 沿日线 9/21 EMA 移动止盈直至趋势终结`;
  document.getElementById('tableRunnerProfit').textContent = `+${fmtCurrency(profitRunner, 0)}`;

  // 11. 综合收益与 Blended R 汇总计算
  const firstTrimProfit = state.firstTrimR === 3 ? profit3ROneThird : profit5ROneThird;
  const totalNetProfit = firstTrimProfit + profitRunner;
  const blendedR = m.effectiveRiskDollar > 0 ? (totalNetProfit / m.effectiveRiskDollar) : 0;
  const accountGrowthPct = (totalNetProfit / equity) * 100;

  document.getElementById('simTotalProfit').textContent = `+${fmtCurrency(totalNetProfit, 0)}`;
  document.getElementById('simProfitFormula').textContent = `1/3 (${trimLabel}) @ ${state.firstTrimR}R + 2/3 (${runnerLabel}) @ ${runnerR}R`;
  document.getElementById('simBlendedR').textContent = `${blendedR.toFixed(2)} R`;
  document.getElementById('simCoverLosses').textContent = Math.floor(blendedR);
  document.getElementById('simAccountGrowth').textContent = `+${accountGrowthPct.toFixed(2)}%`;
  document.getElementById('simNewEquity').textContent = `预计新净值: ${fmtCurrency(equity + totalNetProfit, 0)}`;
}

function updateChecklist() {
  const checkboxes = document.querySelectorAll('#checklistContainer input[type="checkbox"]');
  let checkedCount = 0;
  checkboxes.forEach(cb => { if (cb.checked) checkedCount++; });

  const badge = document.getElementById('checklistScoreBadge');
  const progressBar = document.getElementById('checklistProgressBar');
  const pct = (checkedCount / 5) * 100;
  if (progressBar) progressBar.style.width = `${pct}%`;

  if (checkedCount === 5) {
    badge.textContent = '得分: 5/5 (A+ 级标准信号)';
    badge.className = 'text-xs font-mono font-bold px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30';
    if (progressBar) progressBar.className = 'h-full bg-emerald-400 rounded-full transition-all duration-300';
  } else if (checkedCount >= 3) {
    badge.textContent = `得分: ${checkedCount}/5 (B 级 · 建议减半风险)`;
    badge.className = 'text-xs font-mono font-bold px-2.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30';
    if (progressBar) progressBar.className = 'h-full bg-amber-400 rounded-full transition-all duration-300';
  } else {
    badge.textContent = `得分: ${checkedCount}/5 (不达标 · 严禁强行交易)`;
    badge.className = 'text-xs font-mono font-bold px-2.5 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/30';
    if (progressBar) progressBar.className = 'h-full bg-rose-500 rounded-full transition-all duration-300';
  }
}

async function copyTradePlan() {
  const ticker = (document.getElementById('tickerInput').value || 'TICKER').trim().toUpperCase();
  const entry = document.getElementById('entryPriceInput').value;
  const stop = document.getElementById('stopPriceInput').value;
  const shares = document.getElementById('outShares').innerText.trim();
  const posVal = document.getElementById('outPositionValue').innerText;
  const posPct = document.getElementById('outPosPctBadge').innerText;
  const effRisk = document.getElementById('outEffectiveRiskDollar').innerText;
  const stopPct = document.getElementById('outStopDistancePct').innerText;
  const p3R = document.getElementById('table3RPrice').innerText;
  const p5R = document.getElementById('table5RPrice').innerText;
  const pRun = document.getElementById('tableRunnerPrice').innerText;
  const totalProf = document.getElementById('simTotalProfit').innerText;

  const planText = [
    `=== MARTIN LUK 交易执行指令 [${state.direction} ${ticker}] ===`,
    `策略模型: ${state.presetsConfig[state.preset].name}`,
    `入场价格: $${entry} | 止损价格: $${stop} (止损幅度: ${stopPct})`,
    `建议仓位: ${shares} | 名义仓位: ${posVal} (${posPct})`,
    `实际 1R 风险敞口: ${effRisk}`,
    '--- 分批止盈与移动止损计划 ---',
    `• 0R 保本触发: 日线 9 EMA 穿越 $${entry} 后上移止损至保本 (Free Trade)`,
    `• 3R 首轮减仓 (1/3仓位): ${p3R}`,
    `• 5R 强势锁利位: ${p5R}`,
    `• 尾仓 (2/3仓位) 趋势目标: ${pRun} (沿日线 9/21 EMA 移动止盈)`,
    `• 预计单笔综合净利: ${totalProf}`,
  ].join('\n');

  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(planText);
    } else {
      const textarea = document.createElement('textarea');
      textarea.value = planText;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
    showToast('交易执行计划已复制到剪贴板！');
  } catch {
    showToast('复制失败，请检查浏览器剪贴板权限');
  }
}

function showToast(msg) {
  const toast = document.getElementById('toastNotification');
  document.getElementById('toastText').textContent = msg;
  toast.classList.remove('translate-y-20', 'opacity-0');
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    toast.classList.add('translate-y-20', 'opacity-0');
    state.toastTimer = null;
  }, 2600);
}

function resetDefaults() {
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  document.getElementById('tickerInput').value = 'NVDA';
  document.getElementById('liveTickerSearch').value = 'NVDA';
  document.getElementById('equityInput').value = 50000;
  document.getElementById('riskPctInput').value = '1.0';
  document.getElementById('riskPctSlider').value = 1.0;
  document.getElementById('entryPriceInput').value = '120.00';
  document.getElementById('adrInput').value = '6.0';
  document.getElementById('runnerRSlider').value = 10;
  setMaxPos(30);
  setFirstTrimR(3);
  selectPreset('pullback');
  fetchMarketData('init');
  showToast('已重置为 Martin Luk 标准风控参数');
}

// ==================== 页面初始化 ====================

if (typeof document !== 'undefined') {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const modal = document.getElementById('apiConfigModal');
      if (modal && !modal.classList.contains('hidden')) {
        modal.classList.add('hidden');
      }
    }
  });

  document.addEventListener('DOMContentLoaded', () => {
    const prefs = loadPreferences();
    if (prefs) {
      if (prefs.ticker) {
        document.getElementById('tickerInput').value = prefs.ticker;
        document.getElementById('liveTickerSearch').value = prefs.ticker;
      }
      if (prefs.equity) document.getElementById('equityInput').value = prefs.equity;
      if (prefs.riskPct) {
        document.getElementById('riskPctInput').value = prefs.riskPct;
        document.getElementById('riskPctSlider').value = Math.min(3.0, Math.max(0.1, prefs.riskPct));
      }
      if (prefs.runnerR) document.getElementById('runnerRSlider').value = prefs.runnerR;
      setMaxPos([20, 25, 30, 50, 100].includes(prefs.maxPositionPct) ? prefs.maxPositionPct : 30);
      setFirstTrimR(prefs.firstTrimR === 5 ? 5 : 3);
      selectPreset(PRESETS_CONFIG[prefs.preset] ? prefs.preset : 'pullback');
    } else {
      setMaxPos(30);
      setFirstTrimR(3);
      selectPreset('pullback');
    }
    updateChecklist();
    fetchMarketData('init');
  });
}

// 支持 Node.js 单元测试导入
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    isCryptoSymbol,
    toBinancePair,
    getUnitLabel,
    priceDecimals,
    fmtPrice,
    fmtQty,
    calculateEMA,
    calculate20DayADR,
    calculatePositionMetrics,
  };
}
