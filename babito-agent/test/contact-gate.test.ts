import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyContact, describeNumber, parseVerdict } from "../src/agent/contact-gate.js";
import { parseTestNumbers } from "../src/config.js";
import { callTool, CUSTOMER_PHONE, mediaWebhook, refuse, say, ScriptedLLM, textWebhook } from "./helpers/fakes.js";
import { createHarness, type Harness } from "./helpers/harness.js";

const SUPPLIER = "8613800000000";
const AGENCY = "972550000001";
const echo = (to: string, body: string, id = "wamid.phone1") => ({
  object: "whatsapp_business_account",
  entry: [{ id: "WABA", changes: [{ field: "smb_message_echoes", value: { metadata: { phone_number_id: "PNID" }, message_echoes: [{ from: "972000000000", to, id, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body } }] } }] }],
});

let h: Harness;
const start = async (env: Record<string, string> = {}) => {
  h = await createHarness({ ANSWER_CUSTOMERS_ONLY: "true", ...env });
};
beforeEach(() => start());
afterEach(async () => {
  vi.useRealTimers();
  h.processor.stopTimers();
  await h.db.close();
});
const inbound = () => h.q("select status, error from messages where direction = 'inbound' order by created_at");
const promptOf = (i: number) => (h.llm.requests[i]!.messages[0]!.content[0] as { text: string }).text;

describe("verdict parsing", () => {
  it("only an exact word opens the door; anything else is doubt", () => {
    expect(["customer", " Customer.", "not_customer", "unsure", "not customer", "customer or supplier", ""].map(parseVerdict)).toEqual([
      "customer", "customer", "not_customer", "unsure", "unsure", "unsure", "unsure",
    ]);
  });
  it("describes the number without exposing it", () => {
    expect(describeNumber("972501234567")).toBe("Israeli number");
    expect(describeNumber("970599000000")).toBe("foreign number, starts with +970");
    expect(describeNumber("psid:1")).toContain("social");
  });
  it("another shop answering the owner as its buyer: the model is told about the case and sees who asked first", async () => {
    const llm = new ScriptedLLM([say("not_customer")]);
    const history = [{ id: "0", direction: "outbound" as const, body: "Hello! Can I get more info on this?" }];
    const input = { handle: "970599000000", profileName: "Some Shop", hasOrders: false, history, pending: [{ id: "1", type: "text", body: "ايش حابب" }] };
    expect(await classifyContact(llm, "m", input)).toBe("not_customer");
    const req = llm.requests[0]!;
    expect(JSON.stringify(req.systemStatic)).toContain("another shop or trader that sells to the owner");
    expect((req.messages[0]!.content[0] as { text: string }).text).toContain("US: Hello! Can I get more info on this?");
  });
  it("a refusal or a cut-off answer is doubt", async () => {
    const input = { handle: AGENCY, profileName: null, hasOrders: null, history: [], pending: [{ id: "1", type: "text", body: "x" }] };
    expect(await classifyContact(new ScriptedLLM([refuse]), "m", input)).toBe("unsure");
  });
});

