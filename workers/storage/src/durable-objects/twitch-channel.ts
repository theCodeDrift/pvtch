import { DurableObject } from 'cloudflare:workers';
import type { TwitchSyncMessage } from '@pvtch/shared/twitch-queue';
import {
  CHANNEL_EVENT_TYPES,
  HANDLER_IDS,
  TWITCH_HANDLERS,
  isHandlerDisabledReason,
  isHandlerId,
  isSenderId,
  type HandlerDisabledReason,
  type HandlerId,
  type SenderId,
} from '@pvtch/shared/twitch-registry';

import { migrate } from '../helpers/migrate';
import type { StorageEnv } from '../storage-env';
import { queryRows } from '../helpers/query-rows';
import { JobScheduler, type ScheduledJob } from '../helpers/job-scheduler';
import { twitchChannelMigrations } from './twitch-channel/migrations';
import { ChannelEmotes } from './twitch-channel/plugins/channel-emotes';
import { Flags } from './twitch-channel/plugins/flags';
import { Lingual } from './twitch-channel/plugins/lingual';
import { MessageCache } from './twitch-channel/plugins/message-cache';

/** How long a claimed key is remembered. Twitch rejects (and we drop)
 * notifications older than 10 minutes, so 15 covers it. */
export const DEDUPE_WINDOW_MS = 15 * 60 * 1000;

export type SendTier = 'standard' | 'moderator';

/** Twitch chat send limits per 30 seconds, by the sender's role in the
 * channel. */
export const SEND_TIERS: Record<
  SendTier,
  { capacity: number; windowMs: number }
> = {
  standard: { capacity: 20, windowMs: 30_000 },
  moderator: { capacity: 100, windowMs: 30_000 },
};

export interface HandlerState {
  enabled: boolean;
  enabledAt: number | null;
  updatedAt: number | null;
  /** Why pvtch turned the handler off; null when it is on or the streamer
   * turned it off. */
  disabledReason: HandlerDisabledReason | null;
}

export interface SubscriptionRecord {
  senderId: SenderId;
  type: string;
  subscriptionId: string;
  status: string;
  updatedAt: number;
}

export type SendSlot =
  | { ok: true }
  | { ok: false; retryAfterMs: number }
  | { ok: false; duplicate: true };

export interface RouteEventInput {
  /** The EventSub message id to claim. Null skips the claim (how older
   * routers marked a retry). */
  messageId: string | null;
  /** The claim's owner: the queue message id, stable across its retries.
   * Omitted by older routers, whose claims nobody else can own. */
  owner?: string;
  subscriptionType: string;
  /** The sender whose subscription delivered the event; null for
   * channel-level types */
  senderId: SenderId | null;
}

export interface RouteResult {
  /** False when `messageId` was already claimed */
  fresh: boolean;
  handlers: HandlerId[];
  flags: string[];
}

export { type LingualSettings } from './twitch-channel/plugins/lingual';

const PRUNE_DEDUPE_TASK = 'prune-dedupe';

/** While a sender has an enabled handler, re-check its subscriptions. */
export const RECONCILE_CRON = '0 */6 * * *';

const SYNC_TASK_PREFIX = 'sync-subscriptions:';

/** Twitch's status for a subscription awaiting its callback challenge. */
const VERIFICATION_PENDING = 'webhook_callback_verification_pending';
const RECONCILE_TASK_PREFIX = 'reconcile-subscriptions:';

/**
 * TwitchChannel - SQLite-backed Durable Object for per-broadcaster Twitch
 * state. Keyed by "twitch:{broadcasterId}".
 *
 * Holds what every handler shares: handler enablement, EventSub
 * subscription records and chat-send token buckets per sender, key claims
 * for dedupe, and the scheduler. Handler- and feature-specific state lives
 * in RpcTarget plugins (`lingual()`, `flags()`, `messageCache()`,
 * `emotes()`).
 *
 * Makes no Twitch API calls: subscription work is requested by sending
 * `sync` messages to the `twitch-events` queue, which pvtch-twitch consumes.
 * `emotes()` fetches the public 7TV, BetterTTV and FrankerFaceZ APIs.
 */
export class TwitchChannel extends DurableObject<StorageEnv> {
  private sql: SqlStorage;
  private scheduler!: JobScheduler;
  private _lingual!: Lingual;
  private _flags!: Flags;
  private _messageCache!: MessageCache;
  private _emotes!: ChannelEmotes;

