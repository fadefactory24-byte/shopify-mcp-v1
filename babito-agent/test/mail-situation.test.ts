import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LLMRequest } from "../src/agent/llm.js";
import { GraphMailClient, type ThreadMail } from "../src/email/graph.js";
import { detectLanguage, stripQuotedReply } from "../src/util/text.js";
import { callTool, say } from "./helpers/fakes.js";
import { createHarness, type Harness } from "./helpers/harness.js";

const US = "support@mybabito.com";
const HOUR = 3600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const REVIEW = 'היי נועה,\n\nהמנשא של BABITO כבר אצלכם כמה שבועות, ומעניין אותנו לשמוע איך הוא.\n\nאם מתאים לכם שנפרסם את התמונה ואת המילים, כתבו לנו גם "אפשר לפרסם".\n\nתודה,\nצוות BABITO';

const text = (req: LLMRequest, i: number) => req.messages.at(i)!.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
const roles = (req: LLMRequest) => req.messages.map((m) => m.role);

describe("the AI knows what BABITO sent before it answers an email", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness({ EMAIL_CHANNEL_ENABLED: "true", EMAIL_MAILBOX: US });
    await h.email!.poll(); // first poll only sets the watermark
  });
  afterEach(async () => {
    h.processor.stopTimers();
    await h.db.close();
  });
  const round = async () => {
    await h.email!.poll();
    await h.processor.drain();
  };
  const ourMail = (over: Partial<ThreadMail> = {}): ThreadMail => ({
    id: "ours-1", conversationId: "c-noa", subject: "איך המנשא?", fromAddress: US, toAddresses: ["noa@example.com"], text: REVIEW, sentAt: ago(48 * HOUR), ...over,
  });

  it("an answer from someone who never wrote to us: our email, with its date and subject, comes before their words; the photo is mentioned", async () => {
    h.mail.mailbox.push(ourMail());
    h.llm.push(callTool("handoff_to_human", { reason: "other", summary: "לקוחה ענתה על בקשת חוות הדעת ושלחה תמונה" }), say("תודה נועה, כיף לשמוע שנוח לכם. התמונה הגיעה לצוות.\n\nצוות BABITO"));
    const m = h.mail.receive("noa@example.com", "ממש נוח, אפשר לפרסם", { subject: "Re: איך המנשא?", conversationId: "c-noa", hasAttachments: true });
    h.mail.details[m.id] = { attachments: [{ contentType: "image/jpeg", inline: false, size: 900_000 }] };
    await round();

    const req = h.llm.requests[0]!;
    expect(roles(req)).toEqual(["user", "assistant", "user"]);
    expect(text(req, 0)).toContain("starts with a message from BABITO");
    const day = new Date(Date.now() - 48 * HOUR).toLocaleDateString("he-IL", { timeZone: "Asia/Jerusalem", day: "numeric", month: "numeric", year: "numeric" });
    expect(text(req, 1)).toContain(`[team member wrote, email of ${day}, subject: איך המנשא?]`);
    expect(text(req, 1)).toContain("ומעניין אותנו לשמוע איך הוא");
    expect(text(req, 2)).toContain("ממש נוח, אפשר לפרסם");
    expect(text(req, 2)).toContain("[attached to this email: 1 photo(s).");
    expect(req.systemDynamic).toContain("KNOW THE SITUATION BEFORE YOU ANSWER");
    expect(req.systemDynamic).not.toContain("MAILBOX: our earlier emails could not be read");
    expect(h.mail.replies.map((r) => r.messageId)).toEqual([m.id]);
    expect(h.notifier.notices).toHaveLength(1);
  });

  it("feedback gets only the thanks: neither the rule nor the hand-off result asks for a line about the team or coming back", async () => {
    h.mail.mailbox.push(ourMail());
    h.llm.push(callTool("handoff_to_human", { reason: "other", summary: "לקוחה ענתה על בקשת חוות הדעת, אין אישור לפרסום" }), say("תודה נועה, כיף לשמוע שנוח לכם.\n\nצוות BABITO"));
    h.mail.receive("noa@example.com", "ממש נוח, רק הרצועה קצת קשה לסגירה", { subject: "Re: איך המנשא?", conversationId: "c-noa" });
    await round();
    const [first, second] = h.llm.requests;
    const rule = JSON.stringify(first);
    expect(rule).toContain("That is the whole reply, also after handoff_to_human");
    expect(rule).toContain("gets only the thanks (see REVIEW REQUEST)");
    expect(JSON.stringify(second!.messages.at(-1))).toContain("Exception, positive or mixed feedback in answer to our review request: only the thanks");
  });

  it("an answer that is only a photo still reaches the AI together with our question", async () => {
    h.mail.mailbox.push(ourMail());
    h.llm.push(say("תודה על התמונה!\n\nצוות BABITO"));
    const m = h.mail.receive("noa@example.com", "", { subject: "Re: איך המנשא?", conversationId: "c-noa" });
    // Phones often put the photo inside the text: not a normal attachment for Outlook.
    h.mail.details[m.id] = { attachments: [{ contentType: "image/heic", inline: true, size: 700_000 }, { contentType: "image/png", inline: true, size: 4_000 }] };
    await round();
    const req = h.llm.requests[0]!;
    expect(text(req, 1)).toContain("ומעניין אותנו לשמוע איך הוא");
    expect(text(req, 2)).toContain("[attached to this email: 1 photo(s)."); // the 4 KB one is a signature icon
  });

  it("other people's mail in the same Outlook conversation never reaches the AI", async () => {
    h.mail.mailbox.push(
      ourMail(),
      ourMail({ id: "x1", toAddresses: ["other@example.com"], text: "SECRET-TO-OTHER" }),
      ourMail({ id: "x2", fromAddress: "other@example.com", toAddresses: [US], text: "SECRET-FROM-OTHER" }),
      ourMail({ id: "x3", toAddresses: ["supplier@example.com"], text: "SECRET-FORWARD" }),
      ourMail({ id: "x4", fromAddress: "third@example.com", toAddresses: ["noa@example.com", US], text: "SECRET-THIRD-PARTY" }),
    );
    h.llm.push(say("תודה!\n\nצוות BABITO"));
    h.mail.receive("noa@example.com", "הכל מעולה", { subject: "Re: איך המנשא?", conversationId: "c-noa" });
    await round();
    expect(JSON.stringify(h.llm.requests[0])).not.toContain("SECRET");
    expect(text(h.llm.requests[0]!, 1)).toContain("ומעניין אותנו לשמוע איך הוא");
  });

  it("an answer in a new email (not a reply) still comes with what we sent them", async () => {
    h.mail.mailbox.push(ourMail());
    h.llm.push(say("תודה!\n\nצוות BABITO"));
    h.mail.receive("noa@example.com", "קיבלתי מכם מייל על המנשא, הוא מצוין", { subject: "המנשא", conversationId: "c-new" });
    await round();
    expect(text(h.llm.requests[0]!, 1)).toContain("subject: איך המנשא?");
  });

  it("a customer we already know: our new email opens the stored chat, is kept, and appears exactly once", async () => {
    h.llm.push(say("ההזמנה בדרך.\n\nצוות BABITO"));
    h.mail.receive("noa@example.com", "איפה ההזמנה?", { subject: "הזמנה", conversationId: "c-old" });
    await round();
    await h.q("update conversations set status = 'closed', closed_at = now()"); // 30 days without messages

    const sentAt = new Date(Date.now() + 2000).toISOString();
    h.mail.mailbox.push(ourMail({ sentAt }));
    h.mail.sent.push({ id: "ours-1", toAddresses: ["noa@example.com"], text: REVIEW, sentAt });
    await round();
    expect((await h.q("select mode from conversations where status = 'open'"))[0].mode).toBe("human");
    await h.q("update conversations set human_since = now() - interval '25 hours', human_last_activity_at = now() - interval '25 hours' where status = 'open'");

    h.llm.push(say("תודה!\n\nצוות BABITO"));
    h.mail.receive("noa@example.com", "נוח מאוד", { subject: "Re: איך המנשא?", conversationId: "c-noa", receivedAt: new Date(Date.now() + 5000).toISOString() });
    await round();
    const req = h.llm.requests.at(-1)!;
    const all = req.messages.map((_, i) => text(req, i)).join("\n");
    expect(all.split("ומעניין אותנו לשמוע איך הוא")).toHaveLength(2);
    expect(all).toContain("subject: איך המנשא?]");
    expect(roles(req)[0]).toBe("user");
    expect(text(req, -1)).toContain("נוח מאוד");
  });

  it("a customer email that has not been taken in yet is left for its own turn, never answered twice", async () => {
    h.mail.mailbox.push(ourMail(), ourMail({ id: "later", fromAddress: "noa@example.com", toAddresses: [US], text: "ועוד שאלה אחת", sentAt: new Date(Date.now() + 60_000).toISOString() }));
    h.llm.push(say("תודה!\n\nצוות BABITO"));
    h.mail.receive("noa@example.com", "הכל מעולה", { subject: "Re: איך המנשא?", conversationId: "c-noa" });
    await round();
    expect(JSON.stringify(h.llm.requests[0]!.messages)).not.toContain("ועוד שאלה אחת");
  });

  it("an answer to an automatic order notice (not in our mailbox): the quoted notice explains it and is not read as their words", async () => {
    h.llm.push(say("היי, ההזמנה נמסרה.\n\nצוות BABITO"));
    const m = h.mail.receive("noa@example.com", "מתי?", { subject: "Re: ההזמנה שלך בדרך", conversationId: "c-shop" });
    h.mail.details[m.id] = { fullText: "מתי?\n\nOn Mon, 21 Dec 2026 at 10:00, BABITO <support@mybabito.com> wrote:\n> ההזמנה #1500 יצאה לדרך\n> طلبك في الطريق إليك الآن وسيصل قريبا\n> https://track.example.com/abc?token=1" };
    await round();
    const req = h.llm.requests[0]!;
    expect(text(req, -1)).toMatch(/מתי\?\n\[under their text they quoted an earlier email, shown below; the quote is not their words\]\nOn Mon/);
    expect(text(req, -1)).toContain("ההזמנה #1500 יצאה לדרך");
    expect(text(req, -1)).not.toContain("track.example.com");
    expect(req.systemDynamic).toContain("REPLY LANGUAGE: Hebrew");
    expect((await h.q("select body from messages where direction = 'inbound'"))[0].body).not.toContain("1500");
  });

  it("only a photo sent as an answer to an automatic notice: the notice is shown as a quote, not as their words", async () => {
    h.llm.push(say("תודה, התמונה הגיעה לצוות.\n\nצוות BABITO"));
    const m = h.mail.receive("noa@example.com", "", { subject: "Re: ההזמנה שלך נמסרה", conversationId: "c-shop", hasAttachments: true });
    h.mail.details[m.id] = { fullText: "On Mon, 21 Dec 2026 at 10:00, BABITO <support@mybabito.com> wrote:\n> ההזמנה #1500 נמסרה", attachments: [{ contentType: "image/jpeg", inline: false, size: 500_000 }] };
    await round();
    const last = text(h.llm.requests[0]!, -1);
    expect(last).toContain("[attached to this email: 1 photo(s).");
    expect(last).toMatch(/quoted an earlier email[^\n]*\nOn Mon[^\n]*\n> ההזמנה #1500 נמסרה\n\[end of the quote\]/);
  });

  it("several emails in a row: the mailbox is read one request at a time (Outlook allows four per mailbox)", async () => {
    h.mail.mailbox.push(ourMail());
    let running = 0;
    let most = 0;
    for (const name of ["getDetails", "listConversation", "listWith"] as const) {
      const original = (h.mail[name] as (x: string) => Promise<unknown>).bind(h.mail);
      (h.mail as any)[name] = async (x: string) => {
        most = Math.max(most, ++running);
        await new Promise((r) => setTimeout(r, 5));
        return original(x).finally(() => running--);
      };
    }
    h.llm.push(say("תודה!\n\nצוות BABITO"));
    for (const words of ["נוח", "ואפשר לפרסם", "הנה גם תמונה"]) h.mail.receive("noa@example.com", words, { subject: "Re: איך המנשא?", conversationId: "c-noa" });
    await round();
    expect(most).toBe(1);
    expect(h.llm.requests).toHaveLength(1);
    expect(text(h.llm.requests[0]!, 1)).toContain("ומעניין אותנו לשמוע איך הוא");
    expect(h.mail.replies).toHaveLength(1);
  });

  it("mailbox unreachable: the customer is still answered, and the AI is told not to guess", async () => {
    h.mail.mailbox.push(ourMail());
    for (const part of ["details", "conversation", "recent"] as const) h.mail.failReading.add(part);
    h.llm.push(say("ההודעה הגיעה לצוות.\n\nצוות BABITO"));
    h.mail.receive("noa@example.com", "כן", { subject: "Re: איך המנשא?", conversationId: "c-noa" });
    await round();
    expect(h.llm.requests[0]!.systemDynamic).toContain("MAILBOX: our earlier emails could not be read");
    expect(h.mail.replies).toHaveLength(1);
  });

  it("only the wider search fails: the thread itself is enough, no warning", async () => {
    h.mail.mailbox.push(ourMail());
    h.mail.failReading.add("recent");
    h.llm.push(say("תודה!\n\nצוות BABITO"));
    h.mail.receive("noa@example.com", "כן", { subject: "Re: איך המנשא?", conversationId: "c-noa" });
    await round();
    expect(h.llm.requests[0]!.systemDynamic).not.toContain("MAILBOX: our earlier emails could not be read");
    expect(text(h.llm.requests[0]!, 1)).toContain("ומעניין אותנו לשמוע איך הוא");
  });

  it("a contact-form message: Shopify's own email is not opened, our emails to the customer are still read", async () => {
    h.mail.mailbox.push(ourMail());
    h.mail.failReading.add("details");
    h.llm.push(say("תודה!\n\nצוות BABITO"));
    h.mail.receive("mailer@shopify.com", "Name:\n\nנועה\n\nאימייל:\n\nnoa@example.com\n\nתוכן:\n\nקיבלתי את המייל שלכם, המנשא מצוין", { subject: "הודעת לקוח חדשה", conversationId: "c-form" });
    await round();
    expect(text(h.llm.requests[0]!, 1)).toContain("subject: איך המנשא?");
    expect(h.llm.requests[0]!.systemDynamic).not.toContain("MAILBOX: our earlier emails could not be read");
  });
});

