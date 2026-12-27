import { randomUUID } from "node:crypto";
import { runAgent, type AgentDeps } from "../agent/agent.js";
import { isExplicitHumanRequest } from "../agent/guardrails.js";
import { classifyContact } from "../agent/contact-gate.js";
import { maybeSummarize } from "../agent/memory.js";
import type { Db } from "../db/client.js";
import { repo, type ContactVerdict, type Conversation, type Customer, type MessageRow } from "../db/repo.js";
import { maskPhone, type Logger } from "../logger.js";
import { detectLanguage, toWhatsAppText, truncate } from "../util/text.js";
import { isPermanentSendError, type WhatsAppSender } from "../whatsapp/client.js";
import type { EchoMessage, InboundMessage, StatusUpdate } from "../whatsapp/webhook.js";
import { socialPlatformOf } from "../social/webhook.js";
import { businessClock, nextOpening } from "../agent/knowledge.js";
import { isEmailHandle } from "../email/channel.js";
import { performHandoff } from "./handoff.js";

export interface ProcessorConfig {
  debounceMs: number;
  maxInboundChars: number;
  rateLimitPer10Min: number;
  humanModeTimeoutHours: number;
  maxAttempts: number;
  typingIndicator: boolean;
  /** Hold customer messages that arrive outside business hours until the store opens (see config). */
  replyOnlyInHours?: boolean;
  /** Chat channels: stay quiet unless the contact clearly writes as a shopper (see agent/contact-gate.ts). */
  customersOnly?: boolean;
  /** Email: after an AI answer, a new email inside this window goes to staff, never a second AI answer (0/undefined = off). */
  emailReplyCooldownMinutes?: number;
  logBodies: boolean;
  fastModel: string;
}

// The holder renews its lease every LEASE_RENEW_MS, so a long run never loses it; it only
// expires when the worker died (the sweeper then re-queues the messages).
const LEASE_SECONDS = 300;
const LEASE_RENEW_MS = 60_000;
const MAX_DEBOUNCE_MS = 8000;

/**
 * Message pipeline:
 *   webhook -> ingest() stores messages idempotently (unique wa_message_id) and
 *   returns 200 fast -> schedule() debounces per conversation (customers send
 *   bursts of short messages) -> processConversation() takes a DB lease so only
 *   one worker handles a conversation, batches all pending messages into one
 *   agent run, sends the reply, and loops while new messages keep arriving.
 * The sweeper re-schedules anything left behind (crash, restart, send failure).
 */
export class MessageProcessor {
  private timers = new Map<string, { timer: NodeJS.Timeout; firstAt: number }>();
  private inflight = new Set<Promise<void>>();
  /** Leases this process holds right now: conversation id -> lease owner. */
  private leases = new Map<string, string>();

  constructor(
    private readonly deps: AgentDeps & { whatsapp: WhatsAppSender },
    private readonly cfg: ProcessorConfig,
  ) {}

  private get db(): Db {
    return this.deps.db;
  }
  private get log(): Logger {
    return this.deps.log;
  }

  // --------------------------------------------------------------------- ingest