  constructor(ctx: DurableObjectState, env: StorageEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.initStorage();
  }

  /**
   * Run every migration and construct the plugins. Called again after
   * `purge()` wipes storage, so this instance keeps working on empty
   * tables instead of missing ones.
   */
  private initStorage(): void {
    migrate(this.sql, twitchChannelMigrations, '_twitch_channel_version');
    this.scheduler = new JobScheduler(this.sql, this.ctx, (job) =>
      this.runJob(job)
    );
    this._lingual = new Lingual(this.sql);
    this._flags = new Flags(this.sql);
    this._messageCache = new MessageCache(this.env.MESSAGE_CACHE_TTL_MS);
    this._emotes = new ChannelEmotes(() => this.broadcasterId());
  }

  async alarm(): Promise<void> {
    await this.scheduler.processAlarm();
  }

  lingual(): Lingual {
    return this._lingual;
  }

  flags(): Flags {
    return this._flags;
  }

  messageCache(): MessageCache {
    return this._messageCache;
  }

  emotes(): ChannelEmotes {
    return this._emotes;
  }

  getHandler(handlerId: HandlerId): HandlerState {
    const row = queryRows<{
      enabled: number;
      enabled_at: number | null;
      updated_at: number;
      disabled_reason: string | null;
    }>(
      this.sql,
      `SELECT enabled, enabled_at, updated_at, disabled_reason FROM handlers
       WHERE handler_id = ?`,
      assertHandler(handlerId)
    )[0];
    if (!row) {
      return {
        enabled: false,
        // eslint-disable-next-line unicorn/no-null -- RPC-serializable absent value
        enabledAt: null,
        // eslint-disable-next-line unicorn/no-null -- RPC-serializable absent value
        updatedAt: null,
        // eslint-disable-next-line unicorn/no-null -- RPC-serializable absent value
        disabledReason: null,
      };
    }
    const reason = row.disabled_reason;
    return {
      enabled: row.enabled === 1,
      enabledAt: row.enabled_at,
      updatedAt: row.updated_at,
      disabledReason:
        // eslint-disable-next-line unicorn/no-null -- RPC-serializable absent value
        reason !== null && isHandlerDisabledReason(reason) ? reason : null,
    };
  }

  /** Enabled handlers, in registry order. */
  listHandlers(): HandlerId[] {
    const enabled = new Set(
      queryRows<{ handler_id: string }>(
        this.sql,
        `SELECT handler_id FROM handlers WHERE enabled = 1`
      ).map((row) => row.handler_id)
    );
    return HANDLER_IDS.filter((id) => enabled.has(id));
  }

  /** Enable a handler, clearing any disabled reason. On a
   * disabled-to-enabled transition, requests a subscription sync for its
   * sender and starts the sender's reconcile. */
  enableHandler(handlerId: HandlerId): HandlerState {
    if (this.isPurging()) {
      throw new Error('channel is being deleted');
    }
    const wasEnabled = this.getHandler(handlerId).enabled;
    const now = Date.now();
    // Keep the original enabled_at when already enabled.
    this.sql.exec(
      `INSERT INTO handlers (handler_id, enabled, enabled_at, updated_at)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(handler_id) DO UPDATE SET
         enabled_at = CASE WHEN handlers.enabled = 1 THEN handlers.enabled_at ELSE excluded.enabled_at END,
         enabled = 1,
         disabled_reason = NULL,
         updated_at = excluded.updated_at`,
      handlerId,
      now,
      now
    );
    if (!wasEnabled) this.senderChanged(TWITCH_HANDLERS[handlerId].sender);
    return this.getHandler(handlerId);
  }

