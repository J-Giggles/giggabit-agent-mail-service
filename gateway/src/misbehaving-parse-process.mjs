// Test stand-in for the parser process. It misbehaves when a message asks it to, and otherwise parses normally.

process.on("message", ({ source }) => {
  const behaviour = /^X-Test-Parser: (\w+)/m.exec(Buffer.from(source.subarray(0, 200)).toString("latin1"))?.[1];
  if (behaviour === "fail") throw new Error("synthetic parser failure");
  if (behaviour === "hang") for (;;);
  if (behaviour === "exhaust") for (const kept = []; ; ) kept.push(new Array(10_000).fill(kept.length));
});
await import("./message-parse-process.ts");
