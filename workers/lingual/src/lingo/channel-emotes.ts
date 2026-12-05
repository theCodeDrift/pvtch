import { NO_EMOTES, type EmoteNames } from './preprocess';

/** How long this isolate reuses a channel's emote names before asking the
 * channel again. The channel refreshes its own copy hourly. */
export const EMOTE_NAMES_TTL_MS = 5 * 60 * 1000;

/** The most channels kept; the oldest goes first past this. */
const MAX_CHANNELS = 500;

const cache = new Map<string, { names: EmoteNames; expiresAt: number }>();

/** Requests in flight, so a burst on a cold isolate makes one RPC. */
const loading = new Map<string, Promise<EmoteNames>>();

/**
 * The channel's third-party emote names, as a Set built once per
 * EMOTE_NAMES_TTL_MS, so a busy chat costs one RPC every few minutes rather
 * than one per message. A failure leaves emotes unfiltered rather than
 * failing the message: the last names this isolate had, or none.
 */
export function channelEmoteNames(
  channel: ReturnType<Env['TWITCH_CHANNEL']['get']>,
  broadcasterId: string,
  now = Date.now()
): Promise<EmoteNames> {
  const cached = cache.get(broadcasterId);
  if (cached && cached.expiresAt > now) return Promise.resolve(cached.names);

  let pending = loading.get(broadcasterId);
  if (!pending) {
    pending = loadEmoteNames(channel, broadcasterId, now).finally(() => {
      loading.delete(broadcasterId);
    });
    loading.set(broadcasterId, pending);
  }
  return pending;
}

async function loadEmoteNames(
  channel: ReturnType<Env['TWITCH_CHANNEL']['get']>,
  broadcasterId: string,
  now: number
): Promise<EmoteNames> {
  const cached = cache.get(broadcasterId);
  try {
    using emotes = await channel.emotes();
    const names: EmoteNames = new Set(await emotes.names());
    cache.delete(broadcasterId);
    cache.set(broadcasterId, { names, expiresAt: now + EMOTE_NAMES_TTL_MS });
    if (cache.size > MAX_CHANNELS) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return names;
  } catch (error) {
    console.warn('Lingual could not load channel emotes', {
      broadcasterId,
      error: String(error),
    });
    return cached?.names ?? NO_EMOTES;
  }
}

/** Test-only: forget every channel. */
export function clearEmoteNameCache(): void {
  cache.clear();
  loading.clear();
}