  /** Disable a handler. `reason` is set when pvtch turns it off (see
   * HandlerDisabledReason) and omitted when the streamer does, which clears
   * any earlier reason. On an enabled-to-disabled transition, requests a
   * subscription sync for its sender. */
  disableHandler(
    handlerId: HandlerId,
    reason?: HandlerDisabledReason
  ): HandlerState {
    if (reason !== undefined && !isHandlerDisabledReason(reason)) {
      throw new Error(`Unknown disabled reason: ${String(reason)}`);
    }
    const current = this.getHandler(handlerId);
    const wasEnabled = current.enabled;
    // pvtch turning off a handler that is already off (a late 403 or
    // revocation) must not relabel the streamer's own choice.
    if (reason !== undefined && !wasEnabled) return current;
    this.sql.exec(
      `INSERT INTO handlers (handler_id, enabled, enabled_at, updated_at, disabled_reason)
       VALUES (?, 0, NULL, ?, ?)
       ON CONFLICT(handler_id) DO UPDATE SET
         enabled = 0,
         updated_at = excluded.updated_at,
         disabled_reason = excluded.disabled_reason`,
      handlerId,
      Date.now(),
      // eslint-disable-next-line unicorn/no-null -- SQL NULL
      reason ?? null
    );
    if (wasEnabled) this.senderChanged(TWITCH_HANDLERS[handlerId].sender);
    return this.getHandler(handlerId);
  }

  /**
   * Delete everything stored for this broadcaster, for pvtch account
   * deletion. Each call disables every handler (which schedules the
   * EventSub cleanup sync as usual) and reports `done: false` while that
   * cleanup is still running or any subscription record remains. Once
   * nothing is left on Twitch's side, it deletes all storage and reports
   * `done: true`. Idempotent; the caller polls until done. While a purge is
   * in progress, `enableHandler` refuses.
   */
  async purge(): Promise<{ done: boolean }> {
    if (!this.isPurging()) {
      this.sql.exec(`INSERT INTO purge (started_at) VALUES (?)`, Date.now());
    }
    for (const handlerId of this.listHandlers()) {
      this.disableHandler(handlerId);
    }

    const senders = Object.values(TWITCH_HANDLERS).map(
      (handler) => handler.sender
    );
    const pending = senders.some(
      (senderId) =>
        this.listSubscriptions(senderId).length > 0 ||
        this.scheduler.hasActive(`${SYNC_TASK_PREFIX}${senderId}`)
    );
    if (pending) return { done: false };

    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.initStorage();
    return { done: true };
  }

  private isPurging(): boolean {
    return (
      queryRows(this.sql, `SELECT started_at FROM purge LIMIT 1`).length > 0
    );
  }

  getSubscription(senderId: SenderId, type: string): SubscriptionRecord | null {
    return (
      this.listSubscriptions(senderId).find((record) => record.type === type) ??
      // eslint-disable-next-line unicorn/no-null -- RPC-serializable absent value
      null
    );
  }

  listSubscriptions(senderId: SenderId): SubscriptionRecord[] {
    return queryRows<{
      type: string;
      subscription_id: string;
      status: string;
      updated_at: number;
    }>(
      this.sql,
      `SELECT type, subscription_id, status, updated_at FROM subscriptions
       WHERE sender_id = ? ORDER BY type`,
      assertSender(senderId)
    ).map((row) => ({
      senderId,
      type: row.type,
      subscriptionId: row.subscription_id,
      status: row.status,
      updatedAt: row.updated_at,
    }));
  }

  /** Unconditional write. Superseded by the compare-and-set methods below;
   * kept until no deployed pvtch-twitch calls it. */
  setSubscription(
    senderId: SenderId,
    type: string,
    subscriptionId: string,
    status: string
  ): void {
    this.sql.exec(
      `INSERT INTO subscriptions (sender_id, type, subscription_id, status, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(sender_id, type) DO UPDATE SET
         subscription_id = excluded.subscription_id,
         status = excluded.status,
         updated_at = excluded.updated_at`,
      assertSender(senderId),
      type,
      subscriptionId,
      status,
      Date.now()
    );
  }

  /** Unconditional clear. Superseded by `clearSubscriptionIfMatches`;
   * kept until no deployed pvtch-twitch calls it. */
  clearSubscription(senderId: SenderId, type: string): void {
    this.sql.exec(
      `DELETE FROM subscriptions WHERE sender_id = ? AND type = ?`,
      assertSender(senderId),
      type
    );
  }

  /**
   * Record a subscription the sync just created (or found on a 409). The
   * verification challenge can land before the create response does, so
   * an `enabled` record for the same id is not downgraded to pending. One
   * statement, so a challenge can't slip in between a read and the write.
   */
  recordSubscription(
    senderId: SenderId,
    type: string,
    subscriptionId: string,
    status: string
  ): void {
    this.sql.exec(
      `INSERT INTO subscriptions (sender_id, type, subscription_id, status, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(sender_id, type) DO UPDATE SET
         status = CASE
           WHEN subscriptions.subscription_id = excluded.subscription_id
             AND subscriptions.status = 'enabled'
             AND excluded.status = ?
           THEN subscriptions.status
           ELSE excluded.status
         END,
         subscription_id = excluded.subscription_id,
         updated_at = excluded.updated_at`,
      assertSender(senderId),
      type,
      subscriptionId,
      status,
      Date.now(),
      VERIFICATION_PENDING
    );
  }

