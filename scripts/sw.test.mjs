import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { SimulatedBrowser } from './service-worker-simulator.mjs';

const WORKER = process.env.SERVICE_WORKER || fileURLToPath(new URL('../site/sw.js', import.meta.url));
const SITE = 'https://110kc3.github.io/polish-sweepstakes/';
const OFFLINE_FILES = ['./', 'styles.css', 'app.js', 'manifest.webmanifest', 'favicon.svg', 'og-image.svg', 'data/lotteries.json'];
const SITE_FILES = [...OFFLINE_FILES, 'index.html', 'feed.xml', 'data/lotteries.csv', 'data/active.md'];
const contentOf = (label, file) => `${label} ${file === 'index.html' ? './' : file}`;
const release = (label) => Object.fromEntries(
  SITE_FILES.map((file) => [new URL(file, SITE).pathname, contentOf(label, file)])
);

async function browserOnRelease(label) {
  const browser = new SimulatedBrowser(SITE, release(label));
  await browser.installWorker(WORKER);
  return browser;
}

async function assertVisits(browser, label, files) {
  for (const file of files) assert.equal(await browser.visit(file), contentOf(label, file));
}

test('a browser holding the sweepstakes-v1 cache gets new content and drops the old cache', async () => {
  const browser = new SimulatedBrowser(SITE, release('new'));
  await browser.seedCache('sweepstakes-v1', release('old'));
  await browser.installWorker(WORKER);
  assert.equal(browser.cacheStorage.has('sweepstakes-v1'), false);
  await assertVisits(browser, 'new', SITE_FILES);
});

test('pages, code, data and feeds show each later release on the first online visit', async () => {
  const browser = await browserOnRelease('day1');
  await assertVisits(browser, 'day1', SITE_FILES);
  browser.server = release('day30');
  await assertVisits(browser, 'day30', SITE_FILES);
});

test('the listing opens offline straight after installation, also with filters in the address', async () => {
  const browser = await browserOnRelease('day1');
  browser.online = false;
  await assertVisits(browser, 'day1', [...OFFLINE_FILES, 'index.html']);
  assert.equal(await browser.visit('./?preset=72h'), 'day1 ./');
});

test('offline visits show the last release seen online, including opened feeds', async () => {
  const browser = await browserOnRelease('day1');
  browser.server = release('day30');
  await assertVisits(browser, 'day30', SITE_FILES);
  browser.online = false;
  await assertVisits(browser, 'day30', SITE_FILES);
});

test('server errors and missing pages do not replace the offline copy', async () => {
  const browser = await browserOnRelease('day1');
  const root = new URL(SITE).pathname;
  browser.server = { ...release('day1'), [root]: { status: 503, body: 'outage' }, [`${root}app.js`]: { status: 404, body: 'gone' } };
  assert.equal(await browser.visit('./'), 'day1 ./');
  assert.equal(await browser.visit('app.js'), 'gone');
  browser.online = false;
  await assertVisits(browser, 'day1', ['./', 'app.js']);
});

test('caches of other projects on the same origin are kept', async () => {
  const browser = new SimulatedBrowser(SITE, release('day1'));
  await browser.seedCache('gliwice-pools-v2', { '/pool-gliwice-automation/': 'pools' });
  await browser.installWorker(WORKER);
  assert.equal(browser.cacheStorage.has('gliwice-pools-v2'), true);
});
