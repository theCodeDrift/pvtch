import type { TranslateRequest } from '@pvtch/shared/lingual-command';
import type {
  ChatFragment,
  ChatMessageEvent,
} from '@pvtch/shared/twitch-eventsub';

import { v2ConfigFromEnv, type V2Config } from './config-v2';
import { targetLanguageProbability } from './detector-v2';
import { describeOpenRouterError, openRouterClient } from './openrouter';
import {
  INVISIBLE_RE,
  NO_EMOTES,
  URL_RE,
  isReactionOnly,
  preprocess,
  textFromFragments,
  type EmoteNames,
} from './preprocess';
import { translateRequestedV2, translateV2 } from './translator-v2';

/** Twitch's chat message length limit. */
export const MAX_REPLY_LENGTH = 500;

/**
 * What a translation flow decided. `quiet` is a legitimate no-op (already in
 * the target language, nothing to translate, only @usernames left); `failed`
 * means a model call failed and a retry may succeed.
 */
export type ChatTranslation =
  | { kind: 'reply'; reply: string }
  | { kind: 'quiet' }
  | { kind: 'failed' };

const USERNAME_RE = /@[a-z0-9_]+?([^a-z0-9_]|$)/gi;

/** The translation trimmed to Twitch's limit, or undefined when nothing but
 * @usernames would be left. */
export function formatReply(translation: string): string | undefined {
  if (translation.replaceAll(USERNAME_RE, '$1').trim() === '') {
    return undefined;
  }
  const trimmed = translation.trim();
  return trimmed.length > MAX_REPLY_LENGTH
    ? trimmed.slice(0, MAX_REPLY_LENGTH)
    : trimmed;
}

export type V2Outcome =
  | 'translated'
  | 'nothing-to-detect'
  | 'detection-failed'
  | 'target-language'
  | 'translate-failed'
  | 'unchanged'
  | 'usernames-only';

/** What the v2 flow did with a message. `reply` is what the bot would post. */
export interface V2Trace {
  outcome: V2Outcome;
  cleaned: string;
  /** The probability that the message is in the target language. */
  probability?: number;
  translation?: string;
  reply?: string;
  /** Why a detection or translation call failed. */
  error?: string;
}

/** The message for the translator: Twitch tags native emotes and cheermotes
 * exactly, and the channel's third-party emotes are known by name, so none
 * of them spend tokens there; URLs have nothing to translate. Mentions stay
 * in the reply. */
function textForTranslator(
  fragments: readonly ChatFragment[],
  emotes: EmoteNames
): string {
  return fragments
    .filter(({ type }) => type !== 'emote' && type !== 'cheermote')
    .map((fragment) => fragment.text)
    .join('')
    .replaceAll(INVISIBLE_RE, '')
    .replaceAll(URL_RE, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 0 && !emotes.has(token))
    .join(' ');
}

/**
 * The OpenRouter flow. It only translates when the decision model is highly
 * confident the message isn't in the target language, so a failure or any
 * doubt stays quiet. Detection runs on the message's text without emotes and
 * mentions, and is skipped when only universal reactions (lol, o7, haha)
 * are left; the translator gets the message without emotes or URLs.
 * `emotes` names the channel's third-party emotes.
 */
export async function traceChatMessageV2(
  env: Env,
  event: ChatMessageEvent,
  targetLanguage: string,
  evalConfig?: V2Config,
  emotes: EmoteNames = NO_EMOTES
): Promise<V2Trace> {
  const cleaned = preprocess(
    textFromFragments(event.message.fragments),
    emotes
  );
  if (isReactionOnly(cleaned)) {
    return { outcome: 'nothing-to-detect', cleaned };
  }

  let config: V2Config;
  try {
    config = evalConfig ?? v2ConfigFromEnv(env);
  } catch (error) {
    console.error('Lingual v2 config is invalid', error);
    return { outcome: 'detection-failed', cleaned, error: String(error) };
  }

  const client = openRouterClient(env);
  let probability: number | undefined;
  try {
    probability = await targetLanguageProbability(
      client,
      cleaned,
      targetLanguage,
      {
        api: config.detectorApi,
        model: config.detectorModel,
        disableThinking: config.detectorDisableThinking,
      }
    );
  } catch (error) {
    console.error(
      'Lingual v2 detection failed',
      describeOpenRouterError(error)
    );
    return { outcome: 'detection-failed', cleaned, error: String(error) };
  }
  console.log('Lingual v2 detection', {
    targetLanguage,
    probability,
    text: event.message.text,
    cleaned,
  });
  if (probability === undefined) {
    return { outcome: 'detection-failed', cleaned };
  }
  if (probability > config.maxTargetProbability) {
    return { outcome: 'target-language', cleaned, probability };
  }

  // Past detection a translation is required, so the translator doesn't
  // judge the language again.
  const input = textForTranslator(event.message.fragments, emotes);
  let translation: string;
  try {
    translation = await translateV2(client, input, targetLanguage, {
      model: config.translatorModel,
      disableThinking: config.translatorDisableThinking,
    });
  } catch (error) {
    console.error(
      'Lingual v2 translate failed',
      describeOpenRouterError(error)
    );
    return {
      outcome: 'translate-failed',
      cleaned,
      probability,
      error: String(error),
    };
  }

  const trace = { cleaned, probability, translation };
  if (translation.trim().toLowerCase() === input.toLowerCase()) {
    return { outcome: 'unchanged', ...trace };
  }
  const reply = formatReply(translation);
  return reply
    ? { outcome: 'translated', ...trace, reply }
    : { outcome: 'usernames-only', ...trace };
}

/** Outcomes where a model call failed, so a retry may succeed. */
const FAILED_OUTCOMES: ReadonlySet<V2Outcome> = new Set([
  'detection-failed',
  'translate-failed',
]);

/** Translate a chat message: a reply to post, quiet when the bot has nothing
 * to say, or failed when a model call failed. */
export async function translateChatMessageV2(
  env: Env,
  event: ChatMessageEvent,
  targetLanguage: string,
  emotes: EmoteNames = NO_EMOTES
): Promise<ChatTranslation> {
  const { outcome, reply } = await traceChatMessageV2(
    env,
    event,
    targetLanguage,
    undefined,
    emotes
  );
  if (reply) return { kind: 'reply', reply };
  return FAILED_OUTCOMES.has(outcome) ? { kind: 'failed' } : { kind: 'quiet' };
}

/**
 * Translate what a chatter asked for with the translate command. No
 * detection: the chatter chose the language. Quiet when only @usernames
 * would be left, failed when the model call failed.
 */
export async function translateRequestV2(
  env: Env,
  request: TranslateRequest
): Promise<ChatTranslation> {
  let config: V2Config;
  try {
    config = v2ConfigFromEnv(env);
  } catch (error) {
    console.error('Lingual v2 config is invalid', error);
    return { kind: 'failed' };
  }

  let translation: string;
  try {
    translation = await translateRequestedV2(
      openRouterClient(env),
      request.text,
      request.language,
      {
        model: config.translatorModel,
        disableThinking: config.translatorDisableThinking,
      }
    );
  } catch (error) {
    console.error(
      'Lingual v2 requested translate failed',
      describeOpenRouterError(error)
    );
    return { kind: 'failed' };
  }
  console.log('Lingual v2 requested translation', { ...request, translation });

  const reply = formatReply(translation);
  return reply ? { kind: 'reply', reply } : { kind: 'quiet' };
}