  /**
   * Update the status of the recorded subscription, only while the record
   * still holds `subscriptionId`. Returns whether it did.
   */
  updateSubscriptionStatus(
    senderId: SenderId,
    type: string,
    subscriptionId: string,
    status: string
  ): boolean {
    return (
      queryRows(
        this.sql,
        `UPDATE subscriptions SET status = ?, updated_at = ?
         WHERE sender_id = ? AND type = ? AND subscription_id = ?
         RETURNING type`,
        status,
        Date.now(),
        assertSender(senderId),
        type,
        subscriptionId
      ).length > 0
    );
  }

  /**
   * Twitch verified the callback for `subscriptionId`: mark it enabled.
   * Records it when nothing is recorded yet (the challenge beat the create
   * response); a record holding a different id is newer and left alone.
   * Returns whether the record now holds this subscription.
   */
  confirmSubscription(
    senderId: SenderId,
    type: string,
    subscriptionId: string
  ): boolean {
    return (
      queryRows(
        this.sql,
        `INSERT INTO subscriptions (sender_id, type, subscription_id, status, updated_at)
         VALUES (?, ?, ?, 'enabled', ?)
         ON CONFLICT(sender_id, type) DO UPDATE SET
           status = 'enabled',
           updated_at = excluded.updated_at
           WHERE subscriptions.subscription_id = excluded.subscription_id
         RETURNING type`,
        assertSender(senderId),
        type,
        subscriptionId,
        Date.now()
      ).length > 0
    );
  }

  /**
   * Clear the record only while it still holds `subscriptionId`, so a late
   * delete or revocation for an old subscription can't wipe its
   * replacement. Returns whether it did.
   */
  clearSubscriptionIfMatches(
    senderId: SenderId,
    type: string,
    subscriptionId: string
  ): boolean {
    return (
      queryRows(
        this.sql,
        `DELETE FROM subscriptions
         WHERE sender_id = ? AND type = ? AND subscription_id = ?
         RETURNING type`,
        assertSender(senderId),
        type,
        subscriptionId
      ).length > 0
    );
  }

  /**
   * Twitch revoked `subscriptionId`, for any reason. Clears its record if
   * it is still the current one, and requests a sync while some handler
   * still uses the sender, so a wanted subscription is recreated now
   * rather than at the next reconcile. Returns whether the record was
   * cleared.
   */
  subscriptionRevoked(
    senderId: SenderId,
    type: string,
    subscriptionId: string
  ): boolean {
    const cleared = this.clearSubscriptionIfMatches(
      senderId,
      type,
      subscriptionId
    );
    if (this.senderNeeded(senderId)) this.requestSync(senderId);
    return cleared;
  }

  /**
   * Claim a key for an owner. Returns true when the key is unclaimed (or
   * its claim expired), or is already held by the same owner and not yet
   * marked done; false otherwise. Callers pass the queue message id as the
   * owner, so a retry of one queue message keeps its claim while a
   * redelivered copy (a new queue message) is a duplicate.
   *
   * Without an owner (older workers), only the first claim wins.
   *
   * A single statement, so concurrent callers can't both win: an expired
   * claim is overwritten, a live one is left alone unless the owner
   * matches, and otherwise RETURNING yields no row.
   *
   * Keys: raw EventSub message ids (router), `<handlerId>:<messageId>`
   * (handlers), `send:<sendId>` (sends).
   */
  claim(key: string, owner?: string): boolean {
    const now = Date.now();
    const expired = now - DEDUPE_WINDOW_MS;
    // `owner = excluded.owner` is never true for a NULL owner.
    const claimed = queryRows<{ done_at: number | null }>(
      this.sql,
      `INSERT INTO message_claims (message_id, claimed_at, owner)
       VALUES (?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET
         claimed_at = CASE WHEN message_claims.claimed_at <= ?
           THEN excluded.claimed_at ELSE message_claims.claimed_at END,
         done_at = CASE WHEN message_claims.claimed_at <= ?
           THEN NULL ELSE message_claims.done_at END,
         owner = excluded.owner
         WHERE message_claims.claimed_at <= ?
           OR message_claims.owner = excluded.owner
       RETURNING done_at`,
      key,
      now,
      // eslint-disable-next-line unicorn/no-null -- SQL NULL: no owner
      owner ?? null,
      expired,
      expired,
      expired
    );

    // At most one prune is ever queued (pending-only idempotency key).
    this.scheduler.schedule(
      DEDUPE_WINDOW_MS / 1000,
      PRUNE_DEDUPE_TASK,
      {},
      { key: PRUNE_DEDUPE_TASK }
    );

    return claimed.length > 0 && claimed[0]?.done_at === null;
  }

