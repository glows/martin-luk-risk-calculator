import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSymbol,
  parseDate,
  parseBars,
  makeChart,
  validChart,
  onRequestGet,
} from '../functions/api/quote.js';

test('normalizeSymbol validates and uppercases symbols', () => {
  assert.equal(normalizeSymbol(' nvda '), 'NVDA');
  assert.equal(normalizeSymbol('brk.b'), 'BRK.B');
  assert.equal(normalizeSymbol('^GSPC'), '^GSPC');
  assert.equal(normalizeSymbol(''), '');
  assert.equal(normalizeSymbol('NVDA;DROP TABLE'), '');
  assert.equal(normalizeSymbol('A'.repeat(21)), '');
});

test('parseDate supports ISO and US date formats', () => {
  assert.equal(parseDate('2026-03-15')?.date, '2026-03-15');
  assert.equal(parseDate('3/5/2026')?.date, '2026-03-05');
  assert.equal(parseDate('not-a-date'), null);
});

test('parseBars filters invalid OHLC rows and sorts ascending', () => {
  const rows = [
    { date: '2026-03-03', open: '105', high: '110', low: '102', close: '108', volume: '1000' },
    { date: '2026-03-01', open: '100', high: '104', low: '99', close: '103', volume: '900' },
    // Invalid: high < close
    { date: '2026-03-02', open: '100', high: '101', low: '99', close: '105', volume: '500' },
    // Invalid: negative volume
    { date: '2026-03-04', open: '100', high: '105', low: '99', close: '102', volume: '-10' },
  ];
  const bars = parseBars(rows, r => r);
  assert.equal(bars.length, 2);
  assert.equal(bars[0].date, '2026-03-01');
  assert.equal(bars[1].date, '2026-03-03');
});

test('makeChart and validChart require at least 50 valid bars', () => {
  const makeBars = (count) => Array.from({ length: count }, (_, i) => {
    const day = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    return {
      date: day,
      timestamp: Math.floor(Date.parse(day + 'T16:00:00Z') / 1000),
      open: 100 + i,
      high: 105 + i,
      low: 98 + i,
      close: 102 + i,
      volume: 100000,
    };
  });

  assert.equal(validChart(makeChart('NVDA', makeBars(49), 'Test')), false);
  const chart = makeChart('NVDA', makeBars(55), 'Test (daily/delayed)', { price: 160 });
  assert.equal(validChart(chart), true);
  assert.equal(chart.chart.result[0].meta.regularMarketPrice, 160);
});

test('onRequestGet returns 400 for invalid symbol', async () => {
  const req = new Request('https://example.com/api/quote?symbol=INVALID!!');
  const res = await onRequestGet({ request: req, waitUntil: () => {} });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error, 'Invalid symbol');
});
