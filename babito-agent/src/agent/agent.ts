import type { Db } from "../db/client.js";
import { repo, type Conversation, type Customer, type MessageRow } from "../db/repo.js";
import { isEmailHandle, type MailSituation } from "../email/channel.js";
import type { Logger } from "../logger.js";
import type { HandoffNotifier } from "../pipeline/handoff.js";
import type { ShopifyService } from "../shopify/service.js";
import type { TrackingService } from "../tracking/tracking.js";
import type { Lang } from "../util/text.js";
import { ungroundedPrices } from "./guardrails.js";
import { businessClock, type KnowledgeService } from "./knowledge.js";
import { textOf, type ChatBlock, type ChatMessage, type LLMProvider } from "./llm.js";
import { businessLayer, CORE_RULES, dynamicContext, staffHoursText } from "./prompt.js";
import { executeTool, TOOL_SPECS, type ToolContext, type ToolExecution } from "./tools.js";

export interface AgentDeps {
  db: Db;
  llm: LLMProvider;
  shopify: ShopifyService;
  knowledge: KnowledgeService;
  notifier: HandoffNotifier;
  tracking?: TrackingService;
  /** Email customers: reads the mailbox around the emails being answered, so the AI also knows what BABITO sent. */
  mailSituation?: (handle: string, pending: { id: string; contactForm: boolean }[]) => Promise<MailSituation>;
  log: Logger;
  config: { model: string; effort: "low" | "medium" | "high" | "xhigh" | "max"; maxIterations: number; historyMessages: number };
}

export interface AgentResult {
  status: "succeeded" | "handoff" | "failed";
  reply: string | null;
  handedOff: boolean;
  iterations: number;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number };
  toolCalls: ToolExecution[];
  flags: string[];
  error?: string;
}

/** A line of history; `label` replaces the default marker in front of the text. */
export type HistoryRow = Pick<MessageRow, "direction" | "author" | "body"> & { label?: string };

const STARTS_WITH_US = "[automatic note, not from the customer: the conversation shown here starts with a message from BABITO]";

const dayOf = (iso: string) => new Date(iso).toLocaleDateString("he-IL", { timeZone: "Asia/Jerusalem", day: "numeric", month: "numeric", year: "numeric" });

/**
 * Email: put the mail that is not in the stored chat (above all what BABITO sent before the customer
 * ever wrote) in its place in the history, and add what is attached to or quoted in the pending emails.
 * `stored` = ids already in this conversation, whatever their status: those are never added twice.
 */
export function withMail(rows: MessageRow[], situation: MailSituation, stored: Set<string>, pending: MessageRow[]): HistoryRow[] {
  const time = (r: MessageRow) => new Date((r.direction === "inbound" ? r.wa_timestamp : null) ?? r.created_at).getTime();
  const label = (m: MailSituation["mails"][number]) =>
    `[${m.ours ? "team member wrote, email" : "customer's earlier email"} of ${dayOf(m.sentAt)}${m.subject ? `, subject: ${m.subject}` : ""}]`;
  const mailById = new Map(situation.mails.map((m) => [m.id, m]));

  const out = rows.map((r) => {
    const mail = r.wa_message_id ? mailById.get(r.wa_message_id) : undefined;
    const note = r.wa_message_id ? situation.notes[r.wa_message_id] : undefined;
    const row: HistoryRow = { direction: r.direction, author: r.author, body: r.body };
    if (mail && r.author === "human_agent") row.label = label(mail);
    if (note) row.body = `${r.body ?? ""}\n${note}`.trim();
    else if (r.media?.kind === "email_attachment") row.body = `${r.body ?? ""}\n[a file was attached to this email]`.trim();
    return { at: time(r), row };
  });
  // Newer mail is not part of this answer: a customer email that just arrived gets its own turn.
  const until = Math.max(...pending.map(time));
  for (const m of situation.mails) {
    const at = new Date(m.sentAt).getTime();
    if (stored.has(m.id) || at >= until) continue;
    const row: HistoryRow = { direction: m.ours ? "outbound" : "inbound", author: m.ours ? "human_agent" : "customer", body: m.text, label: label(m) };
    const next = out.findIndex((x) => x.at > at);
    out.splice(next < 0 ? out.length : next, 0, { at, row });
  }
  return out.map((x) => x.row);
}