  /**
   * Mark an owner's claim done, so its own retries stop claiming it too.
   * Sends call this once Twitch accepts the message.
   */
  completeClaim(key: string, owner: string): void {
    this.sql.exec(
      `UPDATE message_claims SET done_at = ?
       WHERE message_id = ? AND owner = ?`,
      Date.now(),
      key,
      owner
    );
  }

  /**
   * The router's one call per event: claim the message, then say which
   * enabled handlers want it and with which flags.
   */
  routeEvent(input: RouteEventInput): RouteResult {
    const fresh =
      input.messageId === null || this.claim(input.messageId, input.owner);
    if (!fresh) return { fresh, handlers: [], flags: [] };

    const enabled = this.listHandlers();
    const handlers = CHANNEL_EVENT_TYPES.includes(input.subscriptionType)
      ? enabled
      : enabled.filter((id) => {
          const handler = TWITCH_HANDLERS[id];
          return (
            handler.sender === input.senderId &&
            (handler.eventTypes as readonly string[]).includes(
              input.subscriptionType
            )
          );
        });
    return { fresh, handlers, flags: this._flags.list() };
  }

  /**
   * Take one chat-send token for a sender. With a `claimKey`, the send is
   * claimed for `owner` first: a duplicate, or a send `completeClaim` marked
   * done, returns `{ ok: false, duplicate: true }` without spending a token.
   * The claim is kept when no token is available, so the owner's retry
   * claims again. (Older workers pass `null` on a retry instead.) The bucket
   * refills lazily from elapsed time, so no alarm is needed.
   */
  acquireSendSlot(
    senderId: SenderId,
    claimKey: string | null,
    owner?: string
  ): SendSlot {
    assertSender(senderId);
    if (claimKey !== null && !this.claim(claimKey, owner)) {
      return { ok: false, duplicate: true };
    }

    const now = Date.now();
    const bucket = this.refillBucket(senderId, now);
    const { capacity, windowMs } = SEND_TIERS[bucket.tier];

    if (bucket.tokens >= 1) {
      this.writeBucket(senderId, bucket.tier, bucket.tokens - 1, now);
      return { ok: true };
    }

    this.writeBucket(senderId, bucket.tier, bucket.tokens, now);
    const msPerToken = windowMs / capacity;
    return {
      ok: false,
      retryAfterMs: Math.ceil((1 - bucket.tokens) * msPerToken),
    };
  }

  getSendTier(senderId: SenderId): SendTier {
    return this.refillBucket(assertSender(senderId), Date.now()).tier;
  }

  setSendTier(senderId: SenderId, tier: SendTier): void {
    const now = Date.now();
    const bucket = this.refillBucket(assertSender(senderId), now);
    this.writeBucket(
      senderId,
      tier,
      Math.min(bucket.tokens, SEND_TIERS[tier].capacity),
      now
    );
  }

  private refillBucket(
    senderId: SenderId,
    now: number
  ): { tier: SendTier; tokens: number } {
    const row = queryRows<{
      tier: SendTier;
      tokens: number;
      updated_at: number;
    }>(
      this.sql,
      `SELECT tier, tokens, updated_at FROM send_buckets WHERE sender_id = ?`,
      senderId
    )[0];
    if (!row) {
      return { tier: 'standard', tokens: SEND_TIERS.standard.capacity };
    }
    const { capacity, windowMs } = SEND_TIERS[row.tier];
    const elapsed = Math.max(0, now - row.updated_at);
    return {
      tier: row.tier,
      tokens: Math.min(capacity, row.tokens + (elapsed * capacity) / windowMs),
    };
  }

