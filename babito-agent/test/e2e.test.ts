import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { repo } from "../src/db/repo.js";
import { WhatsAppApiError } from "../src/whatsapp/client.js";
import { callTool, CHOKING_ID, CUSTOMER_PHONE, lastToolResults, mediaWebhook, refuse, say, socialWebhook, statusWebhook, textWebhook } from "./helpers/fakes.js";
import { createHarness, type Harness } from "./helpers/harness.js";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  h.processor.stopTimers();
  await h.db.close();
});

const lastSent = () => h.whatsapp.sent[h.whatsapp.sent.length - 1];

describe("webhook security & robustness", () => {
  it("answers Meta's verification handshake", async () => {
    const ok = await h.app.request("/webhook?hub.mode=subscribe&hub.verify_token=verify-token-123&hub.challenge=42");
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("42");
    const bad = await h.app.request("/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42");
    expect(bad.status).toBe(403);
  });

  it("rejects unsigned or badly signed webhooks without storing anything", async () => {
    expect((await h.post(textWebhook(CUSTOMER_PHONE, "hi"), { signature: null })).status).toBe(401);
    expect((await h.post(textWebhook(CUSTOMER_PHONE, "hi"), { signature: "sha256=deadbeef" })).status).toBe(401);
    expect(await h.q("select * from messages")).toHaveLength(0);
  });

  it("rejects oversized webhook bodies with 413 without reading them whole", async () => {
    expect((await h.post(JSON.stringify({ pad: "x".repeat(1_000_001) }))).status).toBe(413);
    // No Content-Length: a 10 MB stream is cut off shortly after the 1 MB limit.
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(120);
    const stream = new ReadableStream({
      pull(ctl) {
        if (pulled >= 10_000_000) return ctl.close();
        pulled += chunk.length;
        ctl.enqueue(chunk);
      },
    });
    const res = await h.app.request("/webhook", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThan(2_000_000);
    expect(await h.q("select * from messages")).toHaveLength(0);
  });

  it("handles malformed payloads without crashing", async () => {
    expect((await h.post("{not json")).status).toBe(400);
    expect((await h.post({ object: "whatsapp_business_account", entry: "nope" })).status).toBe(200);
    expect((await h.post({ random: true })).status).toBe(200);
    expect(await h.q("select * from messages")).toHaveLength(0);
  });

  it("processes a duplicated webhook delivery exactly once", async () => {
    h.llm.push(say("أهلا! كيف بقدر أساعدك؟"));
    const payload = textWebhook(CUSTOMER_PHONE, "مرحبا", { id: "wamid.DUP" });
    await h.post(payload);
    await h.post(payload); // Meta retry
    await h.processor.drain();
    await h.customerSays(payload); // and once more after processing
    expect(await h.q("select * from messages where direction = 'inbound'")).toHaveLength(1);
    expect(h.whatsapp.sent).toHaveLength(1);
    expect(h.llm.requests).toHaveLength(1);
  });

  it("batches a burst of short messages into one AI run", async () => {
    h.llm.push(say("أكيد، عنا جهاز 👍"));
    await h.post(textWebhook(CUSTOMER_PHONE, "مرحبا"));
    await h.post(textWebhook(CUSTOMER_PHONE, "عندكم"));
    await h.post(textWebhook(CUSTOMER_PHONE, "جهاز منع الاختناق؟"));
    await h.processor.drain();
    expect(h.llm.requests).toHaveLength(1);
    const userText = (h.llm.requests[0]!.messages.at(-1)!.content[0] as any).text as string;
    expect(userText).toBe("مرحبا\nعندكم\nجهاز منع الاختناق؟");
    expect(h.whatsapp.sent).toHaveLength(1);
  });

  it("applies delivery statuses forward-only", async () => {
    h.llm.push(say("שלום!"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי"));
    const id = lastSent()!.id;
    await h.post(statusWebhook(id, "read"));
    await h.post(statusWebhook(id, "delivered")); // late, out of order
    const [row] = await h.q("select status from messages where wa_message_id = $1", [id]);
    expect(row.status).toBe("read");
  });
});

describe("conversations", () => {
  it("Arabic product question: searches Shopify and replies in Arabic with live data", async () => {
    h.llm.push(
      callTool("search_products", { query: "מכשיר חנק anti choking" }),
      (req) => {
        const [res] = lastToolResults(req);
        expect(res!.content.results[0].product_id).toBe(CHOKING_ID);
        return say(`أكيد! عنا جهاز إنقاذ من الاختناق للأطفال والكبار، سعره ${res!.content.results[0].price_from} شيكل 👍\n${res!.content.results[0].url}`)(req);
      },
    );
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "عندكم جهاز منع الاختناق؟"));
    expect(lastSent()!.body).toContain("299.99 شيكل");
    expect(h.llm.requests[0]!.systemDynamic).toContain("REPLY LANGUAGE: Arabic");
    const [conv] = await h.q("select language, context from conversations");
    expect(conv.language).toBe("ar");
    expect(conv.context.recent_products[0].id).toBe(CHOKING_ID);
    const tools = await h.q("select tool_name, success from tool_calls");
    expect(tools).toEqual([{ tool_name: "search_products", success: true }]);
  });

  it("price follow-up ('بكم؟') resolves the product from conversation context", async () => {
    h.llm.push(callTool("search_products", { query: "מכשיר חנק" }), say("عنا جهاز إنقاذ من الاختناق 👍 بدك تفاصيل؟"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "عندكم جهاز منع الاختناق؟"));

    h.llm.push(
      (req) => {
        // The model is told which product was discussed, with its id.
        expect(req.systemDynamic).toContain(CHOKING_ID);
        return callTool("get_product", { product_id: CHOKING_ID })(req);
      },
      (req) => {
        const [res] = lastToolResults(req);
        const one = res!.content.variants.find((v: any) => v.title === "יחידה");
        return say(`الجهاز الواحد بـ ${one.price} شيكل، والزوج بـ 499.99 شيكل`)(req);
      },
    );
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "بكم؟"));
    expect(lastSent()!.body).toBe("الجهاز الواحد بـ 299.99 شيكل، والزوج بـ 499.99 شيكل");
    // History carried the earlier turn.
    const msgs = h.llm.requests[2]!.messages.map((m) => m.role);
    expect(msgs.slice(0, 3)).toEqual(["user", "assistant", "user"]);
  });

  it("Hebrew stock question: reports availability without quantities", async () => {
    h.llm.push(callTool("get_product", { product_id: CHOKING_ID }), (req) => {
      const [res] = lastToolResults(req);
      expect(res!.content.variants.every((v: any) => !("quantity" in v))).toBe(true);
      expect(res!.content.variants.find((v: any) => v.title === "3 יחידות").available).toBe(false);
      return say("יחידה אחת וזוג זמינים במלאי, המארז של 3 כרגע לא זמין.")(req);
    });
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "יש במלאי את המכשיר נגד חנק?"));
    expect(h.llm.requests[0]!.systemDynamic).toContain("REPLY LANGUAGE: Hebrew");
    expect(lastSent()!.body).toContain("זמינים");
  });

  it("mixed Arabic/Hebrew message is answered in the dominant language", async () => {
    h.llm.push(callTool("get_my_orders", {}), say("طلبك #1001 انبعت 👍"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "وين طلبي אחי"));
    expect(h.llm.requests[0]!.systemDynamic).toContain("REPLY LANGUAGE: Arabic");
  });

  it("order tracking: finds orders by the verified WhatsApp number", async () => {
    h.llm.push(callTool("get_my_orders", {}), (req) => {
      const [res] = lastToolResults(req);
      expect(res!.content.found).toBe(true);
      const o = res!.content.orders[0];
      expect(o.order_number).toBe("#1001");
      expect(o.tracking[0].number).toBe("RR123456789IL");
      // Live tracking reaches the model as a stage + date only; carrier names and contact data never do.
      expect(o.live_tracking).toEqual({ stage: "final_leg", last_update: "2026-09-26" });
      expect(JSON.stringify(res!.content)).not.toContain("Israel Post");
      expect(JSON.stringify(res!.content)).not.toContain("mom@example.com");
      expect(JSON.stringify(res!.content)).not.toContain("123-4567");
      return say(`طلبك ${o.order_number} بالمرحلة الأخيرة من التوصيل، رقم التتبع ${o.tracking[0].number}`)(req);
    });
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "وين طلبي؟"));
    expect(lastSent()!.body).toContain("RR123456789IL");
    const [conv] = await h.q("select context from conversations");
    expect(conv.context.verified_orders).toContain("#1001");
  });

  it("unknown order number: says not found, no data", async () => {
    h.llm.push(callTool("get_order_status", { order_number: "9999" }), (req) => {
      const [res] = lastToolResults(req);
      expect(res!.content.found).toBe(false);
      return say("ما لقيت طلب بهالرقم، ممكن تتأكد من الرقم؟")(req);
    });
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "طلب رقم 9999"));
    expect(lastSent()!.body).toContain("ما لقيت");
  });

  it("someone else's order: requires email, never leaks details, then verifies with correct email", async () => {
    h.llm.push(callTool("get_order_status", { order_number: "#2002" }), (req) => {
      const [res] = lastToolResults(req);
      expect(res!.content).toMatchObject({ found: true, verified: false });
      expect(res!.content.order).toBeUndefined();
      return say("עשיתי בדיקה — מה המייל שאיתו ביצעת את ההזמנה?")(req);
    });
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "מה הסטטוס של הזמנה 2002?"));

    h.llm.push(callTool("get_order_status", { order_number: "#2002", email: "wrong@example.com" }), (req) => {
      expect(lastToolResults(req)[0]!.content.verified).toBe(false);
      return say("המייל לא תואם להזמנה.")(req);
    });
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "wrong@example.com"));

    h.llm.push(callTool("get_order_status", { order_number: "#2002", email: "Other@Example.com" }), (req) => {
      const r = lastToolResults(req)[0]!.content;
      expect(r.verified).toBe(true);
      expect(r.order.stage).toBe("processing");
      return say("ההזמנה בטיפול ועוד לא נשלחה.")(req);
    });
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "Other@Example.com"));
    expect(lastSent()!.body).toBe("ההזמנה בטיפול ועוד לא נשלחה.");
  });

  it("brute-force protection on order verification", async () => {
    for (let i = 0; i < 5; i++) {
      h.llm.push(callTool("get_order_status", { order_number: `#${3000 + i}` }), say("לא נמצא"));
      await h.customerSays(textWebhook(CUSTOMER_PHONE, `הזמנה ${3000 + i}`));
    }
    h.llm.push(callTool("get_order_status", { order_number: "#2002", email: "other@example.com" }), (req) => {
      expect(lastToolResults(req)[0]!.content).toMatchObject({ verified: false, blocked: true });
      return say("אעביר לנציג")(req);
    });
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "הזמנה 2002 other@example.com"));
  });

  it("address change: forwards to staff (high priority when unshipped) and stops the AI", async () => {
    h.shopify.orders[0] = { ...h.shopify.orders[0]!, stage: "processing", fulfillmentStatus: "UNFULFILLED", tracking: [] };
    h.llm.push(
      callTool("request_order_change", { order_number: "#1001", change_type: "address", details: "بدي أغير العنوان لشارع هرتسل 5 حيفا" }),
      (req) => {
        const r = lastToolResults(req)[0]!.content;
        expect(r).toMatchObject({ submitted: true, already_shipped: false });
        return say("حولت طلبك للفريق وراح يأكدولك هون 🙏")(req);
      },
    );
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "بدي أغير العنوان لطلب 1001"));
    const [handoff] = await h.q("select * from handoffs");
    expect(handoff).toMatchObject({ kind: "order_change", reason: "order_change", priority: "high", order_name: "#1001", change_type: "address" });
    const [conv] = await h.q("select mode from conversations");
    expect(conv.mode).toBe("human");
    expect(h.notifier.notices).toHaveLength(1);

    // AI stays silent while a human owns the chat.
    const before = h.llm.requests.length;
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "وينكم؟"));
    expect(h.llm.requests.length).toBe(before);
    const [last] = await h.q("select status from messages where direction='inbound' order by created_at desc limit 1");
    expect(last.status).toBe("skipped");
  });

  it("customer asks for a human: instant handoff without calling the LLM", async () => {
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "بدي احكي مع موظف"));
    expect(h.llm.requests).toHaveLength(0);
    expect(lastSent()!.body).toContain("الفريق");
    const [conv] = await h.q("select mode from conversations");
    expect(conv.mode).toBe("human");
    expect((await h.q("select reason from handoffs"))[0].reason).toBe("customer_request");
  });

  it("staff reply from the dashboard keeps human mode; release returns the chat to AI", async () => {
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "נציג בבקשה"));
    const [conv] = await h.q("select id from conversations");
    const auth = { Authorization: `Basic ${Buffer.from("admin:admin-password-123").toString("base64")}`, Origin: "http://localhost", Host: "localhost" };
    const reply = await h.app.request(`http://localhost/admin/conversations/${conv.id}/reply`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/x-www-form-urlencoded" },
      body: "body=%D7%94%D7%99%D7%99",
    });
    expect(reply.status).toBe(302);
    expect(lastSent()!.body).toBe("היי");
    const release = await h.app.request(`http://localhost/admin/conversations/${conv.id}/release`, { method: "POST", headers: auth });
    expect(release.status).toBe(302);
    expect((await h.q("select mode from conversations"))[0].mode).toBe("ai");
    expect((await h.q("select status from handoffs"))[0].status).toBe("resolved");

    h.llm.push(say("במה אפשר לעזור?"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "תודה"));
    expect(lastSent()!.body).toBe("במה אפשר לעזור?");
  });

  it("admin requires auth and blocks cross-origin POSTs", async () => {
    expect((await h.app.request("/admin")).status).toBe(401);
    const auth = { Authorization: `Basic ${Buffer.from("admin:admin-password-123").toString("base64")}` };
    expect((await h.app.request("http://localhost/admin", { headers: auth })).status).toBe(200);
    const csrf = await h.app.request("http://localhost/admin/kb/reload", { method: "POST", headers: { ...auth, Origin: "https://evil.example", Host: "localhost" } });
    expect(csrf.status).toBe(403);
  });

  it("Shopify unavailable: tool fails, model is told, reply stays honest, failure is logged", async () => {
    h.shopify.down = true;
    h.llm.push(callTool("search_products", { query: "כיסא האכלה" }), (req) => {
      const [res] = lastToolResults(req);
      expect(res!.isError).toBe(true);
      expect(res!.content.error).toBe("store_system_unavailable");
      return say("ما بقدر أفحص هلأ للأسف، بدك أحولك لحدا من الفريق؟")(req);
    });
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "عندكم كرسي أكل للأطفال؟"));
    expect(lastSent()!.body).toContain("ما بقدر أفحص");
    const [tc] = await h.q("select success, error from tool_calls");
    expect(tc.success).toBe(false);
    expect(tc.error).toContain("Shopify");
  });

  it("invalid tool input is rejected by validation, not executed", async () => {
    h.llm.push(callTool("get_product", { product_id: "'; drop table customers; --" }), (req) => {
      expect(lastToolResults(req)[0]!.content.error).toBe("invalid_input");
      return say("ممكن توضحلي أي منتج؟")(req);
    });
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "بدي هاد"));
    expect(h.shopify.calls).not.toContain("getProduct");
  });

  it("hallucinated price: guardrail forces a tool call and the corrected reply is sent", async () => {
    h.llm.push(
      say("الجهاز سعره 150 شيكل بس!"), // invented price, no tool called
      (req) => {
        expect((req.messages.at(-1)!.content[0] as any).text).toContain("automatic check");
        return callTool("get_product", { product_id: CHOKING_ID })(req);
      },
      say("الجهاز سعره 299.99 شيكل"),
    );
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "قديش سعر جهاز الاختناق؟"));
    expect(h.whatsapp.sent.map((s) => s.body)).toEqual(["الجهاز سعره 299.99 شيكل"]);
    const [run] = await h.q("select guardrail_flags, status from agent_runs");
    expect(run.guardrail_flags).toContain("ungrounded_price:150");
    expect(run.status).toBe("succeeded");
  });

  it("repeated hallucination: fails closed with a handoff instead of sending a wrong price", async () => {
    h.llm.push(say("سعره 150 شيكل"), say("سعره 140 شيكل"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "قديش سعره؟"));
    expect(h.whatsapp.sent).toHaveLength(1);
    expect(h.whatsapp.sent[0]!.body).not.toMatch(/1[45]0/);
    expect((await h.q("select mode from conversations"))[0].mode).toBe("human");
    expect((await h.q("select reason from handoffs"))[0].reason).toBe("processing_error");
  });

  it("model refusal is handed to a human", async () => {
    h.llm.push(refuse);
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "..."));
    expect((await h.q("select reason from handoffs"))[0].reason).toBe("sensitive");
    expect(h.whatsapp.sent).toHaveLength(1);
  });

  it("LLM outage: customer gets the fallback message and a human is notified", async () => {
    // No scripted steps -> the provider throws.
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "مرحبا"));
    expect(h.whatsapp.sent).toHaveLength(1);
    expect(h.notifier.notices).toHaveLength(1);
    const [run] = await h.q("select status, error from agent_runs");
    expect(run.status).toBe("failed");
    expect(h.notifier.alerts.map((a) => a.kind)).toEqual(["AI could not answer"]);
  });

  it("staff take over while the model is thinking: the AI reply is not sent on top of theirs", async () => {
    h.llm.push(async () => {
      const [conv] = await h.q("select id from conversations");
      await h.q("update conversations set mode = 'human', human_since = now(), human_last_activity_at = now() where id = $1", [conv.id]);
      return { content: [{ type: "text", text: "תשובה מאוחרת של הבוט" }], stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 }, model: "fake" };
    });
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "יש לכם מוצץ?"));
    expect(h.whatsapp.sent).toHaveLength(0);
    const [inbound] = await h.q("select status, error from messages where direction='inbound'");
    expect(inbound).toMatchObject({ status: "skipped", error: "staff_took_over" });
  });

  it("WhatsApp API failure: reply is stored as failed and the sweeper resends it", async () => {
    h.whatsapp.failNext = 1;
    h.llm.push(say("שלום! איך אפשר לעזור?"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי"));
    expect(h.whatsapp.sent).toHaveLength(0);
    let [out] = await h.q("select status, attempts from messages where direction='outbound'");
    expect(out).toMatchObject({ status: "failed", attempts: 1 });

    await h.processor.sweep();
    expect(h.whatsapp.sent.map((s) => s.body)).toEqual(["שלום! איך אפשר לעזור?"]);
    [out] = await h.q("select status from messages where direction='outbound'");
    expect(out.status).toBe("sent");
  });

  it("WhatsApp errors a resend cannot fix (131047 outside the 24h window) are not retried by the sweeper", async () => {
    h.whatsapp.failNext = 1;
    h.whatsapp.failWith = () => new WhatsAppApiError("WhatsApp API 400 (code 131047): Re-engagement message", 400, 131047);
    h.llm.push(say("שלום! איך אפשר לעזור?"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי"));
    await h.processor.sweep();
    expect(h.whatsapp.sent).toHaveLength(0);
    const [out] = await h.q("select status, error from messages where direction='outbound'");
    expect(out.status).toBe("failed");
    expect(out.error).toContain("131047");
  });

  it("typing indicator only when the AI is going to answer, not in human mode", async () => {
    h.llm.push(say("שלום!"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי", { id: "wamid.ai" }));
    expect(h.whatsapp.typing).toEqual(["wamid.ai"]);

    const [conv] = await h.q("select id from conversations");
    await h.q("update conversations set mode = 'human', human_since = now(), human_last_activity_at = now() where id = $1", [conv.id]);
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "יש מישהו?", { id: "wamid.human" }));
    expect(h.whatsapp.reads).toContain("wamid.human"); // plain read receipt
    expect(h.whatsapp.typing).toEqual(["wamid.ai"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(h.notifier.waiting).toEqual([{ conversationId: conv.id, customerWaId: CUSTOMER_PHONE, customerName: expect.anything(), text: "יש מישהו?" }]);
  });

  it("voice note: polite text-only reply, no LLM cost", async () => {
    await h.customerSays(mediaWebhook(CUSTOMER_PHONE, "audio"));
    expect(h.llm.requests).toHaveLength(0);
    expect(h.whatsapp.sent).toHaveLength(1);
  });

  it("photo without text: asks what it's about (staff can open it in the dashboard), no LLM cost", async () => {
    await h.customerSays(mediaWebhook(CUSTOMER_PHONE, "image"));
    expect(h.llm.requests).toHaveLength(0);
    expect(lastSent()!.body).toContain("מספר ההזמנה");
  });

  it("dashboard shows customer photos safely, fetched from WhatsApp on demand", async () => {
    await h.customerSays(mediaWebhook(CUSTOMER_PHONE, "image"));
    const [msg] = await h.q("select id from messages where direction='inbound'");
    const auth = { Authorization: `Basic ${Buffer.from("admin:admin-password-123").toString("base64")}` };
    expect((await h.app.request(`http://localhost/admin/media/${msg.id}`)).status).toBe(401);
    const res = await h.app.request(`http://localhost/admin/media/${msg.id}`, { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(h.whatsapp.downloaded).toEqual(["MEDIA1"]);
    // A file type that could run script in the browser is only offered as a download.
    h.whatsapp.media = { contentType: "text/html", data: new TextEncoder().encode("<script>alert(1)</script>").buffer as ArrayBuffer };
    const risky = await h.app.request(`http://localhost/admin/media/${msg.id}`, { headers: auth });
    expect(risky.headers.get("content-type")).toBe("application/octet-stream");
    expect(risky.headers.get("content-disposition")).toBe("attachment");
    const [conv] = await h.q("select id from conversations");
    expect(await (await h.app.request(`http://localhost/admin/conversations/${conv.id}`, { headers: auth })).text()).toContain(`/admin/media/${msg.id}`);
  });

  it("knowledge questions use get_knowledge (live Shopify policy)", async () => {
    h.llm.push(callTool("get_knowledge", { keys: ["policy.shipping"] }), (req) => {
      const r = lastToolResults(req)[0]!.content;
      expect(r.items[0].content).toContain("7-14");
      return say("המשלוח לוקח בדרך כלל 7-14 ימי עסקים.")(req);
    });
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "תוך כמה זמן מגיע?"));
    expect(h.llm.requests[0]!.systemStatic).toContain("policy.shipping");
    expect(h.llm.requests[0]!.systemStatic).not.toContain("7-14"); // facts are fetched, not baked into the prompt
  });

  it("customer memory: safe facts saved, sensitive ones refused", async () => {
    h.llm.push(
      callTool("remember_customer_fact", { key: "child_age", value: "8 months" }),
      callTool("remember_customer_fact", { key: "notes", value: "card 4580123412341234" }),
      say("מעולה!"),
    );
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "הבן שלי בן 8 חודשים"));
    const mem = await h.q("select key, value from customer_memories");
    expect(mem).toEqual([{ key: "child_age", value: "8 months" }]);

    h.llm.push((req) => {
      expect(req.systemDynamic).toContain("child_age=8 months");
      return say("היי שוב!")(req);
    });
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי"));
  });

  it("rate limiting stops the bot from being abused", async () => {
    const hh = await createHarness({ RATE_LIMIT_PER_10_MIN: "3" });
    try {
      for (let i = 0; i < 3; i++) hh.llm.push(say(`ok ${i}`));
      for (let i = 0; i < 5; i++) await hh.customerSays(textWebhook(CUSTOMER_PHONE, `msg ${i}`));
      expect(hh.llm.requests.length).toBe(3);
      expect((await hh.q("select count(*)::int as n from messages where status = 'skipped'"))[0].n).toBeGreaterThan(0);
    } finally {
      hh.processor.stopTimers();
      await hh.db.close();
    }
  });

  it("bot master switch off: messages are stored but not answered", async () => {
    await h.db.query(`update settings set value = 'false' where key = 'bot_enabled'`);
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי"));
    expect(h.whatsapp.sent).toHaveLength(0);
    expect((await h.q("select status from messages"))[0].status).toBe("skipped");
  });

  it("crash recovery: stuck messages are picked up by the sweeper", async () => {
    await h.processor.ingest([{ waMessageId: "wamid.stuck", from: CUSTOMER_PHONE, profileName: null, timestamp: null, type: "text", text: "היי", media: null, phoneNumberId: "PNID" }]);
    h.processor.stopTimers(); // simulate the process dying before the debounce fired
    await h.db.query(`update messages set created_at = now() - interval '1 minute'`);
    h.llm.push(say("שלום!"));
    await h.processor.sweep();
    await h.processor.drain();
    expect(lastSent()!.body).toBe("שלום!");
  });
});

describe("privacy & retention", () => {
  const auth = { Authorization: `Basic ${Buffer.from("admin:admin-password-123").toString("base64")}`, Origin: "http://localhost", Host: "localhost" };

  it("forget customer scrubs the order email and customer texts from tool calls, AI runs and handoffs", async () => {
    h.llm.push(callTool("get_order_status", { order_number: "#2002", email: "other@example.com" }), say("ההזמנה בטיפול ועוד לא נשלחה."));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "הזמנה 2002 other@example.com"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "נציג בבקשה")); // handoff summary quotes the customer
    expect(JSON.stringify(await h.q("select input from tool_calls"))).toContain("other@example.com");

    const [customer] = await h.q("select id from customers");
    const res = await h.app.request(`http://localhost/admin/customers/${customer.id}/forget`, { method: "POST", headers: auth });
    expect(res.status).toBe(302);
    expect(await h.q("select input, output from tool_calls")).toEqual([{ input: null, output: null }]);
    expect(await h.q("select reply_text from agent_runs")).toEqual([{ reply_text: null }]);
    expect(await h.q("select summary from handoffs")).toEqual([{ summary: null }]);
    for (const table of ["messages", "tool_calls", "agent_runs", "handoffs", "conversations", "customers"]) {
      const dump = JSON.stringify(await h.q(`select * from ${table}`));
      expect(dump, table).not.toContain("other@example.com");
      expect(dump, table).not.toContain("נציג בבקשה");
    }
  });

  it("retention purge resolves the open handoffs of the stale conversations it closes", async () => {
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "بدي احكي مع موظف"));
    await h.q("update conversations set last_message_at = now() - interval '31 days'");
    await h.customerSays(textWebhook("972529999999", "بدي احكي مع موظف")); // recent: must stay open

    const res = await h.app.request("/cron/maintenance", { method: "POST", headers: { Authorization: "Bearer cron-secret" } });
    expect(res.status).toBe(200);
    const rows = await h.q(
      `select c.status as conv, h.status as handoff, h.claimed_by from handoffs h join conversations c on c.id = h.conversation_id join customers cu on cu.id = c.customer_id order by cu.wa_id`,
    );
    expect(rows).toEqual([
      { conv: "closed", handoff: "resolved", claimed_by: "system:retention" }, // CUSTOMER_PHONE, stale
      { conv: "open", handoff: "open", claimed_by: null },
    ]);
  });
});

