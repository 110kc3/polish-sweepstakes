import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  findNewContests,
  escapeTelegramMarkdown,
  buildDiscordPayload,
  formatTelegramMessage,
  dispatchNotifications,
} from './notify.mjs';

test('findNewContests isolates contests not present in old snapshot', () => {
  const oldList = [{ id: 'c1' }, { id: 'c2' }];
  const newList = [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }, { id: 'c4' }];

  const diff = findNewContests(oldList, newList);
  assert.equal(diff.length, 2);
  assert.deepEqual(diff.map(i => i.id), ['c3', 'c4']);
});

test('escapeTelegramMarkdown escapes reserved characters', () => {
  const input = 'Wygraj 10.000 zł (voucher)! Szczegóły: *regulamin*';
  const escaped = escapeTelegramMarkdown(input);
  assert.equal(escaped, 'Wygraj 10\\.000 zł \\(voucher\\)\\! Szczegóły: \\*regulamin\\*');
});

test('buildDiscordPayload constructs valid embed with prize and deadline', () => {
  const item = {
    id: 'test-1',
    title: 'Wielki konkurs kawowy',
    source: 'konkursyblisko',
    url: 'https://example.com/contest',
    deadline: '2026-12-31',
    prize: {
      summary: 'Ekspres do kawy',
      value: 2500,
    },
    entry: {
      summary: 'Napisz komentarz z przepisem na kawę',
    },
    links: {
      organizer: 'https://organizer.example.com/konkurs',
    },
  };

  const payload = buildDiscordPayload(item);
  assert(payload.embeds && payload.embeds.length === 1);
  const embed = payload.embeds[0];
  assert.equal(embed.title, '🎁 Nowy konkurs bez zakupu: Wielki konkurs kawowy');
  assert.equal(embed.url, 'https://organizer.example.com/konkurs');
  assert.equal(embed.fields[0].name, 'Nagroda');
  assert.equal(embed.fields[0].value, 'Ekspres do kawy (~2500 zł)');
  assert.equal(embed.fields[1].value, '2026-12-31');
  assert.equal(embed.fields[2].value, 'Napisz komentarz z przepisem na kawę');
  assert.equal(embed.footer.text, 'Źródło: konkursyblisko • polish-sweepstakes');
});

test('formatTelegramMessage formats valid MarkdownV2 message', () => {
  const item = {
    id: 'test-2',
    title: 'Konkurs foto 2026',
    url: 'https://example.com/photo',
    deadline: '2026-11-30',
    prize: {
      summary: 'Aparat fotograficzny',
      value: 4000,
    },
    links: {
      organizer: 'https://example.com/photo',
    },
  };

  const msg = formatTelegramMessage(item);
  assert(msg.includes('*Tytuł:* Konkurs foto 2026'));
  assert(msg.includes('Aparat fotograficzny \\(\\~4000 zł\\)'));
  assert(msg.includes('[Przejdź do konkursu](https://example.com/photo)'));
});

test('dispatchNotifications skips gracefully when credentials missing', async () => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true };
  };

  const results = await dispatchNotifications({
    newContests: [{ id: 'test' }],
    discordWebhookUrl: null,
    telegramToken: null,
    telegramChatId: null,
    fetchFn: fakeFetch,
  });

  assert.equal(results.discordSent, 0);
  assert.equal(results.telegramSent, 0);
  assert.equal(calls.length, 0);
});

test('dispatchNotifications sends to Discord and Telegram when configured', async () => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true };
  };

  const results = await dispatchNotifications({
    newContests: [{ id: 'test-1', title: 'Test 1' }, { id: 'test-2', title: 'Test 2' }],
    discordWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
    telegramToken: '123456:ABC-DEF',
    telegramChatId: '-100987654321',
    fetchFn: fakeFetch,
  });

  assert.equal(results.discordSent, 2);
  assert.equal(results.telegramSent, 2);
  assert.equal(calls.length, 4);
});

const NOTIFY_SCRIPT = fileURLToPath(new URL('./notify.mjs', import.meta.url));
const COMMITTED_DATASET = new URL('../data/lotteries.json', import.meta.url);

async function runNotify(cwd, discordWebhookUrl) {
  const { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, ...env } = process.env;
  env.DISCORD_WEBHOOK_URL = discordWebhookUrl;
  const child = spawn(process.execPath, [NOTIFY_SCRIPT], { cwd, env });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  return { code, output };
}

async function withDiscordStub(run) {
  const payloads = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    payloads.push(JSON.parse(body));
    response.writeHead(204).end();
  });
  await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
  try {
    await run(`http://127.0.0.1:${server.address().port}/webhook`, payloads);
  } finally {
    await new Promise(resolve => { server.close(resolve); });
  }
}

test('the notify command reports contests added to the published dataset', async () => {
  const dataset = JSON.parse(await fs.readFile(COMMITTED_DATASET, 'utf8'));
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'notify-'));
  const dataPath = path.join(cwd, 'data', 'lotteries.json');
  const cachePath = path.join(cwd, 'data', '.notified_cache.json');
  const added = { ...dataset.items[0], id: 'test:new', url: 'https://source.example/new', links: { organizer: null, regulamin: null } };
  try {
    await fs.mkdir(path.dirname(dataPath));
    await fs.writeFile(dataPath, JSON.stringify(dataset));
    await withDiscordStub(async (webhookUrl, payloads) => {
      const baseline = await runNotify(cwd, webhookUrl);
      assert.equal(baseline.code, 0, baseline.output);
      assert.equal(JSON.parse(await fs.readFile(cachePath, 'utf8')).length, dataset.items.length);
      assert.equal(payloads.length, 0);

      await fs.writeFile(dataPath, JSON.stringify({ ...dataset, items: [added, ...dataset.items] }));
      const update = await runNotify(cwd, webhookUrl);
      assert.equal(update.code, 0, update.output);
      assert.match(update.output, /Found 1 new contests/);
      assert.equal(payloads.length, 1);
      assert.equal(payloads[0].embeds[0].url, 'https://source.example/new');

      const repeat = await runNotify(cwd, webhookUrl);
      assert.equal(repeat.code, 0, repeat.output);
      assert.equal(payloads.length, 1);
    });
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('the notify command fails on a dataset without an items list', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'notify-'));
  try {
    await fs.mkdir(path.join(cwd, 'data'));
    await fs.writeFile(path.join(cwd, 'data', 'lotteries.json'), '{}');
    const result = await runNotify(cwd, '');
    assert.equal(result.code, 1);
    assert.match(result.output, /has no items list/);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
