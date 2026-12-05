import { RpcTarget } from 'cloudflare:workers';

/** How long fetched emote names are used before they are fetched again. */
export const EMOTE_REFRESH_MS = 60 * 60 * 1000;

/** How soon a provider that failed is tried again. */
export const EMOTE_RETRY_MS = 5 * 60 * 1000;

/** A provider slower than this counts as failed. */
export const EMOTE_FETCH_TIMEOUT_MS = 3000;

/** Where a set of emote names comes from, and how to read its response. */
export interface EmoteSource {
  id: string;
  /** The URL to fetch for a broadcaster. */
  url: (broadcasterId: string) => string;
  /** The emote names in a response body; throws when it isn't the expected
   * shape. */
  names: (body: unknown) => string[];
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Expected an object');
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new TypeError('Expected an array');
  return value;
}

/** The string `key` of each object in `items`, skipping any without one. */
function field(items: unknown, key: string): string[] {
  const names: string[] = [];
  for (const item of asArray(items)) {
    const value = asRecord(item)[key];
    if (typeof value === 'string' && value.length > 0) names.push(value);
  }
  return names;
}

/** FFZ answers with `sets` keyed by id; `ids` picks which to read. */
function ffzSetNames(sets: unknown, ids: unknown[]): string[] {
  const byId = asRecord(sets);
  return ids.flatMap((id) => {
    const set = byId[String(id)];
    return set === undefined ? [] : field(asRecord(set).emoticons, 'name');
  });
}

/**
 * The third-party emote providers chat uses: each has a channel set and a
 * global set. These are public APIs that need no credentials. A channel
 * without an account on a provider gets a 404, which means no emotes.
 */
export const EMOTE_SOURCES: readonly EmoteSource[] = [
  {
    id: '7tv',
    url: (id) => `https://7tv.io/v3/users/twitch/${id}`,
    names: (body) => {
      // A 7TV account with no active set has `emote_set: null`, and an
      // empty set can leave out `emotes`: both mean no emotes, not a failure.
      const set = asRecord(body).emote_set;
      if (set === null || set === undefined) return [];
      const { emotes } = asRecord(set);
      return emotes === null || emotes === undefined
        ? []
        : field(emotes, 'name');
    },
  },
  {
    id: '7tv-global',
    url: () => 'https://7tv.io/v3/emote-sets/global',
    names: (body) => field(asRecord(body).emotes, 'name'),
  },
  {
    id: 'bttv',
    url: (id) => `https://api.betterttv.net/3/cached/users/twitch/${id}`,
    names: (body) => {
      const user = asRecord(body);
      return [
        ...field(user.channelEmotes, 'code'),
        ...field(user.sharedEmotes, 'code'),
      ];
    },
  },
  {
    id: 'bttv-global',
    url: () => 'https://api.betterttv.net/3/cached/emotes/global',
    names: (body) => field(body, 'code'),
  },
  {
    id: 'ffz',
    url: (id) => `https://api.frankerfacez.com/v1/room/id/${id}`,
    names: (body) => {
      const { room, sets } = asRecord(body);
      return ffzSetNames(sets, [asRecord(room).set]);
    },
  },
  {
    id: 'ffz-global',
    url: () => 'https://api.frankerfacez.com/v1/set/global',
    names: (body) => {
      const { default_sets, sets } = asRecord(body);
      return ffzSetNames(sets, asArray(default_sets));
    },
  },
];

interface SourceState {
  names: string[];
  /** When to fetch this source again. */
  refreshAt: number;
}

/**
 * The channel's third-party emote names (7TV, BetterTTV, FrankerFaceZ,
 * channel and global), reached through `channel.emotes()`. Twitch tags its
 * own emotes in chat messages, but these arrive as plain words, so Lingual
 * needs their names to leave them out of what it detects and translates.
 *
 * Memory only, like the message cache: an evicted object fetches again on
 * its next use. Each provider refreshes on its own, so one that is down
 * keeps its last names and is retried sooner, and never holds up the rest.
 */
export class ChannelEmotes extends RpcTarget {
  private sources = new Map<string, SourceState>();
  private refreshing: Promise<void> | undefined;

  constructor(
    private broadcasterId: () => string,
    private fetcher: typeof fetch = (input, init) => fetch(input, init),
    private emoteSources: readonly EmoteSource[] = EMOTE_SOURCES
  ) {
    super();
  }

  /**
   * Every emote name, deduplicated. The first call waits for the providers
   * (each bounded by EMOTE_FETCH_TIMEOUT_MS); later calls answer at once
   * and refresh stale providers in the background.
   */
  async names(): Promise<string[]> {
    const loaded = this.sources.size > 0;
    const refresh = this.refreshStale();
    if (!loaded) await refresh;
    return [...new Set([...this.sources.values()].flatMap((s) => s.names))];
  }

  /** Fetch every stale provider, one refresh at a time. */
  private refreshStale(): Promise<void> {
    const now = Date.now();
    const stale = this.emoteSources.filter(
      (source) => (this.sources.get(source.id)?.refreshAt ?? 0) <= now
    );
    if (this.refreshing || stale.length === 0) {
      return this.refreshing ?? Promise.resolve();
    }
    this.refreshing = Promise.all(
      stale.map((source) => this.refreshSource(source))
    )
      .then(() => {})
      .finally(() => {
        this.refreshing = undefined;
      });
    return this.refreshing;
  }

  private async refreshSource(source: EmoteSource): Promise<void> {
    const previous = this.sources.get(source.id);
    try {
      const names = await this.fetchNames(source);
      this.sources.set(source.id, {
        names,
        refreshAt: Date.now() + EMOTE_REFRESH_MS,
      });
    } catch (error) {
      console.warn('Could not fetch emotes', {
        source: source.id,
        error: String(error),
      });
      this.sources.set(source.id, {
        names: previous?.names ?? [],
        refreshAt: Date.now() + EMOTE_RETRY_MS,
      });
    }
  }

  private async fetchNames(source: EmoteSource): Promise<string[]> {
    const response = await this.fetcher(source.url(this.broadcasterId()), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(EMOTE_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return [];
      throw new Error(`HTTP ${response.status}`);
    }
    return source.names(await response.json());
  }
}
