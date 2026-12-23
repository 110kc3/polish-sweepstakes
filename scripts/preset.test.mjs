import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';

const appSource = fs.readFileSync('site/app.js', 'utf8');

function topLevelFunction(name) {
  const source = appSource.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm'))?.[0];
  assert.ok(source, `site/app.js must define ${name}`);
  return source;
}

const presetSource = ['itemTagSlugs', 'addDaysToWarsawDate', 'matchesPreset'].map(topLevelFunction).join('\n');
const { matchesPreset } = vm.runInNewContext(`${tagKindsSource()}\n${presetSource}\n({ matchesPreset })`);

function tagKindsSource() {
  return appSource.match(/^let tagKinds = .*$/m)[0];
}

test('site/app.js implements matchesPreset and addDaysToWarsawDate', () => {
  const code = fs.readFileSync('site/app.js', 'utf8');
  assert.ok(code.includes('function addDaysToWarsawDate'), 'Must define addDaysToWarsawDate');
  assert.ok(code.includes('function matchesPreset'), 'Must define matchesPreset');
  assert.ok(code.includes('updatePresetChipsUI'), 'Must define updatePresetChipsUI');
  assert.ok(code.includes('presetChips'), 'Must register presetChips element');
});

test('preset matching logic works as specified', () => {
  const today = '2026-11-04';

  assert.equal(matchesPreset({ deadline: '2026-11-05' }, '72h', today), true);
  assert.equal(matchesPreset({ deadline: '2026-11-07' }, '72h', today), true);
  assert.equal(matchesPreset({ deadline: '2026-11-08' }, '72h', today), false);
  assert.equal(matchesPreset({ deadline: '2026-11-03' }, '72h', today), false);

  assert.equal(matchesPreset({ prize: { value: 5000 } }, 'high-value', today), true);
  assert.equal(matchesPreset({ prize: { value: 12000 } }, 'high-value', today), true);
  assert.equal(matchesPreset({ prize: { value: 4999 } }, 'high-value', today), false);
  assert.equal(matchesPreset({ prize: null }, 'high-value', today), false);

  assert.equal(matchesPreset({ publishedAt: '2026-11-02T10:00:00Z' }, 'new', today), true);
  assert.equal(matchesPreset({ publishedAt: '2026-10-25T10:00:00Z' }, 'new', today), false);

  assert.equal(matchesPreset({ tags: { nagroda: ['voucher'] } }, 'vouchers', today), true);
  assert.equal(matchesPreset({ tags: { nagroda: ['karta-podarunkowa'] } }, 'vouchers', today), true);
  assert.equal(matchesPreset({ tags: { nagroda: ['gotowka'] } }, 'vouchers', today), false);
});

for (const timeZone of ['UTC', 'Europe/Warsaw', 'America/New_York', 'Pacific/Auckland']) {
  test(`preset limits do not depend on the visitor time zone (${timeZone})`, () => {
    const script = `${topLevelFunction('addDaysToWarsawDate')}
      console.log([['2026-12-23', 3], ['2026-12-23', -7], ['2026-12-30', 3], ['2026-03-28', 3]]
        .map(([day, days]) => addDaysToWarsawDate(day, days)).join());`;
    const limits = execFileSync(process.execPath, ['-e', script], { env: { ...process.env, TZ: timeZone }, encoding: 'utf8' });
    assert.equal(limits.trim(), '2026-12-26,2026-12-16,2027-01-02,2026-03-31');
  });
}

test('site/index.html includes presetChips container and chips', () => {
  const html = fs.readFileSync('site/index.html', 'utf8');
  assert.ok(html.includes('id="presetChips"'), 'index.html must contain presetChips container');
  assert.ok(html.includes('data-preset="72h"'), 'index.html must contain 72h preset button');
  assert.ok(html.includes('data-preset="high-value"'), 'index.html must contain high-value preset button');
  assert.ok(html.includes('data-preset="new"'), 'index.html must contain new preset button');
  assert.ok(html.includes('data-preset="vouchers"'), 'index.html must contain vouchers preset button');
});