  private writeBucket(
    senderId: SenderId,
    tier: SendTier,
    tokens: number,
    now: number
  ): void {
    this.sql.exec(
      `INSERT INTO send_buckets (sender_id, tier, tokens, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(sender_id) DO UPDATE SET
         tier = excluded.tier,
         tokens = excluded.tokens,
         updated_at = excluded.updated_at`,
      senderId,
      tier,
      tokens,
      now
    );
  }

  /** A handler using `senderId` changed state: sync its subscriptions now,
   * and keep the reconcile cron while some handler still needs it or
   * subscription records remain to clean up. */
  private senderChanged(senderId: SenderId): void {
    this.requestSync(senderId);

    const reconcileTask = `${RECONCILE_TASK_PREFIX}${senderId}`;
    if (this.reconcileNeeded(senderId)) {
      // The scheduler skips a task+cron pair that already exists.
      this.scheduler.schedule(RECONCILE_CRON, reconcileTask, {});
    } else {
      this.scheduler.cancel(reconcileTask, RECONCILE_CRON);
    }
  }

  private requestSync(senderId: SenderId): void {
    const syncTask = `${SYNC_TASK_PREFIX}${senderId}`;
    this.scheduler.schedule(0, syncTask, {}, { key: syncTask });
  }

  private senderNeeded(senderId: SenderId): boolean {
    return this.listHandlers().some(
      (id) => TWITCH_HANDLERS[id].sender === senderId
    );
  }

  /** Reconcile while a handler uses the sender, and after the last one is
   * disabled until a sync has removed every subscription it recorded: if
   * the cleanup sync fails, the cron retries it instead of leaving the
   * subscriptions orphaned on Twitch. */
  private reconcileNeeded(senderId: SenderId): boolean {
    return (
      this.senderNeeded(senderId) || this.listSubscriptions(senderId).length > 0
    );
  }

  private async sendSync(senderId: SenderId): Promise<void> {
    const message: TwitchSyncMessage = {
      kind: 'sync',
      broadcasterId: this.broadcasterId(),
      senderId,
    };
    await this.env.TWITCH_EVENTS.send(message);
  }

  private broadcasterId(): string {
    const name = this.ctx.id.name;
    if (!name?.startsWith('twitch:')) {
      throw new Error(`TwitchChannel has unexpected name: ${String(name)}`);
    }
    return name.slice('twitch:'.length);
  }

  private async runJob(job: ScheduledJob): Promise<void> {
    if (job.task === PRUNE_DEDUPE_TASK) {
      this.pruneClaims();
      return;
    }
    for (const prefix of [SYNC_TASK_PREFIX, RECONCILE_TASK_PREFIX]) {
      if (!job.task.startsWith(prefix)) continue;
      const senderId = job.task.slice(prefix.length);
      if (isSenderId(senderId)) {
        if (
          prefix === RECONCILE_TASK_PREFIX &&
          !this.reconcileNeeded(senderId)
        ) {
          // Cleanup is confirmed: nothing wants or holds a subscription.
          this.scheduler.cancel(job.task, RECONCILE_CRON);
          return;
        }
        await this.sendSync(senderId);
        return;
      }
    }
    console.warn(`Unknown scheduled task: ${job.task}`);
  }

  private pruneClaims(): void {
    const now = Date.now();
    this.sql.exec(
      `DELETE FROM message_claims WHERE claimed_at <= ?`,
      now - DEDUPE_WINDOW_MS
    );
    const oldest = queryRows<{ claimed_at: number }>(
      this.sql,
      `SELECT MIN(claimed_at) AS claimed_at FROM message_claims`
    )[0]?.claimed_at;
    if (oldest) {
      // Come back when the oldest remaining claim expires.
      this.scheduler.schedule(
        new Date(oldest + DEDUPE_WINDOW_MS),
        PRUNE_DEDUPE_TASK,
        {},
        { key: PRUNE_DEDUPE_TASK }
      );
    }
  }
}

/** RPC arguments are untyped at runtime; reject ids not in the registry. */
function assertHandler(handlerId: string): HandlerId {
  if (!isHandlerId(handlerId)) {
    throw new Error(`Unknown handler: ${handlerId}`);
  }
  return handlerId;
}

function assertSender(senderId: string): SenderId {
  if (!isSenderId(senderId)) {
    throw new Error(`Unknown sender: ${senderId}`);
  }
  return senderId;
}