  /** Store inbound messages. Returns ids of conversations with new messages. Safe to call twice with the same payload. */
  async ingest(messages: InboundMessage[]): Promise<{ conversationIds: string[]; duplicates: number }> {
    const convIds = new Set<string>();
    let duplicates = 0;
    for (const m of messages) {
      const stored = await this.db.tx(async (tx) => {
        const customer = await repo.upsertCustomer(tx, m.from, m.profileName);
        const conv = await repo.getOrCreateOpenConversation(tx, customer.id);
        const platform = socialPlatformOf(m.from);
        if (platform && (conv as { channel?: string }).channel !== platform) {
          await tx.query(`update conversations set channel = $2 where id = $1`, [conv.id, platform]);
        }
        const body = m.text ? truncate(m.text, this.cfg.maxInboundChars) : null;
        const row = await repo.insertInboundMessage(tx, {
          conversationId: conv.id,
          customerId: customer.id,
          waMessageId: m.waMessageId,
          type: m.type,
          body,
          media: m.media,
          waTimestamp: m.timestamp,
        });
        if (row) await repo.touchConversation(tx, conv.id, "inbound");
        return row ? { conv, customer, row } : null;
      });
      if (!stored) {
        duplicates++;
        this.log.info({ event: "duplicate_webhook", waMessageId: m.waMessageId }, "duplicate message ignored");
        continue;
      }
      convIds.add(stored.conv.id);
      this.log.info(
        {
          event: "message_received",
          conversationId: stored.conv.id,
          customerId: stored.customer.id,
          from: maskPhone(m.from),
          type: m.type,
          ...(this.cfg.logBodies ? { body: stored.row.body } : { chars: stored.row.body?.length ?? 0 }),
        },
        "inbound message stored",
      );
      // Read receipt only: "typing…" is shown once the AI actually starts on the batch (handleBatch).
      // With the contact gate on, only messages the bot takes on are marked read: a supplier's or friend's chat must stay unread on the phone.
      if (m.type !== "reaction" && !this.gated(m.from)) {
        this.deps.whatsapp.markRead(m.waMessageId, false).catch((err) => this.log.debug({ err: String(err) }, "markRead failed"));
      }
    }
    return { conversationIds: [...convIds], duplicates };
  }

  async applyStatuses(statuses: StatusUpdate[]) {
    for (const s of statuses) {
      await repo.applyStatusUpdate(this.db, s.waMessageId, s.status, s.error);
      if (s.status !== "failed") continue;
      this.log.warn({ event: "delivery_failed", waMessageId: s.waMessageId, error: s.error }, "WhatsApp delivery failed");
      await this.deps.notifier.deliveryFailed?.(s.waMessageId);
    }
  }

  /**
   * Messages staff typed in the WhatsApp Business app (coexistence). Staff took
   * over: store them and switch the conversation to human mode.
   */
  async applyEchoes(echoes: EchoMessage[]) {
    for (const e of echoes) {
      await this.db.tx(async (tx) => {
        const customer = await repo.upsertCustomer(tx, e.to, null);
        const conv = await repo.getOrCreateOpenConversation(tx, customer.id);
        const row = await repo.insertOutboundMessage(tx, {
          conversationId: conv.id,
          customerId: customer.id,
          author: "human_agent",
          body: e.text ?? "(non-text message)",
          waMessageId: e.waMessageId,
          status: "sent",
        });
        if (!row) return; // our own AI message echoed back, or duplicate
        if (conv.mode !== "human") await repo.setMode(tx, conv.id, "human");
        else await repo.touchHumanActivity(tx, conv.id);
        await repo.touchConversation(tx, conv.id, "outbound");
      });
    }
  }

  // --------------------------------------------------------------- contact gate

  private gated(handle: string): boolean {
    return Boolean(this.cfg.customersOnly) && !isEmailHandle(handle);
  }

  /**
   * Is this contact a shopper? Judged once per newest message (the verdict is kept on the conversation).
   * A contact already recognised as a customer stays one through an unclear message ("ok", a photo);
   * only a clear "not a customer" ends it. A failed check counts as doubt, except in an emergency.
   */
  private async contactVerdict(conv: Conversation, customer: Customer, pending: Pick<MessageRow, "id" | "type" | "body">[]): Promise<ContactVerdict> {
    if (!this.gated(customer.wa_id)) return "customer";
    const newest = pending.at(-1)!.id;
    const previous = conv.context.contact_gate;
    if (previous?.for === newest) return previous.verdict;
    const known = previous?.verdict === "customer";
    const emergency = pending.some((p) => p.body && MessageProcessor.EMERGENCY.test(p.body));
    const doubt: ContactVerdict = known || emergency ? "customer" : "unsure";
    if ((await repo.countInboundSince(this.db, customer.id, 10)) > this.cfg.rateLimitPer10Min) return doubt;

    let verdict: ContactVerdict;
    try {
      const [history, orders] = await Promise.all([
        repo.recentMessages(this.db, conv.id, this.deps.config.historyMessages),
        /^\d+$/.test(customer.wa_id)
          ? this.deps.shopify.findOrdersByPhone(customer.wa_id).then((r) => Boolean(r?.orders.length)).catch(() => null)
          : null,
      ]);
      verdict = await classifyContact(this.deps.llm, this.deps.config.model, {
        handle: customer.wa_id,
        profileName: customer.display_name,
        hasOrders: orders,
        history,
        pending,
      });
    } catch (err) {
      this.log.error({ event: "contact_gate_failed", conversationId: conv.id, err: String(err) }, "could not check who is writing");
      return doubt; // not stored: the next look checks again
    }
    if (verdict === "unsure") verdict = doubt;
    const gate = { verdict, for: newest, at: new Date().toISOString() };
    await repo.setContactGate(this.db, conv.id, gate);
    conv.context = { ...conv.context, contact_gate: gate }; // the agent run writes the whole context back
    this.log.info({ event: "contact_gate", conversationId: conv.id, verdict }, "contact checked");
    return verdict;
  }

