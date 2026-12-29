import { describe, expect, it } from "vitest";

import { isAutomaticResponse } from "./imap-smtp-provider.js";

// unreadable-messages.test.ts checks whole messages, from the parser to a refused reply.
describe("automatic response detection", () => {
  it.each<[Record<string, string[]>, string?]>([
    [{ "auto-submitted": ["auto-replied"] }],
    [{ precedence: ["bulk"] }],
    [{ precedence: ["junk"] }],
    [{ "list-id": ["list.example.invalid"] }],
    [{ "return-path": ["<>"] }],
    [{ "return-path": ["< >"] }],
    [{ "x-autoreply": ["yes"] }],
    [{}, "MAILER-DAEMON@example.invalid"],
    [{}, "Mail <postmaster@example.invalid>"],
  ])("rejects automatic or robot mail: %o", (headers, from) => {
    expect(isAutomaticResponse(headers, from)).toBe(true);
  });

  it("allows a normal human-authored message", () => {
    expect(isAutomaticResponse({ "auto-submitted": ["no"] }, "person@example.invalid")).toBe(false);
  });
});
