# @pvtch/lingual

The `pvtch-lingual` worker: **Lingual**, the handler that translates Twitch chat for channels that turned it on (Bots → Lingual on www). It has no routes and no Twitch credentials.

## How it works

```
lingual-events (from pvtch-twitch's router)
  ─▶ claim lingual:<messageId> on TwitchChannel (first attempt only)
  ─▶ skip Shared Chat from other channels, commands, known bots, stale messages
  ─▶ channel.lingual().getSettings(), channel.emotes() (cached in the isolate)
  ─▶ skip repeats of a normalized message (channel.messageCache(), first attempt only)
  ─▶ skip messages left with only universal reactions ─▶ translate (OpenRouter)
  ─▶ { kind: 'send', sendId: 'lingual:<messageId>', ... } on twitch-events
```

- **Routing happens upstream.** `pvtch-twitch` only fans events out to `lingual-events` for channels with `lingual` enabled, and never forwards a pvtch bot's own messages.
- **Sending happens upstream too.** Replies go back to `pvtch-twitch` as `send` requests; it applies the channel's rate limit for the sender (`pvtchbot`) and calls Helix.
- **Translation** (`pipeline-v2.ts`) asks a decision model whether all of the message is in the target language, and only translates when that probability is at or below a threshold. Past that point a translation is required, so a chat model translates without judging the language again. It doesn't receive Twitch emotes, cheermotes, the channel's third-party emotes or URLs, so they don't appear in the reply. Other emote-like words (an internal capital, such as a new `peepoSad` not yet in the channel's lists) are left out of detection but kept for the translator, which is told to keep them as written, so a word like `iPhone` is never lost from a reply. Both go through OpenRouter, routed only to zero data retention endpoints that don't train on prompts (`PRIVATE_ROUTING` in `openrouter.ts`; the public `/llm` page on www says so). An uncertain answer stays quiet; a failed model call retries while the message is fresh. Detection reads EventSub message fragments, so native emotes and mentions are dropped exactly rather than guessed at. The language is Lingual's own setting in the `TwitchChannel` `Lingual` plugin, separate from the Lingo helper's. (The Workers AI flow, v1, was removed when its model was.)
- **Emotes:** Twitch tags its own emotes in message fragments. 7TV, BetterTTV and FrankerFaceZ emotes arrive as plain words, so `channel.emotes()` on `TwitchChannel` fetches the channel's and the global sets from those public APIs (hourly, in memory), and Lingual drops those words, case-sensitively, before detecting and translating. Each isolate reuses a channel's names for 5 minutes (`EMOTE_NAMES_TTL_MS`). A token with an internal capital (`peepoSad`) also counts as an emote; capitals alone don't, so shouted text is still detected. Invisible characters that chat clients append to repeats (U+034F, U+E0000) are removed too.
- **Reactions:** a message left with only universal reactions (lol, lmao, xd, o7, D:, haha, jaja, kkk, 草, ㅋㅋ, gg, w, …; `REACTION_RE` in `preprocess.ts`) or with no letters at all never reaches the detector. The list holds only what reads the same in every language, so it applies whatever the channel's language.
- **Repeats:** a normalized message (no emotes, mentions, URLs or invisible characters, ignoring case and punctuation) is translated once per window, so raids and copypasta get one reply. `channel.messageCache()` holds only hashes, in memory; the lifetime is `MESSAGE_CACHE_TTL_MS` in `workers/storage/wrangler.jsonc`.
- **Feature flags** arrive on each event as `flags` (`lingual.<feature>`); set them at `https://twitch.pvtch.com/admin/flags`. `lingual.no-thread` posts replies as plain messages.

## Configuration

The translation flow reads these vars, set in `wrangler.jsonc`. `wrangler.harness.jsonc` carries a copy for `/evals`, and a test keeps the two in step. For a local override, set them in `workers/lingual/.dev.vars`.

| Var                                 | Default                        | Meaning                                                                                     |
| ----------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------- |
| `LINGUAL_V2_DETECTOR_API`           | `decisions`                    | `decisions` for decisions models, `chat` for any other model                                |
| `LINGUAL_V2_DETECTOR_MODEL`         | `perplexity/pplx-decider-v1.2` | `provider/model`                                                                            |
| `LINGUAL_V2_MAX_TARGET_PROBABILITY` | `0.1`                          | Translate at or below this score. Scores are model-specific, so change it with the detector |
| `LINGUAL_V2_TRANSLATOR_MODEL`       | `google/gemma-3-12b-it`        | `provider/model`                                                                            |
| `LINGUAL_V2_DISABLE_THINKING`       | `false`                        | `true` sends `reasoning` off, which the models must support                                 |

An invalid value logs an error and keeps v2 quiet.

## Setup

Create `lingual-events` and `lingual-events-dlq` before the first deploy, and put `PVTCH_OPENROUTER_API_KEY` in the account's Secrets Store (the `store_id` in `wrangler.jsonc`). CI deploys this worker after `pvtch-storage`.

## Dev harness

A local form that sends a fake chat message through the real Lingual path. Enter a broadcaster's numeric Twitch ID and a message, and `pvtchbot` posts the English translation to that channel.

```bash
pnpm --filter @pvtch/lingual harness   # http://localhost:8790, or the machine's LAN IP or .local name
```

The script runs a newer pinned wrangler through `pnpm dlx`, because Workers AI's remote session fails on the repo's 4.59.2.

`src/dev/harness.ts` runs from `wrangler.harness.jsonc` alongside `pvtch-lingual`, `pvtch-twitch` and `pvtch-storage`. It puts a `handler-event` on `lingual-events`, so only the router is skipped. Nothing deploys that config. The harness listens on the LAN so other devices can reach it by mDNS name, and it only answers on localhost, private LAN addresses and `.local` hostnames. If a `.local` name fails from another machine, use the LAN IP: the name can resolve to addresses that machine can't reach. Anyone on that network can post as the bot while it runs.

- **OpenRouter:** translating needs `PVTCH_OPENROUTER_API_KEY` in this checkout's local secrets store.
- **Evals:** `/evals` runs the fixtures in `src/dev/eval-fixtures.ts`, plus any messages you add, through the real v2 path and shows a table to review by hand. It calls OpenRouter but never posts to Twitch. Set a detector, translator and threshold there to try another pair, or a second pair to compare per message. These apply to that run only; production uses the `LINGUAL_V2_*` vars. Chat models must support structured outputs, and thinking is turned off where a model allows it. Models also need a zero data retention endpoint on OpenRouter, or the call finds no endpoint.
- **Language:** hardcoded to English. The harness writes it to the channel's local Lingual settings on each send.
- **Threading:** the fake message has no real Twitch id to reply to, so it carries the `lingual.no-thread` flag.
- **Repeats:** sending the same text twice within `MESSAGE_CACHE_TTL_MS` produces one post, so vary your test messages. `/evals` isn't affected.
- **Results:** a post shows up in Twitch chat and failures in the terminal. A message the handler skips, such as a command or "lol", produces nothing.
- **Needs:** the real `TWITCH_SECRET` in this checkout's local secrets store, and a broadcaster who has granted `channel:bot`.
- **Don't enable Lingual locally:** with the real secret, pvtch-twitch's local subscription sync would change real EventSub subscriptions. The harness doesn't need it.

`pnpm --filter @pvtch/lingual test` covers the handler and the lingo pipeline with in-memory fakes.