  // ------------------------------------------------------------------- schedule

  schedule(conversationId: string, delayMs = this.cfg.debounceMs, maxHoldMs = MAX_DEBOUNCE_MS) {
    const existing = this.timers.get(conversationId);
    const firstAt = existing?.firstAt ?? Date.now();
    if (existing) clearTimeout(existing.timer);
    // Debounce, but never hold a conversation longer than MAX_DEBOUNCE_MS.
    const wait = Math.max(0, Math.min(delayMs, firstAt + maxHoldMs - Date.now()));
    const timer = setTimeout(() => {
      this.timers.delete(conversationId);
      this.track(this.processConversation(conversationId));
    }, wait);
    this.timers.set(conversationId, { timer, firstAt });
  }

  private track(p: Promise<void>) {
    const wrapped = p.catch((err) => this.log.error({ err: String(err) }, "processConversation crashed")).finally(() => this.inflight.delete(wrapped));
    this.inflight.add(wrapped);
  }

  /** Wait for scheduled and running work (tests, graceful shutdown). */
  async drain(timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while ((this.timers.size > 0 || this.inflight.size > 0) && Date.now() < deadline) {
      if (this.inflight.size) await Promise.race([...this.inflight, new Promise((r) => setTimeout(r, 50))]);
      else await new Promise((r) => setTimeout(r, 20));
    }
  }

  stopTimers() {
    for (const t of this.timers.values()) clearTimeout(t.timer);
    this.timers.clear();
  }

  /**
   * Shutdown, after drain(): runs still in flight will not finish in this process. Re-queue their
   * messages and free their leases so the next instance answers them without waiting for expiry.
   */
  async releaseLeases() {
    for (const [conversationId, owner] of this.leases) {
      try {
        await repo.requeueProcessingInbound(this.db, conversationId);
        await repo.releaseConversation(this.db, conversationId, owner);
      } catch (err) {
        this.log.warn({ err: String(err), conversationId }, "could not release lease on shutdown");
      }
    }
    this.leases.clear();
  }

  // -------------------------------------------------------------------- process

