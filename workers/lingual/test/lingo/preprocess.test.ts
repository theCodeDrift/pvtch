import { describe, it, expect } from 'vitest';
import {
  isReactionOnly,
  preprocess,
  textFromFragments,
} from '../../src/lingo/preprocess';

const EMOTES = new Set(['LULW', 'KEKW', 'om', 'Wokege', 'clappi']);

describe('preprocess', () => {
  it('strips http and https URLs', () => {
    expect(preprocess('check http://x.com/path?q=1 and https://y.com')).toBe(
      'check and'
    );
  });

  it('strips @mentions but keeps surrounding words', () => {
    expect(preprocess('hello @bob how are you')).toBe('hello how are you');
  });

  it('strips Twitch-style emote tokens with internal capitals', () => {
    expect(preprocess('PogChamp the win monkaW peepoSad nice')).toBe(
      'the win nice'
    );
  });

  it("strips the channel's third-party emotes by exact name", () => {
    expect(preprocess('LULW that was funny KEKW', EMOTES)).toBe(
      'that was funny'
    );
    expect(preprocess('Wokege om clappi', EMOTES)).toBe('');
    // Names are case-sensitive, as chat clients match them.
    expect(preprocess('Om nom', EMOTES)).toBe('Om nom');
  });

  it('keeps shouted words', () => {
    expect(preprocess('WHAT IS THAT')).toBe('WHAT IS THAT');
    expect(preprocess('QUE ES ESO', EMOTES)).toBe('QUE ES ESO');
  });

  it('strips invisible characters chat clients add to repeats', () => {
    expect(preprocess('om \u034F', EMOTES)).toBe('');
    expect(preprocess('hola\u{E0000} amigos')).toBe('hola amigos');
  });

  it('keeps sentence-initial capitalized words', () => {
    // "Hello" / "World" are not emote-shaped (single leading capital)
    expect(preprocess('Hello there my friend World')).toBe(
      'Hello there my friend World'
    );
  });

  it('collapses repeated whitespace from stripping', () => {
    expect(preprocess('a   b   c')).toBe('a b c');
  });

  it('returns empty string when everything strips', () => {
    expect(preprocess('@a @b PogChamp LULW https://x', EMOTES)).toBe('');
  });

  it('collapses 3+ identical char runs to 2 chars', () => {
    expect(preprocess('atissssssssssaaaaa')).toBe('atissaa');
    expect(preprocess('haiiiiiiiiiii chelle!')).toBe('haii chelle!');
    expect(preprocess('yeeessss')).toBe('yeess');
  });

  it('preserves legitimate doubled letters', () => {
    expect(preprocess('bookkeeper has Hawaii Mississippi')).toBe(
      'bookkeeper has Hawaii Mississippi'
    );
  });

  it('collapses repeats across the whole sentence', () => {
    // verify the collapse runs after rejoining tokens, not only within tokens
    expect(preprocess('hellooooooo there')).toBe('helloo there');
  });
});

describe('fragment-based detection input', () => {
  it('drops native emote and mention fragments', () => {
    expect(
      preprocess(
        textFromFragments([
          { type: 'mention', text: '@bob' },
          { type: 'text', text: ' hola amigo ' },
          { type: 'emote', text: 'Kappa' },
        ])
      )
    ).toBe('hola amigo');
  });

  it('still strips third-party emotes that arrive as text', () => {
    expect(
      preprocess(
        textFromFragments([{ type: 'text', text: 'KEKW que risa' }]),
        EMOTES
      )
    ).toBe('que risa');
  });
});

describe('isReactionOnly', () => {
  it.each([
    'lol',
    'LMAOO',
    'o7',
    'D:',
    ':O',
    'aaa',
    'hmm mhm',
    'xdd',
    'W',
    'gg ez',
    'hahaha',
    'jajaja',
    'kkkk',
    'ww',
    '草',
    'ㅋㅋ',
    '55',
    '???',
    '❤️',
    '',
  ])('skips %j', (text) => {
    expect(isReactionOnly(text)).toBe(true);
  });

  it.each(['yes', 'hola', 'ja', 'lol que risa', 'no way', 'oh no', 'merci'])(
    'keeps %j',
    (text) => {
      expect(isReactionOnly(text)).toBe(false);
    }
  );
});
