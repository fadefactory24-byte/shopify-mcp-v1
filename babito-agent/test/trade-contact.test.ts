import { describe, expect, it } from "vitest";
import { skipReason } from "../src/email/channel.js";

describe("companies we buy from", () => {
  const base = { id: "1", conversationId: null, subject: "מחיר סיטונאי", fromAddress: "service@davron.co.il", fromName: null, receivedAt: "", text: "שלום", hasAttachments: false, headers: {} };
  it("their emails are left for the owner", () => {
    expect(skipReason(base, "support@mybabito.com")).toBe("trade_contact");
    expect(skipReason({ ...base, fromAddress: "sales@mail.davron.co.il" }, "support@mybabito.com")).toBe("trade_contact");
  });
  it("a similar address is still a customer", () => {
    expect(skipReason({ ...base, fromAddress: "dana@notdavron.co.il" }, "support@mybabito.com")).toBeNull();
  });
});