describe("shared number: the bot answers customers only (ANSWER_CUSTOMERS_ONLY)", () => {
  it("a shopper is answered and the message is marked read", async () => {
    h.llm.push(say("customer"), say("שלום!"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי, יש מנשא בשחור?", { id: "wamid.c1" }));
    expect(h.whatsapp.sent.map((m) => m.body)).toEqual(["שלום!"]);
    expect(h.whatsapp.reads).toContain("wamid.c1");
    expect(promptOf(0)).toContain("Orders in the store under this number: yes");
  });

  it("a creator agency: no reply, no read receipt, no alert, message kept", async () => {
    h.llm.push(say("not_customer"));
    await h.customerSays(textWebhook(AGENCY, "היי, אנחנו סוכנות של יוצרי תוכן, נשמח לשתף פעולה", { id: "wamid.a1" }));
    expect(h.whatsapp.sent).toHaveLength(0);
    expect(h.whatsapp.reads).toHaveLength(0);
    expect(h.notifier.waiting).toHaveLength(0);
    expect(h.notifier.notices).toHaveLength(0);
    expect(await inbound()).toEqual([{ status: "skipped", error: "not_a_customer" }]);
  });

  it("doubt: no reply and no read receipt, staff get an alert that says so; a clear question later is answered with the whole chat", async () => {
    h.llm.push(say("unsure"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי", { id: "wamid.u1" }));
    expect(h.whatsapp.sent).toHaveLength(0);
    expect(h.whatsapp.reads).toHaveLength(0);
    expect(h.notifier.waiting).toMatchObject([{ unsure: true, text: "היי" }]);
    h.llm.push(say("customer"), say("כן, במלאי."));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "המנשא במלאי?", { id: "wamid.u2" }));
    expect(promptOf(1)).toContain("CONTACT: היי");
    expect(h.whatsapp.sent.map((m) => m.body)).toEqual(["כן, במלאי."]);
  });

  it("a known customer's unclear follow-up is still answered; a clear business message is not", async () => {
    h.llm.push(say("customer"), say("שלום!"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "כמה עולה המנשא?"));
    h.llm.push(say("unsure"), say("בשמחה."));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "אוקיי"));
    expect(h.whatsapp.sent).toHaveLength(2);
    h.llm.push(say("not_customer"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "אני גם מוכר שירותי פרסום, מעניין אתכם?"));
    expect(h.whatsapp.sent).toHaveLength(2);
    h.llm.push(say("unsure"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "?"));
    expect(h.whatsapp.sent).toHaveLength(2);
  });

  it("a supplier the owner answers from the phone: the owner's words are used, and no 'customer waiting' alert", async () => {
    await h.customerSays(echo(SUPPLIER, "Hi, please send the stock list"));
    h.llm.push(say("not_customer"));
    await h.customerSays(textWebhook(SUPPLIER, "Ok, 200 pcs ready to ship"));
    expect(promptOf(0)).toContain("US: Hi, please send the stock list");
    expect(promptOf(0)).toContain("foreign number, starts with +861");
    expect(h.whatsapp.sent).toHaveLength(0);
    expect(h.notifier.waiting).toHaveLength(0);
  });

  it("asking for a person, a file, or a chat full of messages gets no automatic text from an unrecognised contact", async () => {
    h.llm.push(say("unsure"));
    await h.customerSays(textWebhook(AGENCY, "אפשר לדבר עם נציג?"));
    h.llm.push(say("unsure"));
    await h.customerSays(mediaWebhook(AGENCY, "image"));
    expect(promptOf(1)).toContain("[image without text]");
    await h.q("insert into messages (conversation_id, customer_id, direction, author, body, status) select conversation_id, customer_id, 'inbound', 'customer', 'x', 'skipped' from messages, generate_series(1, 30) limit 30");
    await h.customerSays(textWebhook(AGENCY, "עוד אחת"));
    expect(h.llm.requests).toHaveLength(2); // over the rate limit: silent, without paying for another check
    expect(h.whatsapp.sent).toHaveLength(0);
  });

  it("the check fails (model down): silence and an alert, except for an emergency", async () => {
    const down = () => { throw new Error("overloaded"); };
    h.llm.push(down);
    await h.customerSays(textWebhook(AGENCY, "איפה ההזמנה שלי?"));
    expect(h.whatsapp.sent).toHaveLength(0);
    expect(h.notifier.waiting).toMatchObject([{ unsure: true }]);
    h.llm.push(down, say("התקשרו למד\"א 101 עכשיו."));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "התינוק נחנק!!"));
    expect(h.whatsapp.sent).toHaveLength(1);
  });

  it("the verdict survives the agent's own context update", async () => {
    h.llm.push(say("customer"), callTool("search_products", { query: "carrier" }), say("הנה."));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "יש מנשא?"));
    expect((await h.q("select context from conversations"))[0].context.contact_gate.verdict).toBe("customer");
  });

  it("after hours: a supplier gets no acknowledgment; a customer gets it, and is judged once for the same message", async () => {
    await h.db.close();
    await start({ REPLY_ONLY_IN_BUSINESS_HOURS: "true" });
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-14T20:00:00Z") }); // Wed 23:00
    h.llm.push(say("not_customer"));
    await h.customerSays(textWebhook(SUPPLIER, "Your goods are packed"));
    expect(h.whatsapp.sent).toHaveLength(0);
    expect(h.llm.requests).toHaveLength(1);
    expect((await inbound())[0].status).toBe("skipped");
    h.llm.push(say("customer"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "איפה ההזמנה שלי?"));
    expect(h.whatsapp.sent).toHaveLength(1);
    vi.setSystemTime(new Date("2026-10-15T07:30:00Z"));
    h.llm.push(say("בודקים."));
    await h.processor.sweep();
    await h.processor.drain();
    expect(h.llm.requests).toHaveLength(3);
    expect(h.whatsapp.sent.at(-1)!.body).toBe("בודקים.");
  });
});

describe("WhatsApp test mode (WHATSAPP_TEST_NUMBERS)", () => {
  it("empty means live; a value without digits lets nobody in", () => {
    expect(parseTestNumbers(" ")).toBeNull();
    expect(parseTestNumbers("+972 50-123-4567, 970599000000")).toEqual(["972501234567", "970599000000"]);
    expect(parseTestNumbers("none")).toEqual([]);
  });

  it("only the test number reaches the bot; a real customer's chat and the owner's own replies leave no trace", async () => {
    h.processor.stopTimers();
    await h.db.close();
    await start({ WHATSAPP_TEST_NUMBERS: `+${CUSTOMER_PHONE}` });
    await h.customerSays(textWebhook("972520000009", "כמה עולה המנשא?", { id: "wamid.real1" }));
    await h.post(echo("972520000009", "היי, 299"));
    expect(h.llm.requests).toHaveLength(0);
    expect(h.whatsapp.sent).toHaveLength(0);
    expect(h.whatsapp.reads).toHaveLength(0);
    expect(h.notifier.waiting).toHaveLength(0);
    expect(await h.q("select id from messages")).toHaveLength(0);
    expect(await h.q("select id from customers")).toHaveLength(0);

    h.llm.push(say("customer"), say("שלום!"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "כמה עולה המנשא?", { id: "wamid.test1" }));
    expect(h.whatsapp.sent.map((m) => m.body)).toEqual(["שלום!"]);
    await h.post(echo(CUSTOMER_PHONE, "אני עונה"));
    expect((await h.q("select mode from conversations"))[0].mode).toBe("human");
  });
});
