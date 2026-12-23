import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function findNewContests(oldList, newList) {
  const oldIds = new Set((oldList || []).map(item => item.id));
  return (newList || []).filter(item => item && item.id && !oldIds.has(item.id));
}

export function escapeTelegramMarkdown(text) {
  return String(text || '').replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, '\\$&');
}

function contestLink(item) {
  return item.links?.organizer || item.links?.regulamin || item.url || '';
}

export function buildDiscordPayload(item) {
  const prizeVal = item.prize?.value ? ` (~${item.prize.value} zł)` : '';
  const prizeText = (item.prize?.summary || 'Brak opisu') + prizeVal;
  const link = contestLink(item);
  return {
    embeds: [{
      title: `🎁 Nowy konkurs bez zakupu: ${item.title || 'Bez tytułu'}`,
      url: link,
      color: 2450411,
      fields: [
        { name: 'Nagroda', value: prizeText, inline: true },
        { name: 'Termin', value: item.deadline || 'Brak danych', inline: true },
        { name: 'Jak wziąć udział', value: item.entry?.summary || 'Szczegóły w regulaminie' }
      ],
      footer: { text: `Źródło: ${item.source || 'polish-sweepstakes'} • polish-sweepstakes` }
    }]
  };
}

export function formatTelegramMessage(item) {
  const prizeVal = item.prize?.value ? ` (~${item.prize.value} zł)` : '';
  const prizeText = (item.prize?.summary || 'Brak opisu') + prizeVal;
  const link = contestLink(item);
  return `🎁 *Nowy konkurs bez zakupu*\n\n` +
         `*Tytuł:* ${escapeTelegramMarkdown(item.title || '')}\n` +
         `*Nagroda:* ${escapeTelegramMarkdown(prizeText)}\n` +
         `*Termin:* ${escapeTelegramMarkdown(item.deadline || 'Brak danych')}\n` +
         `[Przejdź do konkursu](${link})`;
}

function configuredChannels({ discordWebhookUrl, telegramToken, telegramChatId }) {
  const channels = [];
  if (discordWebhookUrl) {
    channels.push({ name: 'discord', url: discordWebhookUrl, buildBody: buildDiscordPayload });
  }
  if (telegramToken && telegramChatId) {
    channels.push({
      name: 'telegram',
      url: `https://api.telegram.org/bot${telegramToken}/sendMessage`,
      buildBody: item => ({
        chat_id: telegramChatId,
        text: formatTelegramMessage(item),
        parse_mode: 'MarkdownV2',
        disable_web_page_preview: false,
      }),
    });
  }
  return channels;
}

async function deliver(channel, item, fetchFn) {
  try {
    const response = await fetchFn(channel.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(channel.buildBody(item)),
    });
    if (response?.ok) return true;
    console.error(`Failed to send ${channel.name} alert for ${item.id}: HTTP ${response?.status}`);
  } catch (err) {
    console.error(`Failed to send ${channel.name} alert for ${item.id}: ${err.cause?.code ?? err.name}`);
  }
  return false;
}

export async function dispatchNotifications({
  newContests = [],
  discordWebhookUrl = process.env.DISCORD_WEBHOOK_URL,
  telegramToken = process.env.TELEGRAM_BOT_TOKEN,
  telegramChatId = process.env.TELEGRAM_CHAT_ID,
  fetchFn = globalThis.fetch,
  pendingChannelsById = new Map(),
  onDelivered = async () => {},
} = {}) {
  const channels = configuredChannels({ discordWebhookUrl, telegramToken, telegramChatId });
  const sent = { discord: 0, telegram: 0 };
  let failed = 0;

  for (const item of newContests) {
    const pending = new Set(pendingChannelsById.get(item.id) ?? channels.map(channel => channel.name));
    for (const channel of channels) {
      if (!pending.has(channel.name)) continue;
      if (await deliver(channel, item, fetchFn)) {
        sent[channel.name]++;
        pending.delete(channel.name);
        await onDelivered(item.id, [...pending]);
      } else {
        failed++;
      }
    }
  }

  return {
    discordSent: sent.discord,
    telegramSent: sent.telegram,
    failed,
    channelCount: channels.length,
    totalNew: newContests.length,
  };
}

export function datasetItems(dataset) {
  if (!Array.isArray(dataset?.items)) {
    throw new Error('data/lotteries.json has no items list');
  }
  return dataset.items;
}

async function readNotifiedCache(cachePath) {
  let cacheText;
  try {
    cacheText = await fs.readFile(cachePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const entries = JSON.parse(cacheText);
  if (!Array.isArray(entries)) throw new Error('data/.notified_cache.json is not a list');
  return entries;
}

async function writeNotifiedCache(cachePath, entries) {
  const temporaryPath = `${cachePath}.tmp`;
  await fs.writeFile(temporaryPath, JSON.stringify(entries, null, 2));
  await fs.rename(temporaryPath, cachePath);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const dataPath = path.resolve(process.cwd(), 'data/lotteries.json');
  const cachePath = path.resolve(process.cwd(), 'data/.notified_cache.json');

  let datasetText;
  try {
    datasetText = await fs.readFile(dataPath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    console.log('No data/lotteries.json found; skipping notifications.');
    process.exit(0);
  }
  const currentItems = datasetItems(JSON.parse(datasetText));

  const notifiedEntries = await readNotifiedCache(cachePath);
  if (notifiedEntries === null) {
    console.log('Initializing notification cache baseline...');
    await writeNotifiedCache(cachePath, currentItems.map(({ id }) => ({ id })));
    process.exit(0);
  }

  const entriesById = new Map(notifiedEntries.map(entry => [entry.id, entry]));
  const pendingChannelsById = new Map(
    notifiedEntries.filter(entry => entry.pending?.length).map(entry => [entry.id, entry.pending]),
  );
  const completedEntries = notifiedEntries.filter(entry => !entry.pending?.length);
  const unsentItems = findNewContests(completedEntries, currentItems);
  const retryCount = unsentItems.filter(item => pendingChannelsById.has(item.id)).length;
  console.log(`Found ${unsentItems.length - retryCount} new contests and ${retryCount} partly sent contests.`);

  const stats = await dispatchNotifications({
    newContests: unsentItems,
    pendingChannelsById,
    onDelivered: async (id, pending) => {
      entriesById.set(id, pending.length ? { id, pending } : { id });
      await writeNotifiedCache(cachePath, [...entriesById.values()]);
    },
  });
  if (stats.channelCount === 0) {
    console.log('No notification channel is configured; contests stay unsent.');
  }
  console.log(`Dispatched: ${stats.discordSent} Discord, ${stats.telegramSent} Telegram, ${stats.failed} failed.`);
  if (stats.failed > 0) console.log('The next run sends the failed messages again.');
}