describe("GraphMailClient: reading a conversation", () => {
  function client(answer: (url: URL) => unknown) {
    const calls: { url: URL; prefer: string }[] = [];
    const c = new GraphMailClient({
      clientId: "cid", tenant: "organizations", seedRefreshToken: "seed", store: { load: async () => null, save: async () => {} },
      fetchImpl: (async (u: string, init: RequestInit) => {
        const url = new URL(u);
        if (url.pathname.endsWith("/token")) return new Response(JSON.stringify({ access_token: "at", expires_in: 3600 }), { status: 200 });
        calls.push({ url, prefer: new Headers(init.headers).get("prefer") ?? "" });
        return new Response(JSON.stringify(answer(url)), { status: 200 });
      }) as any,
    });
    return { c, calls };
  }
  const graphMail = (over: object = {}) => ({
    id: "m1", conversationId: "AAQ=", subject: "איך המנשא?", from: { emailAddress: { address: "Support@MyBabito.com" } }, toRecipients: [{ emailAddress: { address: "Noa@Example.com" } }],
    ccRecipients: [{ emailAddress: { address: "cc@example.com" } }], sentDateTime: "2026-12-27T08:00:00Z", uniqueBody: { content: " היי \n" }, isDraft: false, ...over,
  });

  it("a conversation is read by its id, in plain text, without drafts", async () => {
    const { c, calls } = client(() => ({ value: [graphMail(), graphMail({ id: "d", isDraft: true })] }));
    expect(await c.listConversation("AAQ+/o'x=")).toEqual([
      { id: "m1", conversationId: "AAQ=", subject: "איך המנשא?", fromAddress: "support@mybabito.com", toAddresses: ["noa@example.com", "cc@example.com"], text: "היי", sentAt: "2026-12-27T08:00:00Z" },
    ]);
    expect(calls[0]!.url.pathname).toBe("/v1.0/me/messages");
    expect(calls[0]!.url.searchParams.get("$filter")).toBe("conversationId eq 'AAQ+/o''x='");
    expect(calls[0]!.url.searchParams.has("$orderby")).toBe(false);
    expect(calls[0]!.prefer).toContain('IdType="ImmutableId"');
    expect(calls[0]!.prefer).toContain('outlook.body-content-type="text"');
  });

  it("mail with one address is found by a search on the participants; an odd address is never put into the search", async () => {
    const { c, calls } = client(() => ({ value: [graphMail()] }));
    expect(await c.listWith("noa+x@example.com")).toHaveLength(1);
    expect(calls[0]!.url.searchParams.get("$search")).toBe('"participants:noa+x@example.com"');
    expect(await c.listWith('a" OR from:b@example.com')).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("a busy mailbox (429) is read again after the wait it asks for; an email is never sent twice", async () => {
    const calls: string[] = [];
    const c = new GraphMailClient({
      clientId: "cid", tenant: "organizations", seedRefreshToken: "seed", store: { load: async () => null, save: async () => {} },
      fetchImpl: (async (u: string, init: RequestInit) => {
        if (u.includes("/token")) return new Response(JSON.stringify({ access_token: "at", expires_in: 3600 }), { status: 200 });
        calls.push(`${init.method ?? "GET"} ${new URL(u).pathname}`);
        const busy = new Response("{}", { status: 429, headers: { "retry-after": "0" } });
        return calls.length === 1 || init.method === "POST" ? busy : new Response(JSON.stringify({ value: [graphMail()] }), { status: 200 });
      }) as any,
    });
    expect(await c.listConversation("AAQ=")).toHaveLength(1);
    expect(calls).toEqual(["GET /v1.0/me/messages", "GET /v1.0/me/messages"]);
    await expect(c.sendMail(["a@example.com"], "S", "T")).rejects.toThrow("Graph 429");
    expect(calls.filter((x) => x.startsWith("POST"))).toHaveLength(1);
  });

  it("a new email to a customer goes out as a draft that is sent, so it stays in Sent Items under a known id", async () => {
    const seen: { path: string; body: string }[] = [];
    const c = new GraphMailClient({
      clientId: "cid", tenant: "organizations", seedRefreshToken: "seed", store: { load: async () => null, save: async () => {} },
      fetchImpl: (async (u: string, init: RequestInit) => {
        if (u.includes("/token")) return new Response(JSON.stringify({ access_token: "at", expires_in: 3600 }), { status: 200 });
        seen.push({ path: new URL(u).pathname, body: String(init.body ?? "") });
        return u.endsWith("/send") ? new Response(null, { status: 202 }) : new Response(JSON.stringify({ id: "new-1" }), { status: 201 });
      }) as any,
    });
    expect(await c.sendNew("dana@example.com", "BABITO", "hello")).toBe("new-1");
    expect(seen.map((x) => x.path)).toEqual(["/v1.0/me/messages", "/v1.0/me/messages/new-1/send"]);
    expect(JSON.parse(seen[0]!.body)).toEqual({ subject: "BABITO", body: { contentType: "Text", content: "hello" }, toRecipients: [{ emailAddress: { address: "dana@example.com" } }] });
  });

  it("details: full text and the kinds of files, never the files themselves", async () => {
    const { c, calls } = client((u) => (u.pathname.endsWith("/attachments") ? { value: [{ contentType: "Image/JPEG", isInline: false, size: 5 }] } : { conversationId: "c", body: { content: "a\nb" } }));
    expect(await c.getDetails("id/1")).toEqual({ conversationId: "c", fullText: "a\nb", attachments: [{ contentType: "image/jpeg", inline: false, size: 5 }] });
    const files = calls.find((x) => x.url.pathname.endsWith("/attachments"))!;
    expect(files.url.pathname).toBe("/v1.0/me/messages/id%2F1/attachments");
    expect(files.url.searchParams.get("$select")).toBe("contentType,isInline,size");
  });
});

describe("whose words are they: our quoted email under a customer's answer", () => {
  // The automatic order notices are bilingual: read as the customer's words they turned a Hebrew chat into Arabic.
  const NOTICE = "ההזמנה שלך נמסרה\nطلبك تم تسليمه ووصل";
  const headers: Record<string, string> = {
    "iPhone, Hebrew": "\u202bב-15 בספט׳ 2026, בשעה 16:43, \u200f\u200fBABITO STORE \u200f<support@mybabito.com> כתב/ה:\u202c",
    "iPhone, Hebrew, no name": "\u202bב-30 במרץ 2026, בשעה 9:32, \u200fsupport@mybabito.com כתב/ה:\u202c",
    "iPhone, English": "On 24 Dec 2026, at 12:10, BABITO <support@mybabito.com> wrote:",
    "Gmail, Arabic": "في الأحد، ٣ مايو ٢٠٢٦، ٠٩:٥٢ BABITO STORE <support@mybabito.com> كتب:",
    "Gmail, Arabic, longer wording": "في الخميس، ٢٤ ديسمبر ٢٠٢٦ في ١٢:١٠ م تمت كتابة ما يلي بواسطة \u2066BABITO\u2069 <\u2066support@mybabito.com\u2069>:",
    "iPhone, Arabic": "في ٢٤ ديسمبر ٢٠٢٦، الساعة ١٢:١٠، كتب BABITO <support@mybabito.com>:",
    "Gmail, Hebrew": "\u202bבתאריך יום ה׳, 24 בדצמ׳ 2026 ב-12:10 מאת \u202aBABITO\u202c\u200f <\u202asupport@mybabito.com\u202c\u200f>:\u202c",
    "Walla": "ב נוב׳ 17, 2026 5:08, BABITO כתב:",
    "plain text, wrapped": "On Thu, 24 Dec 2026 at 12:10, BABITO STORE <support@mybabito.com>\nwrote:",
    "Gmail, Arabic, plain text, wrapped": "في الخميس، ٢٤ ديسمبر ٢٠٢٦ في ١٢:١٠ م تمت كتابة ما يلي بواسطة BABITO STORE <\nsupport@mybabito.com>:",
    "the address turned into a link": "ב-15 בספט׳ 2026, בשעה 16:43, support@mybabito.com<mailto:support@mybabito.com> כתב/ה:",
    "iPhone, Russian": "24 дек. 2026 г., в 12:10, BABITO <support@mybabito.com> написал(а):",
    "Gmail, Russian": "чт, 24 дек. 2026 г. в 12:10, BABITO <support@mybabito.com>:",
  };
  it.each(Object.entries(headers))("%s", (_app, header) => {
    const own = "היי המנשא הגיע\nיש סרטון שמסביר איך ללבוש אותו?";
    const text = `${own}\n\n${header}\n\n${NOTICE}`;
    expect(stripQuotedReply(text)).toBe(own);
    expect(detectLanguage(stripQuotedReply(text))).toBe("he");
  });

  it.each([
    "הזמנתי ב-17.11.2026 בשעה 12:30, הכתובת שלי:\nהרצל 5 חיפה",
    "המייל שלי הוא noa2026@gmail.com והטלפון:\n0501234567",
    "השליח כתב לי בשעה 17:30:\nהחבילה אצל השכן",
    "الطلب من ٣ مايو ٢٠٢٦ لسا ما وصل:\nممكن تفحصوا؟",
    "I ordered on 3 May 2026 at 10:15 and this is what the courier wrote to me:\nat the neighbour",
    "ב-17.11.2026 בשעה 17:30 השליח כתב:\nהחבילה אצל השכן",
    "הזמנתי ב-17.11.2026 בשעה 12:30 עם המייל noa@gmail.com והכתובת שלי:\nהרצל 5 חיפה",
  ])("a customer's own words stay whole: %s", (text) => {
    expect(stripQuotedReply(text)).toBe(text);
  });

  it("their last line stays, also when it sits right above the quote and has a date in it", () => {
    const header = "On 24 Dec 2026, at 12:10, BABITO <a@b.co> wrote:";
    expect(stripQuotedReply(`תודה רבה\n${header}\n${NOTICE}`)).toBe("תודה רבה");
    expect(stripQuotedReply(`הזמנתי ב-17.11.2026 בשעה 12:30\n${header}\n${NOTICE}`)).toBe("הזמנתי ב-17.11.2026 בשעה 12:30");
  });
});
