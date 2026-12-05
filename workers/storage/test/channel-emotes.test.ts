import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ChannelEmotes,
  EMOTE_REFRESH_MS,
  EMOTE_RETRY_MS,
} from '../src/durable-objects/twitch-channel/plugins/channel-emotes';

const BROADCASTER_ID = '123';

/** Responses shaped like each provider's, trimmed to what is read. */
const RESPONSES: Record<string, unknown> = {
  [`https://7tv.io/v3/users/twitch/${BROADCASTER_ID}`]: {
    id: 'x',
    emote_set: { emotes: [{ name: 'om' }, { name: 'Wokege' }] },
  },
  'https://7tv.io/v3/emote-sets/global': {
    emotes: [{ name: 'EZ' }, { name: 'om' }],
  },
  [`https://api.betterttv.net/3/cached/users/twitch/${BROADCASTER_ID}`]: {
    channelEmotes: [{ code: 'catJAM' }],
    sharedEmotes: [{ code: 'KEKW' }],
  },
  'https://api.betterttv.net/3/cached/emotes/global': [{ code: 'monkaS' }],
  [`https://api.frankerfacez.com/v1/room/id/${BROADCASTER_ID}`]: {
    room: { set: 42 },
    sets: { '42': { emoticons: [{ name: 'OMEGALUL' }] } },
  },
  'https://api.frankerfacez.com/v1/set/global': {
    default_sets: [3],
    sets: {
      '3': { emoticons: [{ name: 'ZrehplaR' }] },
      '4': { emoticons: [{ name: 'NotDefault' }] },
    },
  },
};

const ALL_NAMES = [
  'om',
  'Wokege',
  'EZ',
  'catJAM',
  'KEKW',
  'monkaS',
  'OMEGALUL',
  'ZrehplaR',
];

describe('ChannelEmotes', () => {
  let responses: Record<string, unknown>;
  let failing: Set<string>;
  let fetcher: ReturnType<typeof vi.fn>;
  let emotes: ChannelEmotes;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    responses = { ...RESPONSES };
    failing = new Set();
    fetcher = vi.fn((input: string) => {
      if (failing.has(input)) {
        return Promise.resolve(new Response('down', { status: 503 }));
      }
      return Promise.resolve(
        input in responses
          ? Response.json(responses[input])
          : new Response('not found', { status: 404 })
      );
    });
    emotes = new ChannelEmotes(
      () => BROADCASTER_ID,
      fetcher as unknown as typeof fetch
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reads channel and global emotes from every provider', async () => {
    expect(new Set(await emotes.names())).toEqual(new Set(ALL_NAMES));
    expect(fetcher).toHaveBeenCalledTimes(6);
  });

  it('treats a provider with no account for the channel as no emotes', async () => {
    delete responses[`https://7tv.io/v3/users/twitch/${BROADCASTER_ID}`];

    const names = await emotes.names();

    expect(names).not.toContain('Wokege');
    expect(names).toContain('catJAM');
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('treats a 7TV account without an active set as no emotes', async () => {
    const url = `https://7tv.io/v3/users/twitch/${BROADCASTER_ID}`;
    // eslint-disable-next-line unicorn/no-null -- 7TV's payload uses null
    responses[url] = { id: 'x', emote_set: null };

    const names = await emotes.names();

    expect(names).not.toContain('Wokege');
    expect(console.warn).not.toHaveBeenCalled();

    // Fetched again on the normal schedule, not the failure retry.
    fetcher.mockClear();
    vi.advanceTimersByTime(EMOTE_RETRY_MS);
    await emotes.names();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('fetches once for concurrent first calls', async () => {
    await Promise.all([emotes.names(), emotes.names()]);

    expect(fetcher).toHaveBeenCalledTimes(6);
  });

  it('answers from memory until the names are stale, then refreshes in the background', async () => {
    await emotes.names();
    await emotes.names();
    expect(fetcher).toHaveBeenCalledTimes(6);

    vi.advanceTimersByTime(EMOTE_REFRESH_MS);
    responses['https://7tv.io/v3/emote-sets/global'] = {
      emotes: [{ name: 'NewOne' }],
    };

    // The stale names answer at once; the refresh lands after.
    expect(await emotes.names()).not.toContain('NewOne');
    await vi.runAllTimersAsync();
    expect(fetcher).toHaveBeenCalledTimes(12);
    expect(await emotes.names()).toContain('NewOne');
  });

  it('keeps a failing provider’s last names and retries it sooner', async () => {
    await emotes.names();

    vi.advanceTimersByTime(EMOTE_REFRESH_MS);
    const bttv = `https://api.betterttv.net/3/cached/users/twitch/${BROADCASTER_ID}`;
    failing.add(bttv);
    await emotes.names();
    await vi.runAllTimersAsync();

    expect(await emotes.names()).toContain('catJAM');
    expect(console.warn).toHaveBeenCalledWith('Could not fetch emotes', {
      source: 'bttv',
      error: 'Error: HTTP 503',
    });

    failing.clear();
    fetcher.mockClear();
    vi.advanceTimersByTime(EMOTE_RETRY_MS);
    await emotes.names();
    await vi.runAllTimersAsync();

    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith(bttv, expect.anything());
  });

  it('has no names when every provider fails at first', async () => {
    fetcher.mockRejectedValue(new Error('network'));

    expect(await emotes.names()).toEqual([]);
  });

  it('skips a response that is not the expected shape', async () => {
    responses['https://7tv.io/v3/emote-sets/global'] = { nope: true };

    const names = await emotes.names();

    expect(names).not.toContain('EZ');
    expect(names).toContain('om');
  });
});