describe("pipeline reliability", () => {
  /** Let the sweeper see the queued messages (it skips ones younger than 10s), then run it. */
  async function sweepNow() {
    await h.db.query(`update messages set created_at = now() - interval '1 minute' where direction = 'inbound'`);
    await h.processor.sweep();
    await h.processor.drain();
  }

  it("leases are owner-aware: a worker cannot extend or clear another worker's lease", async () => {
    await h.processor.ingest([{ waMessageId: "wamid.lease", from: CUSTOMER_PHONE, profileName: null, timestamp: null, type: "text", text: "היי", media: null, phoneNumberId: "PNID" }]);
    h.processor.stopTimers();
    const [conv] = await h.q("select id from conversations");
    const [a, b] = [randomUUID(), randomUUID()];
    expect(await repo.claimConversation(h.db, conv.id, a, 300)).toBe(true);
    expect(await repo.claimConversation(h.db, conv.id, b, 300)).toBe(false);
    expect(await repo.extendLease(h.db, conv.id, b, 300)).toBe(false);
    await repo.releaseConversation(h.db, conv.id, b);
    expect((await h.q("select processing_owner from conversations"))[0].processing_owner).toBe(a);
    await repo.releaseConversation(h.db, conv.id, a);
    expect(await repo.claimConversation(h.db, conv.id, b, 300)).toBe(true);
  });

  it("a run longer than the lease renews it, so a second worker cannot take the conversation", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    h.llm.push(async (req) => {
      const [conv] = await h.q("select id, processing_owner from conversations");
      // Simulate a long run: the lease is about to lapse when the renewal timer fires.
      await h.q("update conversations set processing_until = now() - interval '1 second' where id = $1", [conv.id]);
      vi.advanceTimersByTime(60_000);
      for (let i = 0; i < 50 && !(await h.q("select processing_until > now() as held from conversations"))[0].held; i++) await new Promise((r) => setTimeout(r, 10));
      await h.processor.processConversation(conv.id); // another worker
      expect((await h.q("select processing_owner from conversations"))[0].processing_owner).toBe(conv.processing_owner);
      return say("שלום!")(req);
    });
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי"));
    expect(h.llm.requests).toHaveLength(1);
    expect(h.whatsapp.sent.map((s) => s.body)).toEqual(["שלום!"]); // in-step expectations held (a failure there means the fallback)
    expect((await h.q("select processing_until, processing_owner from conversations"))[0]).toEqual({ processing_until: null, processing_owner: null });
  });

  it("a batch that throws goes straight back to the queue and the sweeper retries it", async () => {
    vi.spyOn(repo, "finishRun").mockRejectedValueOnce(new Error("db blip"));
    h.llm.push(say("ניסיון ראשון"), say("שלום!"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי"));
    expect(h.whatsapp.sent).toHaveLength(0);
    expect((await h.q("select status, attempts from messages where direction='inbound'"))[0]).toEqual({ status: "received", attempts: 1 });
    expect((await h.q("select status from agent_runs"))[0].status).toBe("failed"); // not left 'running'
    expect((await h.q("select processing_until from conversations"))[0].processing_until).toBeNull();

    await sweepNow();
    expect(h.whatsapp.sent.map((s) => s.body)).toEqual(["שלום!"]);
    expect((await h.q("select status, attempts from messages where direction='inbound'"))[0]).toEqual({ status: "processed", attempts: 2 });
  });

  it("after MAX_PROCESS_ATTEMPTS failures the customer gets the handoff text and staff get the chat", async () => {
    vi.spyOn(repo, "finishRun").mockRejectedValue(new Error("db blip"));
    h.llm.push(say("a"), say("b"), say("c"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "مرحبا"));
    await sweepNow();
    await sweepNow();
    expect((await h.q("select status, attempts, error from messages where direction='inbound'"))[0]).toEqual({ status: "failed", attempts: 3, error: "max attempts exceeded" });
    expect(h.whatsapp.sent).toHaveLength(1);
    expect(h.whatsapp.sent[0]!.body).toContain("الفريق"); // Arabic handoff text
    expect(await h.q("select status from agent_runs")).toEqual([{ status: "failed" }, { status: "failed" }, { status: "failed" }]);
    expect((await h.q("select reason from handoffs"))[0].reason).toBe("processing_error");
    expect((await h.q("select mode from conversations"))[0].mode).toBe("human");
    expect(h.notifier.notices).toHaveLength(1);

    await sweepNow(); // nothing left to retry or announce
    expect(h.whatsapp.sent).toHaveLength(1);
  });

  it("messages whose worker died on every attempt are handed off by the sweeper, not dropped", async () => {
    await h.processor.ingest([{ waMessageId: "wamid.dead", from: CUSTOMER_PHONE, profileName: null, timestamp: null, type: "text", text: "היי", media: null, phoneNumberId: "PNID" }]);
    h.processor.stopTimers();
    await h.db.query(`update messages set attempts = 3`); // three claims, each worker crashed
    await sweepNow();
    expect((await h.q("select status from messages where direction='inbound'"))[0].status).toBe("failed");
    expect(h.whatsapp.sent).toHaveLength(1);
    expect((await h.q("select reason from handoffs"))[0].reason).toBe("processing_error");
    expect(h.llm.requests).toHaveLength(0);
  });

  it("shutdown re-queues runs that outlive the drain and releases their leases", async () => {
    h.llm.push(async (req) => {
      await h.processor.releaseLeases(); // shutdown gave up waiting for this run
      expect((await h.q("select status from messages where direction='inbound'"))[0].status).toBe("received");
      expect((await h.q("select processing_until, processing_owner from conversations"))[0]).toEqual({ processing_until: null, processing_owner: null });
      return say("שלום!")(req);
    });
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי"));
    expect(lastSent()!.body).toBe("שלום!"); // in-step expectations held
  });
});

describe("admin: connect a WhatsApp Business app number (Embedded Signup)", () => {
  const auth = { Authorization: `Basic ${Buffer.from("admin:admin-password-123").toString("base64")}`, Origin: "http://localhost", Host: "localhost" };
  const complete = (body: unknown, headers: Record<string, string> = auth) =>
    h.app.request("http://localhost/admin/whatsapp-connect/complete", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });

  async function configured() {
    await h.db.close();
    h.processor.stopTimers();
    h = await createHarness({ META_APP_ID: "111222333", WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID: "987654321", WHATSAPP_GRAPH_VERSION: "v25.0" });
  }

  it("page needs auth, explains when unconfigured, and carries the Embedded Signup settings when configured", async () => {
    expect((await h.app.request("http://localhost/admin/whatsapp-connect")).status).toBe(401);
    expect(await (await h.app.request("http://localhost/admin/whatsapp-connect", { headers: auth })).text()).toContain("Not configured");
    await configured();
    const page = await (await h.app.request("http://localhost/admin/whatsapp-connect", { headers: auth })).text();
    expect(page).toContain('{"appId":"111222333","configId":"987654321","version":"v25.0"}');
    expect(page).toContain("whatsapp_business_app_onboarding");
    expect(page).toContain("https://connect.facebook.net/en_US/sdk.js");
    expect(await (await h.app.request("http://localhost/admin", { headers: auth })).text()).toContain("/admin/whatsapp-connect");
  });

  it("exchanges the code, subscribes the app to the WABA, reports the number, and never returns the token", async () => {
    await configured();
    const calls: { url: string; method: string; auth: string | null }[] = [];
    h.setMetaFetch(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization") });
      const json = url.includes("/oauth/access_token")
        ? { access_token: "BIZ-TOKEN-SECRET", token_type: "bearer" }
        : url.includes("/subscribed_apps")
          ? { success: true }
          : { id: "555000", display_phone_number: "+972 53-536-6356", verified_name: "BABITO", platform_type: "CLOUD_API", is_on_biz_app: true };
      return new Response(JSON.stringify(json), { status: 200 });
    });
    const res = await complete({ code: "one-time-code", waba_id: "444000", phone_number_id: "555000" });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("BIZ-TOKEN-SECRET");
    expect(JSON.parse(text)).toEqual({
      wabaId: "444000",
      subscribed: true,
      numbers: [{ id: "555000", display_phone_number: "+972 53-536-6356", verified_name: "BABITO", platform_type: "CLOUD_API", is_on_biz_app: true }],
    });
    expect(calls[0]!.url).toMatch(/^https:\/\/graph\.facebook\.com\/v25\.0\/oauth\/access_token\?client_id=111222333&client_secret=test-app-secret&code=one-time-code$/);
    expect(calls[1]).toEqual({ url: "https://graph.facebook.com/v25.0/444000/subscribed_apps", method: "POST", auth: "Bearer BIZ-TOKEN-SECRET" });
    expect(calls[2]!.url).toContain("/555000?fields=");
    expect((await h.q("select action, entity_id from audit_log where action = 'whatsapp_connect'"))[0]).toEqual({ action: "whatsapp_connect", entity_id: "444000" });
  });

  it("without a phone number id it lists the WABA's numbers", async () => {
    await configured();
    h.setMetaFetch(async (input) => {
      const url = String(input);
      const json = url.includes("/oauth/") ? { access_token: "t" } : url.includes("/subscribed_apps") ? { success: true } : { data: [{ id: "1", is_on_biz_app: true }] };
      return new Response(JSON.stringify(json), { status: 200 });
    });
    const res = await complete({ code: "c", waba_id: "444000" });
    expect((await res.json()).numbers).toEqual([{ id: "1", is_on_biz_app: true }]);
  });

  it("rejects bad input, cross-origin posts and reports Meta errors without leaking the secret", async () => {
    expect((await complete({ code: "c", waba_id: "444000" })).status).toBe(501); // not configured
    await configured();
    expect((await complete({ code: "", waba_id: "444000" })).status).toBe(400);
    expect((await complete({ code: "c", waba_id: "abc" })).status).toBe(400);
    expect((await complete({ code: "c", waba_id: "444000", phone_number_id: "1; drop" })).status).toBe(400);
    expect((await complete({ code: "c", waba_id: "444000" }, { ...auth, Origin: "https://evil.example" })).status).toBe(403);
    h.setMetaFetch(async () => new Response(JSON.stringify({ error: { message: "This authorization code has expired." } }), { status: 400 }));
    const res = await complete({ code: "c", waba_id: "444000" });
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "This authorization code has expired." });
    expect(text).not.toContain("test-app-secret");
  });
});

