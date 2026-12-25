import { describe, expect, it, vi } from "vitest";

import { TailscaleCliVerifier } from "./tailnet.js";

describe("Tailnet source seam", () => {
  it("resolves a stable node identity with tailscale whois and rejects non-tailnet peers", async () => {
    const lookup = vi.fn(async () =>
      JSON.stringify({
        Node: {
          StableID: "nExampleNode1CNTRL",
          Name: "mail-host.example.ts.net.",
        },
      }),
    );
    const lookupLocal = vi.fn(async () =>
      JSON.stringify({ Self: { ID: "nExampleNode1CNTRL", DNSName: "mail-host.example.ts.net." } }),
    );
    const verifier = new TailscaleCliVerifier({ lookup, lookupLocal });

    await expect(verifier.identify("100.64.0.10")).resolves.toEqual({
      nodeId: "nExampleNode1CNTRL",
      nodeName: "mail-host.example.ts.net",
    });
    expect(lookup).toHaveBeenCalledWith("100.64.0.10");
    await expect(verifier.identifyLocal()).resolves.toEqual({
      nodeId: "nExampleNode1CNTRL",
      nodeName: "mail-host.example.ts.net",
    });
    expect(lookupLocal).toHaveBeenCalledOnce();

    await expect(verifier.identify("127.0.0.1")).rejects.toThrow("tailnet peer");
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("names the person and device of an untagged peer, with IDs larger than a number can hold", async () => {
    const answer = (change: Record<string, unknown>, profile: Record<string, unknown> = {}) => new TailscaleCliVerifier({
      lookup: async () => JSON.stringify({
        Node: { StableID: "nPhone11CNTRL", Name: "phone.example.ts.net.", ...change }, UserProfile: { ID: "BIG", LoginName: "operator@example.com", ...profile },
      }).replace('"BIG"', "9223372036854775807"),
    });
    await expect(answer({}).identifyPerson("100.64.0.9")).resolves.toEqual({
      nodeId: "nPhone11CNTRL", userId: "9223372036854775807", device: "phone.example.ts.net", person: "operator@example.com",
    });
    for (const [node, profile] of [[{ Tags: ["tag:server"] }, {}], [{}, { ID: 0 }], [{}, { ID: null }], [{ StableID: "" }, {}]]) {
      await expect(answer(node!, profile).identifyPerson("100.64.0.9")).rejects.toThrow("not a device of a person");
    }
    for (const address of ["127.0.0.1", "192.168.1.2", "100.128.0.1", "::1"]) {
      await expect(answer({}).identifyPerson(address)).rejects.toThrow("tailnet peer");
      expect(answer({}).isPeer(address)).toBe(false);
    }
    expect([answer({}).isPeer("::ffff:100.64.0.9"), answer({}).isPeer("fd7a:115c:a1e0::1")]).toEqual([true, true]);
  });
});