  /** A customer message that is about a life-threatening emergency is never held for business hours. */
  private static readonly EMERGENCY = /חנק|נחנק|נחנקת|מד["״]?א|לא נושם|101|اختناق|يختنق|بيختنق|مختنق|choking|choked|not breathing|ambulance/i;

  private static readonly AFTER_HOURS_ACK: Record<string, string> = {
    he: "קיבלנו את פנייתך ונחזור אלייך בשעות הפעילות שלנו.\nצוות BABITO",
    ar: "وصلتنا رسالتك وبنرد عليك بساعات الدوام تبعنا.\nفريق BABITO",
    en: "We received your message and will reply during our working hours.\nBABITO team",
  };

  /**
   * Outside business hours the AI stays quiet and the message waits for the next opening. The customer gets ONE
   * short acknowledgment per waiting period (it lasts until the oldest waiting message is answered), however long
   * the wait is and however often the sweeper looks at the message again. Not for staff-owned chats, blocked
   * contacts, emergencies, or chat apps whose 24h reply window would close before the store opens.
   */
  private async holdForBusinessHours(conversationId: string): Promise<boolean> {
    const conv = await repo.getConversation(this.db, conversationId);
    if (!conv || conv.mode !== "ai") return false;
    const customer = await repo.getCustomer(this.db, conv.customer_id);
    if (!customer || customer.is_blocked) return false;
    const settings = await this.deps.knowledge.settings();
    if (!settings.botEnabled || !settings.businessHours) return false;
    if (businessClock(settings.businessHours).staffAvailableNow) return false;
    const { rows } = await this.db.query<{ id: string; type: string; body: string | null; created_at: string }>(
      `select id, type, body, created_at from messages where conversation_id = $1 and direction = 'inbound' and status = 'received' order by created_at asc`,
      [conversationId],
    );
    if (rows.length === 0) return false;
    if (rows.some((r) => r.body && MessageProcessor.EMERGENCY.test(r.body))) return false;
    if (!isEmailHandle(customer.wa_id)) {
      const opens = nextOpening(settings.businessHours);
      const oldest = new Date(rows[0]!.created_at).getTime();
      if (!opens || opens.getTime() - oldest > 20 * 3600_000) return false; // would outlast the 24h reply window
    }
    // Not a customer: no acknowledgment. The batch goes on and is put aside quietly (same stored verdict).
    if ((await this.contactVerdict(conv, customer, rows)) !== "customer") return false;
    if (await repo.claimAfterHoursAck(this.db, conversationId, rows[0]!.id)) {
      const lang = detectLanguage(rows.map((r) => r.body ?? "").join("\n")) ?? conv.language ?? customer.preferred_language ?? "he";
      await this.sendReply(conv, customer, MessageProcessor.AFTER_HOURS_ACK[lang] ?? MessageProcessor.AFTER_HOURS_ACK.he!, null, "system");
      this.log.info({ event: "after_hours_ack", conversationId }, "message held until business hours");
    }
    return true;
  }

  async processConversation(conversationId: string): Promise<void> {
    if (this.cfg.replyOnlyInHours && (await this.holdForBusinessHours(conversationId))) return;
    const owner = randomUUID();
    if (!(await repo.claimConversation(this.db, conversationId, owner, LEASE_SECONDS))) {
      this.log.debug({ conversationId }, "conversation busy; the lease holder will pick up new messages");
      return;
    }
    this.leases.set(conversationId, owner);
    const renew = setInterval(() => {
      repo
        .extendLease(this.db, conversationId, owner, LEASE_SECONDS)
        .then((held) => {
          if (!held) this.log.warn({ event: "lease_lost", conversationId }, "processing lease taken over by another worker");
        })
        .catch((err) => this.log.warn({ err: String(err), conversationId }, "lease renewal failed"));
    }, LEASE_RENEW_MS);
    let failed = false;
    try {
      for (let round = 0; round < 5; round++) {
        if (!(await repo.extendLease(this.db, conversationId, owner, LEASE_SECONDS))) break; // lost it: the new holder takes over
        const pending = await repo.claimPendingInbound(this.db, conversationId);
        if (pending.length === 0) break;
        try {
          await this.handleBatch(conversationId, pending);
        } catch (err) {
          failed = true;
          await this.batchFailed(conversationId, pending, err);
          break;
        }
      }
    } finally {
      clearInterval(renew);
      this.leases.delete(conversationId);
      await repo.releaseConversation(this.db, conversationId, owner);
    }
    // The sweeper retries a failed batch shortly; rescheduling now would spin on a persistent error.
    if (failed) return;
    // A message may have landed between our last check and releasing the lease.
    const { rows } = await this.db.query(
      `select 1 from messages where conversation_id = $1 and direction = 'inbound' and status = 'received' limit 1`,
      [conversationId],
    );
    if (rows.length) this.schedule(conversationId, 0);
  }

  private async handleBatch(conversationId: string, pending: MessageRow[]) {
    const ids = pending.map((p) => p.id);
    let conv = (await repo.getConversation(this.db, conversationId))!;
    const customer = (await repo.getCustomer(this.db, conv.customer_id))!;
    const settings = await this.deps.knowledge.settings();

    // Contacts on the ignore list: no answer and no alert, whoever owns the chat.
    if (customer.is_blocked) {
      await repo.setInboundStatus(this.db, ids, "skipped");
      return;
    }
    const onlyReactions = pending.every((p) => p.type === "reaction");
    const quiet = conv.mode === "paused" || !settings.botEnabled;
    const verdict = onlyReactions || quiet ? "customer" : await this.contactVerdict(conv, customer, pending);
    if (verdict === "not_customer") {
      await repo.setInboundStatus(this.db, ids, "skipped", "not_a_customer");
      this.log.info({ event: "skipped_not_customer", conversationId }, "not a customer; AI not replying");
      return;
    }

    // Human mode: AI stays silent unless staff have been inactive long enough.
    if (conv.mode === "human") {
      const last = new Date(conv.human_last_activity_at ?? conv.human_since ?? 0).getTime();
      if (Date.now() - last < this.cfg.humanModeTimeoutHours * 3600_000) {
        await repo.setInboundStatus(this.db, ids, "skipped");
        this.log.info({ event: "skipped_human_mode", conversationId }, "conversation in human mode; AI not replying");
        void this.deps.notifier
          .customerWaiting?.({ conversationId, customerWaId: customer.wa_id, customerName: customer.display_name, text: pending.map((p) => p.body).filter(Boolean).join("\n") || null })
          .catch(() => {});
        return;
      }
      await repo.setMode(this.db, conversationId, "ai");
      await repo.resolveActiveHandoffs(this.db, conversationId, "system:timeout");
      conv = { ...conv, mode: "ai" };
      this.log.info({ event: "human_mode_expired", conversationId }, "human mode timed out; AI resumed");
    }
    if (quiet) {
      await repo.setInboundStatus(this.db, ids, "skipped");
      return;
    }
    if (verdict === "unsure") {
      await repo.setInboundStatus(this.db, ids, "skipped", "unsure_if_customer");
      this.log.info({ event: "skipped_unsure_contact", conversationId }, "not sure this is a customer; AI not replying, staff alerted");
      void this.deps.notifier
        .customerWaiting?.({ conversationId, customerWaId: customer.wa_id, customerName: customer.display_name, text: pending.map((p) => p.body).filter(Boolean).join("\n") || null, unsure: true })
        .catch(() => {});
      return;
    }
    const newestWaId = pending.filter((p) => p.wa_message_id && p.type !== "reaction").at(-1)?.wa_message_id;
    if (newestWaId && this.gated(customer.wa_id)) {
      this.deps.whatsapp.markRead(newestWaId, false).catch((err) => this.log.debug({ err: String(err) }, "markRead failed"));
    }

    // One answer per issue: the bot already replied to this email conversation a moment ago, so a new
    // email goes to staff (they see the whole thread) instead of a second, possibly different, bot answer.
    if (this.cfg.emailReplyCooldownMinutes && isEmailHandle(customer.wa_id)) {
      const lastAi = await repo.lastAiReplyAt(this.db, conversationId);
      if (lastAi && Date.now() - lastAi.getTime() < this.cfg.emailReplyCooldownMinutes * 60_000) {
        await repo.setInboundStatus(this.db, ids, "skipped", "recent_ai_reply");
        this.log.info({ event: "skipped_recent_reply", conversationId }, "email: AI already answered moments ago; staff takes the follow-up");
        void this.deps.notifier
          .customerWaiting?.({ conversationId, customerWaId: customer.wa_id, customerName: customer.display_name, text: pending.map((p) => p.body).filter(Boolean).join("\n") || null })
          .catch(() => {});
        return;
      }
    }

    const texts = pending.map((p) => p.body).filter((b): b is string => Boolean(b));
    const joined = texts.join("\n");
    const lang = detectLanguage(joined) ?? conv.language ?? customer.preferred_language ?? null;
    if (lang && lang !== conv.language) {
      await repo.setConversationLanguage(this.db, conversationId, lang);
      await repo.setCustomerLanguage(this.db, customer.id, lang);
    }

    // Rate limit (abuse / loops). Tell the customer once, then stay quiet.
    const recent = await repo.countInboundSince(this.db, customer.id, 10);
    if (recent > this.cfg.rateLimitPer10Min) {
      await repo.setInboundStatus(this.db, ids, "skipped", "rate_limited");
      const notified = conv.context.rate_limit_notified_at && Date.now() - new Date(conv.context.rate_limit_notified_at).getTime() < 3600_000;
      if (!notified) {
        await repo.updateConversationContext(this.db, conversationId, { ...conv.context, rate_limit_notified_at: new Date().toISOString() });
        await this.sendReply(conv, customer, settings.handoffExpectation[lang ?? "he"] ?? settings.handoffExpectation.he!, null, "system");
        await performHandoff(this.handoffDeps(), { ...this.handoffBase(conv, customer), reason: "other", summary: "Rate limit exceeded", createdBy: "system" });
      }
      this.log.warn({ event: "rate_limited", conversationId, recent }, "customer rate limited");
      return;
    }

    // Only non-text content: canned reply, no LLM cost. Photos/videos/documents are usually evidence
    // (damaged item, payment screenshot) that staff can open in the dashboard, so ask what it's about;
    // voice notes and stickers get the "please write" reply.
    if (texts.length === 0) {
      await repo.setInboundStatus(this.db, ids, onlyReactions ? "skipped" : "processed");
      if (!onlyReactions) {
        const file = pending.some((p) => ["image", "video", "document"].includes(p.type));
        const texts_ = file ? settings.mediaReceivedReply : settings.unsupportedMediaReply;
        const reply = texts_[lang ?? "he"] ?? texts_.he ?? "";
        if (reply) await this.sendReply(conv, customer, reply, null, "system");
      }
      return;
    }

    // Fast path: explicit, short "I want a human" -> hand off without the LLM.
    if (texts.some(isExplicitHumanRequest)) {
      await performHandoff(this.handoffDeps(), {
        ...this.handoffBase(conv, customer),
        reason: "customer_request",
        summary: truncate(joined, 300),
        createdBy: "system",
      });
      await this.sendReply(conv, customer, settings.handoffExpectation[lang ?? "he"] ?? settings.handoffExpectation.he!, null, "system");
      await repo.setInboundStatus(this.db, ids, "processed");
      return;
    }

    // ------------------------------------------------------------------ AI run
    const lastText = pending.filter((p) => p.body && p.wa_message_id).at(-1);
    if (this.cfg.typingIndicator && lastText) {
      this.deps.whatsapp.markRead(lastText.wa_message_id!, true).catch((err) => this.log.debug({ err: String(err) }, "typing indicator failed"));
    }
    const started = Date.now();
    const runId = await repo.createRun(this.db, conversationId, this.deps.config.model);
    await repo.linkInboundToRun(this.db, ids, runId);
    const result = await runAgent(this.deps, { customer, conversation: conv, pending, replyLanguage: lang });
    const latencyMs = Date.now() - started;

    for (const tc of result.toolCalls) {
      await repo.insertToolCall(this.db, {
        runId,
        conversationId,
        tool: tc.name,
        input: tc.input,
        output: truncateJson(tc.output),
        success: tc.success,
        error: tc.error,
        latencyMs: tc.latencyMs,
      });
    }

    let reply = result.reply ? toWhatsAppText(result.reply) : null;
    let status: string = result.status;
    let handedOffHere = result.handedOff;
    if (!reply) {
      // Fail closed: never leave the customer hanging, never improvise.
      const fallback = settings.handoffExpectation[lang ?? "he"] ?? settings.handoffExpectation.he!;
      const alreadyHuman = result.handedOff;
      if (!alreadyHuman) {
        handedOffHere = true;
        await performHandoff(this.handoffDeps(), {
          ...this.handoffBase(conv, customer),
          reason: result.flags.includes("model_refusal") ? "sensitive" : "processing_error",
          summary: `AI could not answer (${result.error ?? "unknown"}). Last message: ${truncate(joined, 200)}`,
          createdBy: "system",
        });
      }
      reply = fallback;
      status = "failed";
      if (!result.flags.includes("model_refusal")) {
        void this.deps.notifier
          .systemAlert?.("AI could not answer", `The AI failed and the chat went to staff. Error: ${result.error ?? "unknown"}. If this repeats, check the Anthropic credit/API key and the server logs.`)
          .catch(() => {});
      }
    }

    await repo.finishRun(this.db, runId, {
      status,
      iterations: result.iterations,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      latencyMs,
      replyText: reply,
      flags: result.flags,
      error: result.error,
    });

    this.log.info(
      {
        event: "agent_run",
        conversationId,
        customerId: customer.id,
        runId,
        status,
        model: this.deps.config.model,
        iterations: result.iterations,
        tools: result.toolCalls.map((t) => `${t.name}:${t.success ? "ok" : "fail"}`),
        tokens: result.usage,
        latencyMs,
        flags: result.flags,
        error: result.error,
      },
      "agent run finished",
    );

    // Staff may have taken over (or paused the bot) while the model was working.
    const latest = handedOffHere ? null : await repo.getConversation(this.db, conversationId);
    if (latest && latest.mode !== "ai") {
      await repo.setInboundStatus(this.db, ids, "skipped", "staff_took_over");
      this.log.info({ event: "reply_suppressed", conversationId, runId, mode: latest.mode }, "staff took over during the AI run; reply not sent");
      return;
    }

    await this.sendReply(conv, customer, reply, runId, "ai");
    await repo.setInboundStatus(this.db, ids, "processed");

    // Background housekeeping (does not delay the customer).
    maybeSummarize(
      { db: this.db, llm: this.deps.llm, log: this.log, fastModel: this.cfg.fastModel, historyMessages: this.deps.config.historyMessages },
      (await repo.getConversation(this.db, conversationId))!,
    ).catch(() => {});
  }

  /**
   * handleBatch threw (DB error, bug...). Put the batch straight back in the queue for the sweeper
   * to retry, or give up once it has used its attempts (counted when claimed). Never throws.
   */
  private async batchFailed(conversationId: string, pending: MessageRow[], err: unknown) {
    const ids = pending.map((p) => p.id);
    const attempts = Math.max(...pending.map((p) => p.attempts));
    const error = String(err);
    const exhausted = attempts >= this.cfg.maxAttempts;
    this.log.error({ event: "batch_failed", conversationId, attempts, exhausted, err: error }, "processing a batch failed");
    try {
      if (!exhausted) {
        await repo.failUnfinishedRuns(this.db, ids, error);
        await repo.releaseFailedBatch(this.db, ids, "received", error);
      } else if (await repo.releaseFailedBatch(this.db, ids, "failed", "max attempts exceeded")) {
        await this.giveUp(conversationId, ids, error);
      }
    } catch (e) {
      this.log.error({ conversationId, err: String(e) }, "could not record the failed batch");
    }
  }

  /**
   * Messages ran out of attempts. Fail closed like a failed AI run (handoff text to the customer,
   * chat to staff) instead of dropping them silently. Best-effort: never throws.
   */
  private async giveUp(conversationId: string, ids: string[], error: string) {
    try {
      await repo.failUnfinishedRuns(this.db, ids, error);
      const conv = await repo.getConversation(this.db, conversationId);
      const customer = conv && (await repo.getCustomer(this.db, conv.customer_id));
      const settings = await this.deps.knowledge.settings();
      // Staff already own the chat, or the bot must stay quiet.
      if (!conv || !customer || conv.mode !== "ai" || customer.is_blocked || !settings.botEnabled) return;
      // Never write to someone who was not recognised as a customer; staff still get the chat unless it clearly is not one.
      const gate = this.gated(customer.wa_id) ? conv.context.contact_gate?.verdict : "customer";
      if (gate === "not_customer") return;
      if (gate === "customer") {
        const lang = conv.language ?? customer.preferred_language ?? "he";
        await this.sendReply(conv, customer, settings.handoffExpectation[lang] ?? settings.handoffExpectation.he!, null, "system");
      }
      await performHandoff(this.handoffDeps(), {
        ...this.handoffBase(conv, customer),
        reason: "processing_error",
        summary: `Could not process the customer's messages after ${this.cfg.maxAttempts} attempts (${truncate(error, 200)})`,
        createdBy: "system",
      });
    } catch (err) {
      this.log.error({ event: "give_up_failed", conversationId, err: String(err) }, "could not hand off a failed batch");
    }
  }

  private handoffDeps() {
    return { db: this.db, notifier: this.deps.notifier, log: this.log };
  }

  private handoffBase(conv: Conversation, customer: Customer) {
    return { conversationId: conv.id, customerId: customer.id, customerWaId: customer.wa_id, customerName: customer.display_name };
  }

  /** Persist first (status 'pending'), then send; a failed send stays 'failed' for the sweeper. */
  async sendReply(conv: Conversation, customer: Customer, body: string, runId: string | null, author: "ai" | "system" | "human_agent") {
    const msg = (await repo.insertOutboundMessage(this.db, { conversationId: conv.id, customerId: customer.id, author, body, agentRunId: runId }))!;
    let waMessageId: string;
    try {
      ({ waMessageId } = await this.deps.whatsapp.sendText(customer.wa_id, body));
    } catch (err) {
      await this.markSendFailed(msg.id, err);
      this.log.error({ event: "send_failed", conversationId: conv.id, err: (err as Error).message }, "failed to send WhatsApp reply");
      void this.deps.notifier
        .systemAlert?.("WhatsApp send failed", `A reply could not be sent to +${customer.wa_id}: ${(err as Error).message}. The sweeper retries temporary errors; permanent ones (e.g. outside the 24h window) need staff.`)
        .catch(() => {});
      return msg;
    }
    // The customer has the message now. A bookkeeping error here must not mark it failed (the sweeper would resend it).
    try {
      await repo.markOutboundSent(this.db, msg.id, waMessageId);
      await repo.touchConversation(this.db, conv.id, "outbound");
    } catch (err) {
      this.log.error({ event: "post_send_update_failed", conversationId: conv.id, waMessageId, err: (err as Error).message }, "reply sent but not recorded");
    }
    this.log.info(
      { event: "message_sent", conversationId: conv.id, author, waMessageId, ...(this.cfg.logBodies ? { body } : { chars: body.length }) },
      "reply sent",
    );
    return msg;
  }

  /** Errors like 131047 (outside the 24h window) fail the same way on every resend: don't let the sweeper retry them. */
  private markSendFailed(messageId: string, err: unknown) {
    return repo.markOutboundFailed(this.db, messageId, (err as Error).message, isPermanentSendError(err) ? this.cfg.maxAttempts : 0);
  }

  // -------------------------------------------------------------------- sweeper

  private sweeping = false;

  async sweep() {
    if (this.sweeping) return { rescheduled: 0 };
    this.sweeping = true;
    try {
      return await this.sweepOnce();
    } finally {
      this.sweeping = false;
    }
  }

  private async sweepOnce() {
    const { ready, exhausted } = await repo.conversationsNeedingWork(this.db, 10, this.cfg.maxAttempts);
    for (const id of ready) this.schedule(id, 0);
    // Every attempt died mid-run (crash, restart) without recording a failure.
    for (const e of exhausted) await this.giveUp(e.conversationId, e.ids, "processing never completed (max attempts exceeded)");

    for (const m of await repo.failedOutboundToRetry(this.db, this.cfg.maxAttempts)) {
      try {
        const { waMessageId } = await this.deps.whatsapp.sendText(m.wa_id, m.body ?? "");
        await repo.markOutboundSent(this.db, m.id, waMessageId);
        this.log.info({ event: "resend_ok", messageId: m.id }, "resent failed reply");
      } catch (err) {
        await this.markSendFailed(m.id, err);
      }
    }
    return { rescheduled: ready.length };
  }
}

function truncateJson(v: unknown): unknown {
  const s = JSON.stringify(v ?? null);
  return s.length <= 4000 ? v : { truncated: s.slice(0, 4000) };
}