/** Build provider-neutral history from stored messages (text only; old tool traffic is not replayed). */
export function buildHistory(rows: HistoryRow[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const r of rows) {
    if (!r.body) continue;
    const role: ChatMessage["role"] = r.direction === "inbound" ? "user" : "assistant";
    const label = r.label ?? (r.author === "human_agent" ? "[team member wrote]" : "");
    const text = label ? `${label} ${r.body}` : r.body;
    const last = out[out.length - 1];
    if (last && last.role === role) (last.content[0] as { type: "text"; text: string }).text += `\n${text}`;
    else out.push({ role, content: [{ type: "text", text }] });
  }
  // The API requires the first message to be from the user. Our own opening message stays: the customer may be answering it.
  if (out.length && out[0]!.role !== "user") out.unshift({ role: "user", content: [{ type: "text", text: STARTS_WITH_US }] });
  return out;
}

export async function runAgent(
  deps: AgentDeps,
  input: { customer: Customer; conversation: Conversation; pending: MessageRow[]; replyLanguage: Lang | null },
): Promise<AgentResult> {
  const { db, llm, knowledge, log } = deps;
  const settings = await knowledge.settings();
  const clock = businessClock(settings.businessHours);
  const pendingMails = input.pending.flatMap((p) => (p.wa_message_id ? [{ id: p.wa_message_id, contactForm: p.media?.kind === "contact_form" }] : []));
  const [memories, historyRows, kbIndex, mail] = await Promise.all([
    repo.getMemories(db, input.customer.id),
    repo.recentMessages(db, input.conversation.id, deps.config.historyMessages),
    knowledge.index(),
    deps.mailSituation && isEmailHandle(input.customer.wa_id) ? deps.mailSituation(input.customer.wa_id, pendingMails) : null,
  ]);
  let history: HistoryRow[] = historyRows;
  if (mail) {
    const stored = await repo.storedMessageIds(db, input.conversation.id, mail.mails.map((m) => m.id));
    history = withMail(historyRows, mail, stored, input.pending);
    log.info(
      { event: "mail_situation", conversationId: input.conversation.id, ours: mail.mails.filter((m) => m.ours).length, theirs: mail.mails.filter((m) => !m.ours).length, added: history.length - historyRows.length, notes: Object.keys(mail.notes).length, incomplete: mail.incomplete },
      "mailbox read before answering",
    );
  }

  const systemStatic = `${CORE_RULES}\n\n${businessLayer({
    personaNotes: settings.personaNotes,
    storeRules: settings.storeRules,
    learnedRules: settings.learnedRules,
    knowledgeIndex: kbIndex,
    staffHoursText: staffHoursText(settings.businessHours?.days as Record<string, [string, string] | null> | undefined),
  })}`;

  const ctx: ToolContext = {
    db,
    shopify: deps.shopify,
    knowledge,
    notifier: deps.notifier,
    tracking: deps.tracking,
    log,
    customer: input.customer,
    conversation: input.conversation,
    context: structuredClone(input.conversation.context ?? {}),
    state: { handedOff: false },
  };

  const messages = buildHistory(history);
  if (messages.length === 0 || messages[messages.length - 1]!.role !== "user") {
    // Should not happen (pending inbound messages are part of history), but stay safe.
    const text = input.pending.map((p) => p.body).filter(Boolean).join("\n");
    messages.push({ role: "user", content: [{ type: "text", text: text || "(empty message)" }] });
  }

  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  const toolCalls: ToolExecution[] = [];
  const flags: string[] = [];
  let iterations = 0;
  let repairAttempted = false;

  const persistContext = () => repo.updateConversationContext(db, input.conversation.id, ctx.context);

  try {
    while (iterations < deps.config.maxIterations) {
      iterations++;
      const res = await llm.complete({
        model: deps.config.model,
        systemStatic,
        systemDynamic: dynamicContext({
          now: clock.local,
          staffAvailableNow: clock.staffAvailableNow,
          customer: input.customer,
          memories,
          conversation: { ...input.conversation, context: ctx.context },
          replyLanguage: input.replyLanguage,
          mailIncomplete: mail?.incomplete ?? false,
        }),
        tools: TOOL_SPECS,
        messages,
        maxTokens: 8000,
        effort: deps.config.effort,
      });
      usage.inputTokens += res.usage.inputTokens;
      usage.outputTokens += res.usage.outputTokens;
      usage.cacheReadTokens += res.usage.cacheReadTokens;

      if (res.stopReason === "refusal") {
        flags.push("model_refusal");
        break;
      }

      const toolUses = res.content.filter((b): b is Extract<ChatBlock, { type: "tool_use" }> => b.type === "tool_use");
      if (toolUses.length > 0 && res.stopReason !== "max_tokens") {
        messages.push({ role: "assistant", content: res.content, raw: res.raw });
        // Tools run in parallel; all results go back in ONE user message.
        const execs = await Promise.all(toolUses.map((tu) => executeTool(tu.name, tu.input, ctx)));
        const results: ChatBlock[] = execs.map((ex, i) => ({
          type: "tool_result",
          toolUseId: toolUses[i]!.id,
          content: JSON.stringify(ex.output),
          isError: !ex.success,
        }));
        for (const ex of execs) {
          toolCalls.push(ex);
          log.info(
            { event: "tool_call", conversationId: input.conversation.id, tool: ex.name, success: ex.success, latencyMs: ex.latencyMs, error: ex.error ?? undefined },
            "tool executed",
          );
        }
        messages.push({ role: "user", content: results });
        continue;
      }

      const reply = textOf(res);
      if (!reply) {
        flags.push("empty_reply");
        break;
      }

      // Guardrail: every quoted price must come from a tool result in this run.
      const bad = ungroundedPrices(reply, toolCalls.filter((t) => t.success).map((t) => t.output));
      if (bad.length > 0) {
        flags.push(`ungrounded_price:${bad.join(",")}`);
        log.warn({ event: "guardrail", conversationId: input.conversation.id, prices: bad }, "ungrounded price in draft reply");
        if (!repairAttempted) {
          repairAttempted = true;
          messages.push({ role: "assistant", content: res.content, raw: res.raw });
          messages.push({
            role: "user",
            content: [
              {
                type: "text",
                text: `[automatic check, not from the customer] Your draft quoted price(s) ${bad.join(", ")} that no tool returned in this turn. Call get_product/search_products to get the current price, or rewrite without the price. Reply with the corrected message for the customer only.`,
              },
            ],
          });
          continue;
        }
        break; // second failure -> safe fallback below
      }

      await persistContext();
      return {
        status: ctx.state.handedOff ? "handoff" : "succeeded",
        reply,
        handedOff: ctx.state.handedOff,
        iterations,
        usage,
        toolCalls,
        flags,
      };
    }

    if (iterations >= deps.config.maxIterations) flags.push("max_iterations");
    await persistContext();
    // No safe reply could be produced: fail closed (the pipeline hands off).
    return { status: "failed", reply: null, handedOff: ctx.state.handedOff, iterations, usage, toolCalls, flags, error: flags.join(";") || "no reply" };
  } catch (err) {
    await persistContext().catch(() => {});
    return {
      status: "failed",
      reply: null,
      handedOff: ctx.state.handedOff,
      iterations,
      usage,
      toolCalls,
      flags: [...flags, "exception"],
      error: (err as Error).message ?? String(err),
    };
  }
}
