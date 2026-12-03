import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  isCryptoSymbol,
  toBinancePair,
  getUnitLabel,
  priceDecimals,
  fmtQty,
  calculateEMA,
  calculate20DayADR,
  calculatePositionMetrics,
} = require('../public/app.js');

test('crypto symbol helpers work across common formats', () => {
  assert.equal(isCryptoSymbol('BTCUSDT'), true);
  assert.equal(isCryptoSymbol('ETHUSD'), true);
  assert.equal(isCryptoSymbol('SOL-USD'), true);
  assert.equal(isCryptoSymbol('NVDA'), false);

  assert.equal(toBinancePair('BTC-USD'), 'BTCUSDT');
  assert.equal(toBinancePair('SOLUSD'), 'SOLUSDT');
  assert.equal(toBinancePair('ETHUSDT'), 'ETHUSDT');

  assert.equal(getUnitLabel('NVDA'), '股');
  assert.equal(getUnitLabel('BTCUSDT'), 'BTC');
  assert.equal(getUnitLabel('SOL-USD'), 'SOL');
});

test('priceDecimals adapts to low and high priced instruments', () => {
  assert.equal(priceDecimals(0.1542), 4);
  assert.equal(priceDecimals(4.25), 3);
  assert.equal(priceDecimals(138.6), 2);
});

test('calculateEMA uses standard SMA seed', () => {
  // Constant series -> EMA equals constant
  assert.equal(calculateEMA(Array(30).fill(50), 9), 50);

  // Known 3-period EMA: [10, 20, 30, 40] -> SMA(3)=20, k=0.5 -> EMA = 40*0.5 + 20*0.5 = 30
  assert.equal(calculateEMA([10, 20, 30, 40], 3), 30);
});

test('calculate20DayADR averages the last 20 daily ranges', () => {
  const highs = Array(25).fill(105);
  const lows = Array(25).fill(100);
  // (105/100 - 1) * 100 = 5%
  assert.ok(Math.abs(calculate20DayADR(highs, lows) - 5.0) < 1e-9);
});

test('calculatePositionMetrics caps equity positions and supports fractional crypto', () => {
  // Equity: $50,000, 1% risk ($500), entry $100, stop $99 ($1 risk -> 500 shares = $50k = 100%), capped at 30% ($15k = 150 shares)
  const eq = calculatePositionMetrics({
    equity: 50000,
    riskPct: 1.0,
    entryPrice: 100,
    stopPrice: 99,
    maxPositionPct: 30,
    isCrypto: false,
  });
  assert.equal(eq.isCapped, true);
  assert.equal(eq.rawQty, 500);
  assert.equal(eq.finalQty, 150);
  assert.equal(eq.effectiveRiskDollar, 150);
  assert.equal(eq.trimQty, 50);
  assert.equal(eq.runnerQty, 100);

  // Crypto: $50,000, 1% risk ($500), BTC @ $92,000, stop $90,160 (2% stop = $1,840/BTC)
  // Uncapped: 500 / 1840 = 0.2717 BTC ($25,000 = 50%), capped at 30% ($15,000) -> 0.1630 BTC (previously 0 shares!)
  const btc = calculatePositionMetrics({
    equity: 50000,
    riskPct: 1.0,
    entryPrice: 92000,
    stopPrice: 90160,
    maxPositionPct: 30,
    isCrypto: true,
  });
  assert.equal(btc.isCapped, true);
  assert.ok(btc.finalQty > 0.16 && btc.finalQty < 0.17);
  assert.equal(fmtQty(btc.finalQty, true), '0.163');
});
