// Lingual's chat preprocessing, started from Lingo's language detection
// (since removed from workers/core).

import type { ChatFragment } from '@pvtch/shared/twitch-eventsub';

export const URL_RE = /https?:\/\/\S+/gi;
const MENTION_RE = /@[a-z0-9_]{1,25}/gi;

/** Characters with no visible form. Chat clients append them so Twitch's
 * duplicate-message check lets a repeat through ("om" + U+034F), so they
 * would make a repeat look new and leave words that look like text. */
export const INVISIBLE_RE = /\p{Default_Ignorable_Code_Point}/gu;

/** Third-party emote names (7TV, BetterTTV, FrankerFaceZ) for a channel.
 * Twitch tags its own emotes in fragments; these arrive as plain words. */
export type EmoteNames = ReadonlySet<string>;

export const NO_EMOTES: EmoteNames = new Set();

// An internal capital transition (PogChamp, monkaW, peepoSad, 4Head) marks a
// token as an emote even when the channel's emote lists don't name it.
// Natural words almost never have one. Capitals alone don't count: shouting
// (WHAT IS THAT) is text to detect, and the emote lists cover emotes like
// KEKW and WICKED.
const EMOTE_INTERNAL_CAP_RE = /[a-z0-9][A-Z]/;

/** Whether a whitespace-separated token is an emote rather than a word. */
function isEmoteToken(token: string, emotes: EmoteNames): boolean {
  return emotes.has(token) || EMOTE_INTERNAL_CAP_RE.test(token);
}

// Natural language essentially never has 3+ consecutive identical letters but
// stream chat does constantly ("yeeesss", "haiiiiii", "atissssssssssaaaaa").
// Collapsing 3+ runs to 2 chars normalizes these reaction-style inputs (so
// repeats match) while preserving legitimate doubles like "bookkeeper",
// "Hawaii", "Mississippi". The `u` flag keeps the regex codepoint-aware so
// CJK and other non-BMP characters don't get split mid-character.
const REPEATED_CHAR_RUN_RE = /(.)\1{2,}/gu;
const collapseRepeats = (s: string): string =>
  s.replaceAll(REPEATED_CHAR_RUN_RE, '$1$1');

/** Detection input: no URLs, mentions, emotes or invisible characters. */
export function preprocess(
  input: string,
  emotes: EmoteNames = NO_EMOTES
): string {
  const stripped = input
    .replaceAll(INVISIBLE_RE, '')
    .replaceAll(URL_RE, ' ')
    .replaceAll(MENTION_RE, ' ');
  const kept: string[] = [];
  for (const token of stripped.split(/\s+/)) {
    if (token.length === 0) continue;
    if (isEmoteToken(token, emotes)) continue;
    kept.push(token);
  }
  return collapseRepeats(kept.join(' ').trim());
}

// Reactions that read the same in any language, so a message made only of
// them never needs translating: laughter (lol, lmao, xd, haha, jaja, kkk,
// www, 草, ㅋㅋ, 555), sounds (aaa, ooo, hmm, mhm, uhh, erm, oop, oof, ow,
// ohh), emoticons once punctuation is gone (D: and :O are "d" and "o"), and
// chat shorthand (o7, w, l, gg, ez, pog, 67, smh, wtf, omg). Matched against
// a lowercased token without punctuation or symbols.
const REACTION_RE = new RegExp(
  `^(?:${[
    'l+o+l+',
    'l+u+l+',
    'l+m+f*a+o+',
    'x+d+',
    'o7',
    '[do]',
    'a+',
    'o+',
    'h+m+',
    'm+h+m+',
    'u+h+',
    'u+m+',
    'e+r+m+',
    'o+p+s*',
    'o+f+',
    'o+w+',
    'o+h+',
    'w+',
    'l+',
    'g{2,}',
    'e+z+',
    'p+o+g+',
    '67',
    's+m+h+',
    'w+t+f+',
    'o+m+g+',
    'h*(?:a+h+)+a*',
    'h*(?:e+h+)+e*',
    'j*(?:a+j+)+a*',
    'j*(?:e+j+)+e*',
    'k{2,}',
    // NFKC turns Hangul compatibility jamo (ㅋ, ㅎ) into conjoining ones.
    '[\u110F\u1112]+',
    '草+',
    '5{2,}',
  ].join('|')})$`,
  'u'
);

const NOT_A_LETTER_RE = /[\p{P}\p{S}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * True when `cleaned` (from `preprocess`) has nothing a language model
 * could judge: every word is a universal reaction, or there are no letters
 * or digits at all ("???", emoji). Such a message never needs translating
 * whatever the channel's language, so it skips the detector.
 */
export function isReactionOnly(cleaned: string): boolean {
  for (const token of cleaned.split(' ')) {
    const word = token
      .normalize('NFKC')
      .toLowerCase()
      .replaceAll(NOT_A_LETTER_RE, '');
    if (word.length > 0 && !REACTION_RE.test(word)) return false;
  }
  return true;
}

/**
 * Detection input from an EventSub chat message: only the `text` fragments.
 * Native emotes, cheermotes and mentions arrive as typed fragments, so they
 * are dropped exactly instead of guessed at. Third-party emotes (7TV, BTTV,
 * FFZ) still arrive as text, so `preprocess` keeps its emote-shape rule.
 */
export function textFromFragments(fragments: readonly ChatFragment[]): string {
  return fragments
    .filter((fragment) => fragment.type === 'text')
    .map((fragment) => fragment.text)
    .join(' ');
}
