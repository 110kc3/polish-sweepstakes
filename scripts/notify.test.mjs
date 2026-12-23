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

async function withDiscordStub(run, statusFor = () => 204) {
  const payloads = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    payloads.push(payload);
    response.writeHead(statusFor(payload, payloads.length)).end();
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

async function withNotifyWorkspace(run) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'notify-'));
  const dataPath = path.join(cwd, 'data', 'lotteries.json');
  const cachePath = path.join(cwd, 'data', '.notified_cache.json');
  const contest = id => ({ id, title: id, url: `https://source.example/${id}` });
  try {
    await fs.mkdir(path.dirname(dataPath));
    await run({
      cwd,
      cachePath,
      publish: (...ids) => fs.writeFile(dataPath, JSON.stringify({ items: ids.map(contest) })),
      readCache: async () => JSON.parse(await fs.readFile(cachePath, 'utf8')),
    });
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}

const sentUrls = payloads => payloads.map(payload => payload.embeds[0].url);

test('the notify command sends only the failed contests again', async () => {
  await withNotifyWorkspace(async ({ cwd, publish, readCache }) => {
    let secondContestFails = true;
    const statusFor = payload => (payload.embeds[0].url.endsWith('/second') && secondContestFails ? 500 : 204);
    await withDiscordStub(async (webhookUrl, payloads) => {
      await publish('known');
      await runNotify(cwd, webhookUrl);
      await publish('known', 'first', 'second', 'third');

      const partial = await runNotify(cwd, webhookUrl);
      assert.equal(partial.code, 0, partial.output);
      assert.match(partial.output, /2 Discord, 0 Telegram, 1 failed/);
      assert.deepEqual((await readCache()).map(entry => entry.id), ['known', 'first', 'third']);

      secondContestFails = false;
      payloads.length = 0;
      await runNotify(cwd, webhookUrl);
      await runNotify(cwd, webhookUrl);
      assert.deepEqual(sentUrls(payloads), ['https://source.example/second']);
    }, statusFor);
  });
});

test('the notify command keeps contests unsent when no channel is configured', async () => {
  await withNotifyWorkspace(async ({ cwd, publish, readCache }) => {
    await publish('known');
    await runNotify(cwd, '');
    await publish('known', 'added');
    const result = await runNotify(cwd, '');
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /No notification channel is configured/);
    assert.deepEqual(await readCache(), [{ id: 'known' }]);
  });
});

test('the notify command does not send again when a contest leaves and returns', async () => {
  await withNotifyWorkspace(async ({ cwd, publish }) => {
    await withDiscordStub(async (webhookUrl, payloads) => {
      await publish('known');
      await runNotify(cwd, webhookUrl);
      await publish('known', 'added');
      await runNotify(cwd, webhookUrl);
      await publish('known');
      await runNotify(cwd, webhookUrl);
      await publish('known', 'added');
      await runNotify(cwd, webhookUrl);
      assert.equal(payloads.length, 1);
    });
  });
});

test('the notify command stops on a damaged cache and keeps it', async () => {
  await withNotifyWorkspace(async ({ cwd, cachePath, publish }) => {
    await publish('known');
    await fs.writeFile(cachePath, '[{"id":');
    const result = await runNotify(cwd, '');
    assert.equal(result.code, 1);
    assert.equal(await fs.readFile(cachePath, 'utf8'), '[{"id":');
  });
});

test('dispatchNotifications retries only the channel that failed', async () => {
  const requestedHosts = [];
  const deliveries = [];
  const dispatch = (telegramOk, pendingChannelsById) => dispatchNotifications({
    newContests: [{ id: 'contest' }],
    discordWebhookUrl: 'https://discord.example/webhook',
    telegramToken: 'test-token',
    telegramChatId: 'test-chat',
    pendingChannelsById,
    onDelivered: async (id, pending) => { deliveries.push({ id, pending }); },
    fetchFn: async url => {
      const { host } = new URL(url);
      requestedHosts.push(host);
      return { ok: host === 'discord.example' || telegramOk, status: 500 };
    },
  });

  const partial = await dispatch(false);
  assert.equal(partial.failed, 1);
  assert.deepEqual(deliveries, [{ id: 'contest', pending: ['telegram'] }]);

  requestedHosts.length = 0;
  await dispatch(true, new Map([['contest', ['telegram']]]));
  assert.deepEqual(requestedHosts, ['api.telegram.org']);
  assert.deepEqual(deliveries.at(-1), { id: 'contest', pending: [] });
});

test('dispatchNotifications does not log the webhook address or token', async context => {
  const logged = [];
  context.mock.method(console, 'error', (...parts) => { logged.push(parts.join(' ')); });
  await dispatchNotifications({
    newContests: [{ id: 'contest' }],
    discordWebhookUrl: 'https://discord.example/private-path',
    telegramToken: 'private-token',
    telegramChatId: 'chat',
    fetchFn: async url => { throw new TypeError(`Failed to parse URL from ${url}`); },
  });
  assert.equal(logged.length, 2);
  assert.doesNotMatch(logged.join(' '), /private/);
});