describe("admin: Embedded Signup diagnostics", () => {
  const auth = { Authorization: `Basic ${Buffer.from("admin:admin-password-123").toString("base64")}`, Origin: "http://localhost", Host: "localhost" };

  it("reports what a sign-in granted without subscribing anything or returning the token", async () => {
    await h.db.close();
    h.processor.stopTimers();
    h = await createHarness({ META_APP_ID: "111222333", WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID: "987654321", WHATSAPP_GRAPH_VERSION: "v25.0" });
    const calls: string[] = [];
    h.setMetaFetch(async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url.split("?")[0]}`);
      const json = url.includes("/oauth/access_token")
        ? { access_token: "BIZ-TOKEN-SECRET" }
        : url.includes("/debug_token")
          ? { data: { scopes: ["whatsapp_business_management", "whatsapp_business_messaging"], granular_scopes: [{ scope: "whatsapp_business_management", target_ids: ["444000"] }, { scope: "whatsapp_business_messaging", target_ids: ["444000"] }] } }
          : url.includes("/phone_numbers")
            ? { data: [{ id: "555000", display_phone_number: "+1 555-159-3890", platform_type: "CLOUD_API", is_on_biz_app: false }] }
            : { id: "444000", name: "Test WhatsApp Business Account" };
      return new Response(JSON.stringify(json), { status: 200 });
    });
    const res = await h.app.request("http://localhost/admin/whatsapp-connect/inspect", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ code: "one-time-code" }) });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("BIZ-TOKEN-SECRET");
    expect(JSON.parse(text)).toEqual({
      scopes: ["whatsapp_business_management", "whatsapp_business_messaging"],
      wabas: [{ id: "444000", name: "Test WhatsApp Business Account", numbers: [{ id: "555000", display_phone_number: "+1 555-159-3890", platform_type: "CLOUD_API", is_on_biz_app: false }] }],
    });
    expect(calls.some((c) => c.includes("subscribed_apps"))).toBe(false);

    // A plain JS SDK sign-in code only exchanges with an empty redirect_uri: retried once.
    const exchanges: string[] = [];
    h.setMetaFetch(async (input) => {
      const url = String(input);
      if (url.includes("/oauth/access_token")) {
        exchanges.push(url);
        return url.includes("redirect_uri=")
          ? new Response(JSON.stringify({ access_token: "t" }), { status: 200 })
          : new Response(JSON.stringify({ error: { message: "Error validating verification code. Please make sure your redirect_uri is identical" } }), { status: 400 });
      }
      return new Response(JSON.stringify(url.includes("/debug_token") ? { data: { scopes: ["public_profile"] } } : {}), { status: 200 });
    });
    const retried = await h.app.request("http://localhost/admin/whatsapp-connect/inspect", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ code: "js-sdk-code" }) });
    expect(await retried.json()).toEqual({ scopes: ["public_profile"], wabas: [] });
    expect(exchanges).toHaveLength(2);
    expect(exchanges[1]).toMatch(/&redirect_uri=$/);
    expect((await h.app.request("http://localhost/admin/whatsapp-connect/inspect", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" })).status).toBe(400);
  });
});

describe("email channel (support mailbox)", () => {
  async function emailHarness(extra: Record<string, string> = {}) {
    await h.db.close();
    h.processor.stopTimers();
    h = await createHarness({ EMAIL_CHANNEL_ENABLED: "true", EMAIL_MAILBOX: "support@mybabito.com", ...extra });
    await h.email!.poll(); // first poll only sets the watermark
  }
  const round = async () => {
    await h.email!.poll();
    await h.processor.drain();
  };

  const FORM_TEXT =
    "התקבלה הודעה חדשה מטופס יצירת הקשר של החנות המקוונת שלך.\r\nקוד מדינה:\r\n\r\nIL\r\n\r\nName:\r\n\r\nזהר\r\n\r\nאימייל:\r\n\r\nzohar.b.shimol@gmail.com\r\n\r\nתוכן:\r\n\r\nאני הזמנתי מנשא ואני רוצה לבטל בבקשה\r\nמס הזמנה1368";

  it("a store contact-form message (sent by Shopify's mailer) is answered as the customer's own email, by a new email to them", async () => {
    await emailHarness();
    h.llm.push((req) => {
      expect(JSON.stringify(req.messages)).toContain("אני הזמנתי מנשא ואני רוצה לבטל");
      expect(JSON.stringify(req)).toContain("CHANNEL: EMAIL");
      return say("היי זהר, ההזמנה כבר בדרך אלייך.\nצוות BABITO")(req);
    });
    h.mail.receive("mailer@shopify.com", FORM_TEXT, { subject: "הודעת לקוח חדשה בתאריך 2 באוקטובר 2026 בשעה 09:43", fromName: "Shopify" });
    await round();
    const [cust] = await h.q("select wa_id, display_name from customers");
    expect(cust).toEqual({ wa_id: "email:zohar.b.shimol@gmail.com", display_name: "זהר" });
    expect(h.mail.replies).toHaveLength(0); // never "reply" to Shopify's mailer
    expect(h.mail.mails).toEqual([{ to: ["zohar.b.shimol@gmail.com"], subject: "BABITO", text: "היי זהר, ההזמנה כבר בדרך אלייך.\nצוות BABITO" }]);

    // The bot's own new email is in Sent Items too: the next poll must not take it for a staff reply.
    expect((await h.email!.poll()).staffReplies).toBe(0);
  });

  it("a second email right after the bot's answer goes to staff, never a second (different) bot answer", async () => {
    await emailHarness({ EMAIL_REPLY_COOLDOWN_MINUTES: "30" });
    h.llm.push(say("שלום נועה,\nההזמנה בדרך אלייך.\nצוות BABITO"));
    h.mail.receive("noa@example.com", "מתי ההזמנה שלי מגיעה?", { subject: "הזמנה" });
    await round();
    expect(h.mail.replies).toHaveLength(1);
    const requestsBefore = h.llm.requests.length;

    h.mail.receive("noa@example.com", "שלחתי גם בטופס, מתי זה מגיע?", { subject: "הזמנה" });
    await round();
    expect(h.mail.replies).toHaveLength(1);
    expect(h.llm.requests).toHaveLength(requestsBefore);
    expect((await h.q("select status, error from messages where direction = 'inbound' order by created_at desc limit 1"))[0]).toMatchObject({ status: "skipped", error: "recent_ai_reply" });
  });

  it("other Shopify emails are still ignored", async () => {
    await emailHarness();
    h.mail.receive("mailer@shopify.com", "Your store has a new order", { subject: "Order #1400 placed" });
    await round();
    expect(h.llm.requests).toHaveLength(0);
    expect(await h.q("select count(*)::int n from customers")).toEqual([{ n: 0 }]);
  });

  it("first poll never answers old mail; a new customer email is answered in the same thread with email rules", async () => {
    await h.db.close();
    h.processor.stopTimers();
    h = await createHarness({ EMAIL_CHANNEL_ENABLED: "true", EMAIL_MAILBOX: "support@mybabito.com" });
    h.mail.receive("old@example.com", "old question", { receivedAt: new Date(Date.now() - 3600_000).toISOString() });
    await h.email!.poll();
    await h.processor.drain();
    expect(h.mail.replies).toHaveLength(0);

    h.llm.push((req) => {
      const system = JSON.stringify(req);
      expect(system).toContain("CHANNEL: EMAIL");
      expect(system).toContain("CUSTOMER: emails from dana@example.com");
      return say("שלום דנה,\nמשלוח לנקודת איסוף חינם.\n\nצוות BABITO")(req);
    });
    const m = h.mail.receive("Dana@Example.com", "כמה עולה משלוח?", { subject: "משלוח" });
    await round();
    expect(h.mail.replies).toEqual([{ messageId: m.id, text: "שלום דנה,\nמשלוח לנקודת איסוף חינם.\n\nצוות BABITO", id: expect.any(String) }]);
    const [conv] = await h.q("select channel, mode from conversations");
    expect(conv).toEqual({ channel: "email", mode: "ai" });
    const [cust] = await h.q("select wa_id, display_name from customers");
    expect(cust).toEqual({ wa_id: "email:dana@example.com", display_name: "Dana Levi" });
    expect(h.whatsapp.sent).toHaveLength(0);

    // The bot's own reply shows up in Sent Items: not mistaken for a staff reply.
    await round();
    expect((await h.q("select mode from conversations"))[0].mode).toBe("ai");
  });

  it("automated, platform, mailing-list and own-mailbox emails get no AI answer", async () => {
    await emailHarness();
    h.mail.receive("no-reply@shop.example", "Your receipt");
    h.mail.receive("orders@shopify.com", "New order");
    h.mail.receive("friend@example.com", "Sale!", { headers: { "list-unsubscribe": "<mailto:x>" } });
    h.mail.receive("friend2@example.com", "Away", { headers: { "auto-submitted": "auto-replied" } });
    h.mail.receive("friend3@example.com", "", { subject: "Automatic reply: hello" });
    h.mail.receive("support@mybabito.com", "[BABITO] Handoff alert");
    await round();
    expect(h.mail.replies).toHaveLength(0);
    expect(await h.q("select count(*)::int n from messages")).toEqual([{ n: 0 }]);
  });

  it("a staff reply sent from Outlook puts the conversation in human mode; the AI stays quiet", async () => {
    await emailHarness();
    h.llm.push(say("תשובה ראשונה\n\nצוות BABITO"));
    h.mail.receive("dana@example.com", "שאלה");
    await round();
    h.mail.sent.push({ id: "staff-1", toAddresses: ["dana@example.com"], text: "היי דנה, בודקים לך את זה עכשיו", sentAt: new Date(Date.now() + 2000).toISOString() });
    await round();
    expect((await h.q("select mode from conversations"))[0].mode).toBe("human");
    h.mail.receive("dana@example.com", "תודה, מחכה", { receivedAt: new Date(Date.now() + 3000).toISOString() });
    await round();
    expect(h.mail.replies).toHaveLength(1);
    expect(h.notifier.waiting).toHaveLength(1);
  });

  it("order status by email: the sender address verifies the order; another order is refused", async () => {
    await emailHarness();
    h.llm.push(callTool("get_order_status", { order_number: "#1001" }), (req) => {
      const [res] = lastToolResults(req);
      expect(res!.content.verified).toBe(true);
      return say("ההזמנה נשלחה.\n\nצוות BABITO")(req);
    });
    h.mail.receive("mom@example.com", "איפה הזמנה 1001?");
    await round();
    h.llm.push(callTool("get_order_status", { order_number: "#2002" }), (req) => {
      const [res] = lastToolResults(req);
      expect(res!.content.verified).toBe(false);
      return say("ההזמנה הזאת לא רשומה על כתובת המייל הזאת.\n\nצוות BABITO")(req);
    });
    h.mail.receive("mom@example.com", "ומה עם 2002?", { receivedAt: new Date(Date.now() + 5000).toISOString() });
    await round();
    expect(h.mail.replies).toHaveLength(2);
    h.llm.push(callTool("get_my_orders", {}), (req) => {
      const [res] = lastToolResults(req);
      expect(res!.content.found).toBe(true);
      expect(res!.content.orders.map((o: any) => o.name)).toEqual(["#1001"]);
      return say("מצאתי את ההזמנה שלך.\n\nצוות BABITO")(req);
    });
    h.mail.receive("mom@example.com", "מה ההזמנות שלי?", { receivedAt: new Date(Date.now() + 8000).toISOString() });
    await round();
    expect(h.mail.replies).toHaveLength(3);
  });

  it("explicit request for a human by email: handoff, expectation reply in the thread", async () => {
    await emailHarness();
    h.mail.receive("dana@example.com", "נציג בבקשה");
    await round();
    expect(h.notifier.notices.map((n) => n.customerWaId)).toEqual(["email:dana@example.com"]);
    expect(h.mail.replies).toHaveLength(1);
    expect((await h.q("select mode from conversations"))[0].mode).toBe("human");
  });
});

describe("ignored contacts (suppliers etc.)", () => {
  const auth = { Authorization: `Basic ${Buffer.from("admin:admin-password-123").toString("base64")}`, Origin: "http://localhost", Host: "localhost" };

  it("a number blocked before it ever messages gets no AI reply, but the message is still stored", async () => {
    const res = await h.app.request("http://localhost/admin/blocked/add", {
      method: "POST",
      headers: { ...auth, "content-type": "application/x-www-form-urlencoded" },
      body: `contact=${encodeURIComponent(CUSTOMER_PHONE)}&name=${encodeURIComponent("Supplier X")}`,
    });
    expect(res.status).toBe(302);
    expect((await h.q(`select is_blocked from customers where wa_id = $1`, [CUSTOMER_PHONE]))[0].is_blocked).toBe(true);

    const beforeMessage = await (await h.app.request("http://localhost/admin/blocked", { headers: auth })).text();
    expect(beforeMessage).toContain("Supplier X");
    expect(beforeMessage).toContain(CUSTOMER_PHONE);

    await h.customerSays(textWebhook(CUSTOMER_PHONE, "מתי המשלוח הבא שלכם?"));
    expect(h.whatsapp.sent).toHaveLength(0);
    expect(h.llm.requests).toHaveLength(0);
    expect(await h.q(`select status from messages where direction = 'inbound'`)).toEqual([{ status: "skipped" }]);
    // A real incoming WhatsApp profile name legitimately updates the label (same as any customer).
    expect((await h.q(`select is_blocked from customers where wa_id = $1`, [CUSTOMER_PHONE]))[0].is_blocked).toBe(true);
  });

  it("blocking an existing customer from their conversation page stops the AI; unblocking resumes it", async () => {
    h.llm.push(say("שלום!"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי"));
    expect(h.whatsapp.sent).toHaveLength(1);
    const [conv] = await h.q("select id, customer_id from conversations");

    const blockRes = await h.app.request(`http://localhost/admin/customers/${conv.customer_id}/block`, { method: "POST", headers: auth });
    expect(blockRes.status).toBe(302);
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "אתה שם?", { id: "wamid.ignored" }));
    expect(h.whatsapp.sent).toHaveLength(1); // no new reply

    await h.app.request(`http://localhost/admin/customers/${conv.customer_id}/unblock`, { method: "POST", headers: auth });
    h.llm.push(say("כן, כאן!"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "עכשיו?", { id: "wamid.back" }));
    expect(h.whatsapp.sent).toHaveLength(2);
  });

  it("rejects an invalid contact and requires same-origin POST", async () => {
    expect((await h.app.request("http://localhost/admin/blocked", { headers: auth })).status).toBe(200);
    expect((await h.app.request("http://localhost/admin/blocked")).status).toBe(401);
    const bad = await h.app.request("http://localhost/admin/blocked/add", { method: "POST", headers: { ...auth, "content-type": "application/x-www-form-urlencoded" }, body: "contact=not-a-number-or-email" });
    expect(bad.status).toBe(302);
    expect(await h.q(`select count(*)::int n from customers`)).toEqual([{ n: 0 }]);
    const csrf = await h.app.request("http://localhost/admin/blocked/add", { method: "POST", headers: { ...auth, Origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" }, body: `contact=${CUSTOMER_PHONE}` });
    expect(csrf.status).toBe(403);
  });
});

describe("social channel (Facebook Messenger / Instagram DMs)", () => {
  const auth = { Authorization: `Basic ${Buffer.from("admin:admin-password-123").toString("base64")}`, Origin: "http://localhost", Host: "localhost" };

  it("a Messenger DM is answered through the same webhook, with social channel rules and no phone/email to verify orders", async () => {
    h.llm.push((req) => {
      const system = JSON.stringify(req);
      expect(system).toContain("CHANNEL: FACEBOOK/INSTAGRAM DIRECT MESSAGE");
      expect(system).toContain("Facebook Messenger name");
      return say("היי! איך אפשר לעזור?")(req);
    });
    await h.customerSays(socialWebhook("page", "PSID123", { text: "שלום" }));
    expect(h.social.sent).toEqual([{ to: "psid:PSID123", body: "היי! איך אפשר לעזור?", id: expect.any(String) }]);
    expect(h.whatsapp.sent).toHaveLength(0);
    const [conv] = await h.q("select channel, mode from conversations");
    expect(conv).toEqual({ channel: "messenger", mode: "ai" });
    const [cust] = await h.q("select wa_id from customers");
    expect(cust).toEqual({ wa_id: "psid:PSID123" });
  });

  it("an Instagram DM is answered and tagged with the instagram channel", async () => {
    h.llm.push(say("היי, מה תרצי לדעת?"));
    await h.customerSays(socialWebhook("instagram", "IGSID999", { text: "מה המחיר?" }));
    expect(h.social.sent).toHaveLength(1);
    expect(h.social.sent[0]!.to).toBe("igsid:IGSID999");
    expect((await h.q("select channel from conversations"))[0].channel).toBe("instagram");
  });

  it("never answers (or even stores) a message older than the 7-day staleness cutoff", async () => {
    await h.customerSays(socialWebhook("page", "PSID_OLD", { text: "backlog message", ageMs: 8 * 24 * 3600_000 }));
    expect(h.social.sent).toHaveLength(0);
    expect(h.llm.requests).toHaveLength(0);
    expect(await h.q("select count(*)::int n from messages")).toEqual([{ n: 0 }]);
    expect(await h.q("select count(*)::int n from customers")).toEqual([{ n: 0 }]);

    // A fresh message from the same person still gets answered normally.
    h.llm.push(say("היי!"));
    await h.customerSays(socialWebhook("page", "PSID_OLD", { text: "hello now", id: "mid.fresh" }));
    expect(h.social.sent).toHaveLength(1);
  });

  it("an echo (staff replied directly from the Page/Instagram inbox) puts the conversation in human mode", async () => {
    h.llm.push(say("תשובה ראשונה"));
    await h.customerSays(socialWebhook("page", "PSID77", { text: "שאלה" }));
    expect((await h.q("select mode from conversations"))[0].mode).toBe("ai");

    await h.customerSays(socialWebhook("page", "PSID77", { text: "טיפלתי בזה", isEcho: true, id: "mid.staff.1" }));
    expect((await h.q("select mode from conversations"))[0].mode).toBe("human");
    expect(h.llm.requests).toHaveLength(1); // no second AI run triggered by the echo itself
  });

  it("a malformed or unrelated page/instagram payload is acknowledged and ignored, not a 500", async () => {
    const res = await h.customerSays({ object: "page", entry: [] });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");

    const notOurs = await h.customerSays(socialWebhook("page", "PSIDX", { text: "hi", recipientId: "SOME_OTHER_PAGE" }));
    expect(notOurs.status).toBe(200);
    expect(await h.q("select count(*)::int n from customers")).toEqual([{ n: 0 }]);

    const garbage = await h.customerSays({ object: "page", entry: "not-an-array" });
    expect(garbage.status).toBe(200);
    expect(await garbage.text()).toBe("ignored");
  });

  it("an attachment carries a direct Meta-hosted URL, shown as-is in the dashboard (no on-demand download)", async () => {
    await h.customerSays(socialWebhook("instagram", "IGSID55", { attachment: { type: "image", url: "https://scontent.xx.fbcdn.net/photo.jpg" } }));
    await h.processor.drain();
    const [conv] = await h.q("select id from conversations");
    const authRes = await h.app.request(`http://localhost/admin/conversations/${conv.id}`, { headers: auth });
    const bodyText = await authRes.text();
    expect(bodyText).toContain("https://scontent.xx.fbcdn.net/photo.jpg");
    expect(bodyText).not.toContain("/admin/media/");
  });

  it("blocking a Messenger contact from their conversation page stops the AI, same as any customer", async () => {
    h.llm.push(say("שלום!"));
    await h.customerSays(socialWebhook("page", "PSID_SUPPLIER", { text: "היי" }));
    expect(h.social.sent).toHaveLength(1);
    const [conv] = await h.q("select id, customer_id from conversations");

    await h.app.request(`http://localhost/admin/customers/${conv.customer_id}/block`, { method: "POST", headers: auth });
    await h.customerSays(socialWebhook("page", "PSID_SUPPLIER", { text: "עדיין שם?", id: "mid.ignored" }));
    expect(h.social.sent).toHaveLength(1); // no new reply
  });
});

describe("lessons for the bot (learned rules)", () => {
  const auth = { Authorization: `Basic ${Buffer.from("admin:admin-password-123").toString("base64")}`, Origin: "http://localhost", Host: "localhost" };
  const form = { ...auth, "content-type": "application/x-www-form-urlencoded" };
  const post = (path: string, body = "") => h.app.request(`http://localhost/admin${path}`, { method: "POST", headers: form, body });

  it("an added lesson reaches the prompt; switching it off or deleting it removes it", async () => {
    const add = await post("/rules/add", `text=${encodeURIComponent("LESSON-XYZ: never promise a delivery date")}`);
    expect(add.status).toBe(302);
    const page = await (await h.app.request("http://localhost/admin/rules", { headers: auth })).text();
    expect(page).toContain("LESSON-XYZ");

    h.llm.push(say("שלום"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי"));
    expect(JSON.stringify(h.llm.requests[0])).toContain("LESSON-XYZ: never promise a delivery date");

    const [{ value }] = await h.q(`select value from settings where key = 'learned_rules'`);
    const id = value[0].id;
    await post(`/rules/${id}/toggle`);
    h.llm.push(say("שוב"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "עוד שאלה", { id: "wamid.l2" }));
    expect(JSON.stringify(h.llm.requests[1])).not.toContain("LESSON-XYZ");

    await post(`/rules/${id}/delete`);
    expect((await h.q(`select value from settings where key = 'learned_rules'`))[0].value).toEqual([]);
  });

  it("requires auth and same-origin POST", async () => {
    expect((await h.app.request("http://localhost/admin/rules")).status).toBe(401);
    const csrf = await h.app.request("http://localhost/admin/rules/add", { method: "POST", headers: { ...form, Origin: "https://evil.example" }, body: "text=x" });
    expect(csrf.status).toBe(403);
  });
});

describe("staff relay (answer an alert in plain words, approve a polished customer message)", () => {
  const STAFF = "972507406322";
  const HEB_CUSTOMER = "972501110001";

  // Starts a handoff-style situation: a Hebrew customer wrote, the bot answered, and staff got an alert.
  async function withAlert(opts: { customerText?: string; phone?: string } = {}) {
    const phone = opts.phone ?? HEB_CUSTOMER;
    h.llm.push(say("בודקים את זה."));
    await h.customerSays(textWebhook(phone, opts.customerText ?? "המוצר לא עובד, מה עושים?", { name: "דנה" }));
    const [conv] = await h.q("select id from conversations");
    await repo.recordStaffAlert(h.db, "wamid.alert.1", conv.id, STAFF);
    h.llm.requests.length = 0;
    h.whatsapp.sent.length = 0;
    return conv.id as string;
  }
  const staffSays = async (text: string, replyTo?: string) => {
    await h.customerSays(textWebhook(STAFF, text, { replyTo, name: "Owner" }));
  };
  const lastToStaff = () => h.whatsapp.sent.filter((s) => s.to === STAFF).at(-1)!;

  it("a Hebrew customer + an Arabic instruction: the draft is requested in HEBREW, shown to staff, and nothing reaches the customer yet", async () => {
    await withAlert();
    h.llm.push(say("היי דנה, בדקנו מול הספק. נשלח לך הנחיות לאיפוס המכשיר ואם זה לא יפתור, נחליף לך אותו."));
    await staffSays("قلها حكيت مع المورد، لازم تعمل ريسيت للجهاز، ولو ما زبط نبعتلها بديل", "wamid.alert.1");

    const req = h.llm.requests[0]!;
    expect(req.systemDynamic).toContain("REPLY LANGUAGE: Hebrew");
    expect(req.systemStatic).toContain("TASK: STAFF RELAY");
    expect(JSON.stringify(req.messages)).toContain("ريسيت للجهاز");
    // The owner sees the draft, in Hebrew, with how to approve it.
    const preview = lastToStaff().body;
    expect(preview).toContain("📝 مسودة الرد");
    expect(preview).toContain("היי דנה, בדקנו מול הספק");
    expect(preview).toContain("العبرية");
    // Nothing went to the customer.
    expect(h.whatsapp.sent.filter((s) => s.to === HEB_CUSTOMER)).toHaveLength(0);
    // The staff message did not become a customer conversation.
    expect(await h.q("select count(*)::int n from customers where wa_id = $1", [STAFF])).toEqual([{ n: 0 }]);
  });

  it("an Arabic-writing customer gets an Arabic draft", async () => {
    await withAlert({ customerText: "المنتج وصل مكسور", phone: "972501110002" });
    h.llm.push(say("مرحبا، نعتذر عن ذلك. سنرسل لك بديلا."));
    await staffSays("بدنا نبعتلها بديل", "wamid.alert.1");
    expect(h.llm.requests[0]!.systemDynamic).toContain("REPLY LANGUAGE: Arabic");
  });

  it("replying 'أرسل' to the draft sends it to the customer as a team message and puts the chat in human mode", async () => {
    const convId = await withAlert();
    h.llm.push(say("היי דנה, נטפל בזה."));
    await staffSays("طمنها", "wamid.alert.1");
    const draftMsg = lastToStaff();

    await staffSays("أرسل", draftMsg.id);
    const toCustomer = h.whatsapp.sent.filter((s) => s.to === HEB_CUSTOMER);
    expect(toCustomer).toHaveLength(1);
    expect(toCustomer[0]!.body).toBe("היי דנה, נטפל בזה.");
    expect(lastToStaff().body).toContain("✅ أُرسلت");
    const [conv] = await h.q("select mode from conversations where id = $1", [convId]);
    expect(conv.mode).toBe("human");
    const [msg] = await h.q("select author, status from messages where conversation_id = $1 and body = 'היי דנה, נטפל בזה.'", [convId]);
    expect(msg).toEqual({ author: "human_agent", status: "sent" });
    expect((await h.q("select status from relay_drafts"))[0].status).toBe("sent");

    // Approving twice sends nothing more.
    await staffSays("أرسل", draftMsg.id);
    expect(h.whatsapp.sent.filter((s) => s.to === HEB_CUSTOMER)).toHaveLength(1);
  });

  it("replying with a change revises the draft (previous draft goes to the model); only the latest can be sent", async () => {
    await withAlert();
    h.llm.push(say("טיוטה ראשונה ארוכה"));
    await staffSays("طمنها", "wamid.alert.1");
    const first = lastToStaff();
    h.llm.push(say("טיוטה קצרה"));
    await staffSays("خليها أقصر", first.id);
    expect(JSON.stringify(h.llm.requests[1]!.messages)).toContain("טיוטה ראשונה ארוכה");
    expect(JSON.stringify(h.llm.requests[1]!.messages)).toContain("خليها أقصر");
    const second = lastToStaff();
    expect(second.body).toContain("טיוטה קצרה");

    // The old draft was replaced: approving it does nothing.
    await staffSays("أرسل", first.id);
    expect(h.whatsapp.sent.filter((s) => s.to === HEB_CUSTOMER)).toHaveLength(0);
    await staffSays("أرسل", second.id);
    expect(h.whatsapp.sent.filter((s) => s.to === HEB_CUSTOMER).map((s) => s.body)).toEqual(["טיוטה קצרה"]);
  });

  it("'إلغاء' cancels: nothing is sent", async () => {
    await withAlert();
    h.llm.push(say("טיוטה"));
    await staffSays("طمنها", "wamid.alert.1");
    await staffSays("إلغاء", lastToStaff().id);
    expect(h.whatsapp.sent.filter((s) => s.to === HEB_CUSTOMER)).toHaveLength(0);
    expect((await h.q("select status from relay_drafts"))[0].status).toBe("cancelled");
  });

  it("'أرسل' without swiping on the draft still approves the latest pending draft", async () => {
    await withAlert();
    h.llm.push(say("שלום דנה"));
    await staffSays("طمنها", "wamid.alert.1");
    await staffSays("أرسل");
    expect(h.whatsapp.sent.filter((s) => s.to === HEB_CUSTOMER).map((s) => s.body)).toEqual(["שלום דנה"]);
  });

  it("a send failure (e.g. outside the 24h window) is reported to staff, not hidden", async () => {
    await withAlert();
    h.llm.push(say("שלום דנה"));
    await staffSays("طمنها", "wamid.alert.1");
    const draftMsg = lastToStaff();
    // Only the customer send fails (the confirmation to staff must still go through).
    const realSend = h.whatsapp.sendText.bind(h.whatsapp);
    h.whatsapp.sendText = async (to: string, body: string) => {
      if (to === HEB_CUSTOMER) throw new WhatsAppApiError("WhatsApp API 400 (code 131047): Re-engagement message", 400, 131047);
      return realSend(to, body);
    };
    await staffSays("أرسل", draftMsg.id);
    expect(lastToStaff().body).toContain("❌ ما وصلت");
    expect(lastToStaff().body).toContain("131047");
  });

  it("a staff message that names no customer and follows no alert is not answered like a customer: the bot asks which customer or order", async () => {
    await staffSays("ابعتلها معلومات الارجاع");
    expect(h.llm.requests).toHaveLength(0);
    expect(lastToStaff().body).toContain("عن أي زبون أو طلب");
    expect(await h.q("select count(*)::int n from customers where wa_id = $1", [STAFF])).toEqual([{ n: 0 }]);
  });

  it("naming the customer or the order number in the message is enough, even with alerts about several customers", async () => {
    await withAlert({ customerText: "הזמנה #1368 לא הגיעה" });
    h.llm.push(say("בודקים."));
    await h.customerSays(textWebhook("972501110009", "היי, איפה ההזמנה? #1400", { name: "רונית" }));
    const convs = await h.q("select id from conversations order by created_at");
    await repo.recordStaffAlert(h.db, "wamid.alert.2", convs[1].id, STAFF);
    h.llm.requests.length = 0;

    h.llm.push(say("שלום דנה, פרטי ההחזרה."));
    await staffSays("طلب #1368 ابعتلها معلومات الارجاع");
    expect(h.llm.requests).toHaveLength(1);
    expect(lastToStaff().body).toContain("דנה");
    expect(lastToStaff().body).not.toContain("فهمت أنك تقصد");
  });

  it("a typed message with no Reply, after an alert about ONE customer, is understood as being about them (named in the preview, nothing sent)", async () => {
    await withAlert();
    h.llm.push(say("שלום דנה, נשלח לך את פרטי ההחזרה."));
    await staffSays("لازم نرجعلها مع معلومات الارجاع");
    expect(h.llm.requests).toHaveLength(1);
    expect(lastToStaff().body).toContain("📝 مسودة الرد");
    expect(lastToStaff().body).toContain("فهمت أنك تقصد");
    expect(h.whatsapp.sent.filter((s) => s.to === HEB_CUSTOMER)).toHaveLength(0);
    expect(await h.q("select count(*)::int n from customers where wa_id = $1", [STAFF])).toEqual([{ n: 0 }]);
  });

  it("a Reply to some message of the bot that it does not know is treated the same way", async () => {
    await withAlert();
    h.llm.push(say("שלום דנה, פרטי ההחזרה."));
    await staffSays("ابعتلها معلومات الارجاع", "wamid.some.other.bot.message");
    expect(h.llm.requests).toHaveLength(1);
    expect(lastToStaff().body).toContain("📝 مسودة الرد");
  });

  it("with alerts about two customers, an un-replied message asks which one instead of guessing", async () => {
    await withAlert();
    h.llm.push(say("בודקים."));
    await h.customerSays(textWebhook("972501110009", "היי, איפה ההזמנה?", { name: "רונית" }));
    const convs = await h.q("select id from conversations order by created_at");
    await repo.recordStaffAlert(h.db, "wamid.alert.2", convs[1].id, STAFF);
    h.llm.requests.length = 0;
    await staffSays("ابعتلها معلومات الارجاع");
    expect(h.llm.requests).toHaveLength(0);
    expect(lastToStaff().body).toContain("مش متأكد أي زبون");
    expect(lastToStaff().body).toContain("דנה");
    expect(lastToStaff().body).toContain("רונית");
  });

  it("the draft remembers what staff said earlier about this customer (the return address given yesterday)", async () => {
    await withAlert();
    h.llm.push(say("שלום דנה, תודה על העדכון."));
    await staffSays("بكرا ابعتلها عنوان المخزن: לוד, אזור תעשייה, טלפון 0535366356", "wamid.alert.1");
    await staffSays("أرسل");
    h.llm.requests.length = 0;

    h.llm.push(say("שלום דנה, פרטי ההחזרה: לוד, אזור תעשייה."));
    await staffSays("هلا ابعتلها معلومات الارجاع", "wamid.alert.1");
    const sent = JSON.stringify(h.llm.requests[0]!.messages);
    expect(sent).toContain("EARLIER STAFF INSTRUCTIONS");
    expect(sent).toContain("לוד, אזור תעשייה, טלפון 0535366356");
    expect(sent).toContain("معلومات الارجاع");
  });

  it("only staff numbers can use it: a customer replying to an alert id is treated as a normal customer", async () => {
    await withAlert();
    h.llm.push(say("שלום"));
    await h.customerSays(textWebhook("972509998888", "היי", { replyTo: "wamid.alert.1" }));
    expect(h.llm.requests).toHaveLength(1);
    expect(JSON.stringify(h.llm.requests[0])).not.toContain("STAFF RELAY");
    expect((await h.q("select count(*)::int n from relay_drafts"))[0].n).toBe(0);
  });

  it("a reply to the dashboard's test alert is acknowledged (proves the reply link works) and costs no model call", async () => {
    await repo.recordStaffAlert(h.db, "wamid.test.1", null, STAFF);
    await staffSays("اختبار", "wamid.test.1");
    expect(h.llm.requests).toHaveLength(0);
    expect(lastToStaff().body).toContain("التنبيه التجريبي");
  });

  it("a redelivered webhook does not draft twice", async () => {
    await withAlert();
    h.llm.push(say("טיוטה"));
    const payload = textWebhook(STAFF, "طمنها", { replyTo: "wamid.alert.1", id: "wamid.staff.dup" });
    await h.customerSays(payload);
    await h.customerSays(payload);
    expect(h.llm.requests).toHaveLength(1);
    expect((await h.q("select count(*)::int n from relay_drafts"))[0].n).toBe(1);
  });

  it("a model failure tells staff instead of failing silently", async () => {
    await withAlert();
    h.llm.push(() => {
      throw new Error("anthropic down");
    });
    await staffSays("طمنها", "wamid.alert.1");
    expect(lastToStaff().body).toContain("ما قدرت أجهز المسودة");
    expect((await h.q("select count(*)::int n from relay_drafts"))[0].n).toBe(0);
  });

  it("a draft quoting a price nobody mentioned is flagged to staff", async () => {
    await withAlert();
    h.llm.push(say("נחזיר לך 199.90 ₪"));
    await staffSays("رح نرجعلها المبلغ", "wamid.alert.1");
    expect(lastToStaff().body).toContain("سعر");
    expect(lastToStaff().body).toContain("199.9");
  });

  const staffVoice = async (replyTo?: string) => {
    const p = mediaWebhook(STAFF, "audio") as any;
    const m = p.entry[0].changes[0].value.messages[0];
    m.id = `wamid.voice.${Math.random().toString(36).slice(2)}`;
    if (replyTo) m.context = { id: replyTo };
    await h.customerSays(p);
  };

  it("a voice note replying to an alert is transcribed, shown back as heard, and drafted in the customer's language", async () => {
    await withAlert();
    h.transcriber.next = "قلها رح نبعتلها بديل";
    h.llm.push(say("היי דנה, נשלח לך מוצר חלופי."));
    await staffVoice("wamid.alert.1");
    expect(h.whatsapp.downloaded).toEqual(["MEDIA1"]);
    expect(h.llm.requests[0]!.systemDynamic).toContain("REPLY LANGUAGE: Hebrew");
    expect(JSON.stringify(h.llm.requests[0]!.messages)).toContain("[voice note, automatic transcript");
    const preview = lastToStaff().body;
    expect(preview).toContain("🎤 سمعتك: «قلها رح نبعتلها بديل»");
    expect(preview).toContain("היי דנה, נשלח לך מוצר חלופי.");

    // A spoken "أرسل" (no swipe-reply needed) approves it.
    h.transcriber.next = "أرسل.";
    await staffVoice();
    expect(h.whatsapp.sent.filter((s) => s.to === HEB_CUSTOMER).map((s) => s.body)).toEqual(["היי דנה, נשלח לך מוצר חלופי."]);
  });

  it("a staff voice note that is not a reply to anything gets a how-to hint, not the customer 'please write' reply", async () => {
    await staffVoice();
    expect(h.transcriber.calls).toBe(0);
    expect(lastToStaff().body).toContain("اعمل Reply");
    expect(await h.q("select count(*)::int n from customers where wa_id = $1", [STAFF])).toEqual([{ n: 0 }]);
  });

  it("a voice note that can't be transcribed is reported to staff, nothing is drafted", async () => {
    await withAlert();
    h.transcriber.next = "";
    await staffVoice("wamid.alert.1");
    expect(lastToStaff().body).toContain("ما قدرت أفهم الرسالة الصوتية");
    expect(h.llm.requests).toHaveLength(0);
  });

  // Sets up a customer chat (with the bot's reply) and an alert for it, for multi-customer tests.
  async function chatWithAlert(phone: string, text: string, alertId: string, name = "Cust") {
    h.llm.push(say("בודקים."));
    await h.customerSays(textWebhook(phone, text, { name }));
    const [conv] = await h.q("select c.id from conversations c join customers cu on cu.id = c.customer_id where cu.wa_id = $1 and c.status = 'open'", [phone]);
    await repo.recordStaffAlert(h.db, alertId, conv.id, STAFF);
    return conv.id as string;
  }

  it("staff write HEBREW, customer wrote ARABIC: the draft is requested in Arabic", async () => {
    await chatWithAlert("972501110003", "طلبي ما وصل لهلأ", "wamid.alert.ar");
    h.llm.requests.length = 0;
    h.llm.push(say("مرحبا، طلبك بالطريق وبيوصل خلال الأيام القريبة."));
    await staffSays("תגיד לה שההזמנה בדרך", "wamid.alert.ar");
    expect(h.llm.requests[0]!.systemDynamic).toContain("REPLY LANGUAGE: Arabic");
    expect(lastToStaff().body).toContain("العربية");
  });

  it("the customer's LATEST message decides the language (wrote Arabic before, Hebrew now -> Hebrew)", async () => {
    const phone = "972501110004";
    h.llm.push(say("أهلا"));
    await h.customerSays(textWebhook(phone, "مرحبا عندي سؤال عن الطلب", { name: "Lina" }));
    await chatWithAlert(phone, "בעצם עדיף בעברית, מתי זה מגיע?", "wamid.alert.mix");
    h.llm.requests.length = 0;
    h.llm.push(say("היי, ההזמנה בדרך."));
    await staffSays("قلها الطلب بالطريق", "wamid.alert.mix");
    expect(h.llm.requests[0]!.systemDynamic).toContain("REPLY LANGUAGE: Hebrew");
  });

  it("if the model answers in the STAFF's language, code catches it and asks again; the customer's language wins", async () => {
    await withAlert();
    h.llm.push(say("مرحبا دانا، رح نبعتلك بديل."), say("היי דנה, נשלח לך מוצר חלופי."));
    await staffSays("قلها رح نبعتلها بديل", "wamid.alert.1");
    expect(h.llm.requests).toHaveLength(2);
    expect(JSON.stringify(h.llm.requests[1]!.messages)).toContain("[automatic check]");
    expect((await h.q("select draft from relay_drafts"))[0].draft).toBe("היי דנה, נשלח לך מוצר חלופי.");
    expect(lastToStaff().body).not.toContain("انتبه: المسودة مش");
  });

  it("if it is STILL in the wrong language after the retry, staff are warned not to send it", async () => {
    await withAlert();
    h.llm.push(say("مرحبا دانا، رح نبعتلك بديل."), say("مرحبا دانا، رح نبعتلك بديل."));
    await staffSays("قلها رح نبعتلها بديل", "wamid.alert.1");
    expect(lastToStaff().body).toContain("انتبه: المسودة مش بالعبرية");
  });

  it("two customers with pending drafts: an un-replied 'أرسل' sends NOTHING and asks which one", async () => {
    const c1 = "972501110005";
    const c2 = "972501110006";
    await chatWithAlert(c1, "איפה ההזמנה?", "wamid.alert.c1", "Avi");
    await chatWithAlert(c2, "המוצר שבור", "wamid.alert.c2", "Noa");
    h.whatsapp.sent.length = 0; // drop the bot's own setup replies
    h.llm.push(say("טיוטה לאבי"), say("טיוטה לנועה"));
    await staffSays("طمنه", "wamid.alert.c1");
    await staffSays("قلها رح نبدله", "wamid.alert.c2");
    await staffSays("أرسل");
    expect(h.whatsapp.sent.filter((s) => s.to === c1 || s.to === c2)).toHaveLength(0);
    expect(lastToStaff().body).toContain("مسودات معلقة");
    expect(lastToStaff().body).toContain("Avi");
    expect(lastToStaff().body).toContain("Noa");

    // Replying on a specific draft goes to exactly that customer.
    const previews = h.whatsapp.sent.filter((s) => s.to === STAFF && s.body.includes("📝"));
    const noaPreview = previews.find((p) => p.body.includes("טיוטה לנועה"))!;
    await staffSays("أرسل", noaPreview.id);
    expect(h.whatsapp.sent.filter((s) => s.to === c2).map((s) => s.body)).toEqual(["טיוטה לנועה"]);
    expect(h.whatsapp.sent.filter((s) => s.to === c1)).toHaveLength(0);
  });

  it("customer silent for over 24h (WhatsApp would refuse a free-form message): the preview warns", async () => {
    const convId = await withAlert();
    await h.q("update messages set created_at = now() - interval '25 hours' where conversation_id = $1 and direction = 'inbound'", [convId]);
    h.llm.push(say("שלום דנה"));
    await staffSays("طمنها", "wamid.alert.1");
    expect(lastToStaff().body).toContain("أكتر من 24 ساعة");
  });

  it("an alert for a chat that was closed since: the draft and the send follow the customer's current open chat", async () => {
    const oldConv = await withAlert();
    await h.q("update conversations set status = 'closed' where id = $1", [oldConv]);
    h.llm.push(say("שוב שלום"));
    await h.customerSays(textWebhook(HEB_CUSTOMER, "עוד שאלה", { name: "דנה", id: "wamid.newchat" }));
    const [newConv] = await h.q("select id from conversations where status = 'open'");
    h.llm.requests.length = 0;
    h.llm.push(say("היי דנה, בודקים."));
    await staffSays("طمنها", "wamid.alert.1");
    expect((await h.q("select conversation_id from relay_drafts"))[0].conversation_id).toBe(newConv.id);
    expect(JSON.stringify(h.llm.requests[0]!.messages)).toContain("עוד שאלה");
    await staffSays("أرسل", lastToStaff().id);
    expect((await h.q("select mode from conversations where id = $1", [newConv.id]))[0].mode).toBe("human");
  });

  it("an edit on a replaced draft still continues from that draft (keeps the original instruction)", async () => {
    await withAlert();
    h.llm.push(say("טיוטה 1"), say("טיוטה 2"), say("טיוטה 3"));
    await staffSays("طمنها انه بنبعتلها بديل", "wamid.alert.1");
    const first = lastToStaff();
    await staffSays("أقصر", first.id);
    await staffSays("ضيف انه بنعتذر", first.id); // first is superseded now
    const req = JSON.stringify(h.llm.requests[2]!.messages);
    expect(req).toContain("طمنها انه بنبعتلها بديل");
    expect(req).toContain("ضيف انه بنعتذر");
  });

  it("a NOTE_TO_STAFF line is shown to staff and kept out of the customer message", async () => {
    await withAlert();
    h.llm.push(say("שלום דנה, נחזור אליך.\nNOTE_TO_STAFF: ما حددت موعد، فما ذكرت تاريخ."));
    await staffSays("قلها رح نرجعلها", "wamid.alert.1");
    const preview = lastToStaff().body;
    expect(preview).toContain("⚠️ ما حددت موعد");
    expect((await h.q("select draft from relay_drafts"))[0].draft).toBe("שלום דנה, נחזור אליך.");
  });
});

describe("replies only in business hours (REPLY_ONLY_IN_BUSINESS_HOURS)", () => {
  // Israel is UTC+3 until 25 Oct 2026. Default hours: Sun-Thu 09-18, Fri 09-13, Sat closed.
  const at = (iso: string) => vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });
  const hoursHarness = async () => {
    await h.db.close();
    h.processor.stopTimers();
    h = await createHarness({ REPLY_ONLY_IN_BUSINESS_HOURS: "true", EMAIL_CHANNEL_ENABLED: "true", EMAIL_MAILBOX: "support@mybabito.com" });
  };

  it("WhatsApp at 23:00 (opens in 10h): one acknowledgment, no AI; at opening the AI answers", async () => {
    await hoursHarness();
    at("2026-10-14T20:00:00Z"); // Wed 23:00 IDT
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "שלום, איפה ההזמנה שלי?"));
    expect(h.llm.requests).toHaveLength(0);
    expect(h.whatsapp.sent.map((m) => m.body)).toEqual(["קיבלנו את פנייתך ונחזור אלייך בשעות הפעילות שלנו.\nצוות BABITO"]);
    // A second message the same night: no second acknowledgment.
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "??", { id: "wamid.night2" }));
    expect(h.whatsapp.sent).toHaveLength(1);
    // Thursday 10:30: the sweeper picks the waiting messages up and the AI answers both at once.
    at("2026-10-15T07:30:00Z");
    h.llm.push(say("היי, בודקים את ההזמנה."));
    await h.processor.sweep();
    await h.processor.drain();
    expect(h.llm.requests).toHaveLength(1);
    expect(h.whatsapp.sent.at(-1)!.body).toBe("היי, בודקים את ההזמנה.");
  });

  it("Arabic customers get the acknowledgment in Arabic", async () => {
    await hoursHarness();
    at("2026-10-14T20:00:00Z");
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "مرحبا، وين طلبي؟"));
    expect(h.whatsapp.sent[0]!.body).toContain("وصلتنا رسالتك");
  });

  it("an emergency is never held", async () => {
    await hoursHarness();
    at("2026-10-14T20:00:00Z");
    h.llm.push(say("התקשרו למד\"א 101 עכשיו."));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "התינוק נחנק!!"));
    expect(h.llm.requests).toHaveLength(1);
  });

  it("Friday 15:00 WhatsApp (next opening is 42h away, past the 24h reply window): answered immediately", async () => {
    await hoursHarness();
    at("2026-10-16T12:00:00Z"); // Fri 15:00 IDT
    h.llm.push(say("שלום!"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי"));
    expect(h.llm.requests).toHaveLength(1);
    expect(h.whatsapp.sent.map((m) => m.body)).toEqual(["שלום!"]);
  });

  it("email on Friday 15:00 waits for Sunday (no reply window for email), with one acknowledgment", async () => {
    await hoursHarness();
    at("2026-10-16T11:00:00Z"); // the watermark must come from the fake clock, not the real one
    await h.email!.poll(); // sets the watermark
    at("2026-10-16T12:00:00Z");
    h.mail.receive("dana@example.com", "היי, מתי זה מגיע?");
    await h.email!.poll();
    await h.processor.drain();
    expect(h.llm.requests).toHaveLength(0);
    expect(h.mail.replies.map((r) => r.text)).toEqual(["קיבלנו את פנייתך ונחזור אלייך בשעות הפעילות שלנו.\nצוות BABITO"]);
  });

  it("one acknowledgment per waiting period: a mail that waits all weekend is not acknowledged again by the sweeper", async () => {
    await hoursHarness();
    at("2026-10-16T11:00:00Z");
    await h.email!.poll(); // sets the watermark
    at("2026-10-16T12:00:00Z"); // Fri 15:00 IDT, closed until Sunday 09:00
    h.mail.receive("dana@example.com", "היי, מתי זה מגיע?");
    await h.email!.poll();
    await h.processor.drain();
    const ack = "קיבלנו את פנייתך ונחזור אלייך בשעות הפעילות שלנו.\nצוות BABITO";
    expect(h.mail.replies.map((r) => r.text)).toEqual([ack]);
    // The sweeper keeps finding the waiting mail: Sat 03:30, Sat 16:00, Sun 02:00 (each more than 12 h after the previous look).
    for (const iso of ["2026-10-17T00:30:00Z", "2026-10-17T13:00:00Z", "2026-10-17T23:00:00Z"]) {
      at(iso);
      await h.processor.sweep();
      await h.processor.drain();
    }
    expect(h.llm.requests).toHaveLength(0);
    expect(h.mail.replies.map((r) => r.text)).toEqual([ack]);
    // Sunday 09:30: the store is open and the AI answers once.
    at("2026-10-18T06:30:00Z");
    h.llm.push(say("היי דנה, בודקים."));
    await h.processor.sweep();
    await h.processor.drain();
    expect(h.mail.replies.map((r) => r.text)).toEqual([ack, "היי דנה, בודקים."]);
  });

  it("a new message the next night starts a new waiting period and is acknowledged again", async () => {
    await hoursHarness();
    const ack = "קיבלנו את פנייתך ונחזור אלייך בשעות הפעילות שלנו.\nצוות BABITO";
    at("2026-10-14T20:00:00Z"); // Wed 23:00 IDT
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "שלום, איפה ההזמנה שלי?"));
    at("2026-10-15T07:30:00Z"); // Thu 10:30: answered
    h.llm.push(say("היי, בודקים את ההזמנה."));
    await h.processor.sweep();
    await h.processor.drain();
    at("2026-10-15T20:00:00Z"); // Thu 23:00 IDT: a new question
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "עוד שאלה", { id: "wamid.night3" }));
    expect(h.whatsapp.sent.map((m) => m.body)).toEqual([ack, "היי, בודקים את ההזמנה.", ack]);
  });

  it("during business hours nothing changes", async () => {
    await hoursHarness();
    at("2026-10-15T07:30:00Z"); // Thu 10:30
    h.llm.push(say("שלום!"));
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי"));
    expect(h.whatsapp.sent.map((m) => m.body)).toEqual(["שלום!"]);
  });

  it("a chat owned by staff is not affected (staff alerts keep working at night)", async () => {
    await hoursHarness();
    at("2026-10-14T20:00:00Z");
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "היי"));
    const [conv] = await h.q("select id from conversations");
    await h.q("update conversations set mode = 'human', human_since = now(), human_last_activity_at = now() where id = $1", [conv.id]);
    await h.customerSays(textWebhook(CUSTOMER_PHONE, "עוד שאלה", { id: "wamid.n3" }));
    expect(h.notifier.waiting).toHaveLength(1);
  });
});
