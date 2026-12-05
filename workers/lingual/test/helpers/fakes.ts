/* eslint-disable unicorn/no-null -- mirrors RPC and Twitch payloads, which use null */
import type { ChatMessageEvent } from '@pvtch/shared/twitch-eventsub';
import type { HandlerEventMessage } from '@pvtch/shared/twitch-queue';
import { vi } from 'vitest';

/** In-memory stand-in for the parts of TwitchChannel Lingual uses. */
export class FakeChannel {
  /** Claimed keys and their owners. */
  claimed = new Map<string, string | undefined>();
  /** Seen message keys and who marked them. */
  seen = new Map<string, string | undefined>();
  settings: {
    language: string | null;
    command: string;
    commandEnabled: boolean;
  } = { language: null, command: '!tr', commandEnabled: true };

  /** Same rules as TwitchChannel.claim: the owner may claim again; anyone
   * else (or no owner) may not. Lingual never marks a claim done. */
  claim(key: string, owner?: string) {
    if (this.claimed.has(key)) {
      const held = this.claimed.get(key);
      return owner !== undefined && held === owner;
    }
    this.claimed.set(key, owner);
    return true;
  }
  messageCache() {
    return {
      firstSeen: (key: string, owner?: string) => {
        if (this.seen.has(key)) return false;
        this.seen.set(key, owner);
        return true;
      },
      release: (key: string, owner: string) => {
        if (!this.seen.has(key) || this.seen.get(key) !== owner) return false;
        this.seen.delete(key);
        return true;
      },
      [Symbol.dispose]: () => {},
    };
  }
  /** The channel's third-party emote names. */
  emoteNames: string[] = [];
  emotesCalls = 0;
  emotes() {
    this.emotesCalls += 1;
    return {
      names: () => this.emoteNames,
      [Symbol.dispose]: () => {},
    };
  }
  lingual() {
    return {
      getSettings: () => this.settings,
      [Symbol.dispose]: () => {},
    };
  }
}

export const BROADCASTER_ID = 'b-123';

export const V2_VARS = {
  LINGUAL_V2_DETECTOR_API: 'decisions',
  LINGUAL_V2_DETECTOR_MODEL: 'lab/default-decider',
  LINGUAL_V2_TRANSLATOR_MODEL: 'lab/default-translator',
  LINGUAL_V2_MAX_TARGET_PROBABILITY: '0.1',
  LINGUAL_V2_DISABLE_THINKING: 'false',
};

export interface TestEnv {
  env: Env;
  channel: (id: string) => FakeChannel;
  send: ReturnType<typeof vi.fn>;
}

export function createTestEnv(): TestEnv {
  const channels = new Map<string, FakeChannel>();
  const channel = (id: string) => {
    let found = channels.get(id);
    if (!found) {
      found = new FakeChannel();
      channels.set(id, found);
    }
    return found;
  };
  const send = vi.fn(() => Promise.resolve());

  const env = {
    ...V2_VARS,
    TWITCH_EVENTS: { send },
    TWITCH_CHANNEL: {
      idFromName: (name: string) => name,
      get: (name: string) => channel(name.slice('twitch:'.length)),
    },
  } as unknown as Env;

  return { env, channel, send };
}

export function chatEvent(
  overrides: Partial<ChatMessageEvent> = {}
): ChatMessageEvent {
  return {
    broadcaster_user_id: BROADCASTER_ID,
    broadcaster_user_login: 'streamer',
    chatter_user_id: 'viewer-9',
    chatter_user_login: 'viewer',
    message_id: 'msg-1',
    message: {
      text: 'hola amigos, ¿cómo están todos esta noche?',
      fragments: [
        { type: 'text', text: 'hola amigos, ¿cómo están todos esta noche?' },
      ],
    },
    badges: [],
    source_broadcaster_user_id: null,
    ...overrides,
  };
}

/** A routed chat event as pvtch-twitch puts it on `lingual-events`. */
export function handlerEvent(
  event: ChatMessageEvent = chatEvent(),
  overrides: Partial<HandlerEventMessage> = {}
): HandlerEventMessage {
  return {
    kind: 'handler-event',
    handlerId: 'lingual',
    broadcasterId: event.broadcaster_user_id,
    senderId: 'pvtchbot',
    messageId: 'm-1',
    subscriptionType: 'channel.chat.message',
    timestamp: Date.now(),
    event,
    flags: [],
    ...overrides,
  };
}
