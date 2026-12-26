import { getHeapStatistics } from "node:v8";

// Test stand-in for the process that checks attachments. The first cell of the file says how it misbehaves.
process.on("message", ({ content }) => {
  const behaviour = Buffer.from(content.subarray(0, 20)).toString("latin1").split(",")[0];
  if (behaviour === "exit") process.exit(0);
  // Without a memory limit it does not fill the host. It hangs instead, and the test sees that.
  if (behaviour === "exhaust" && getHeapStatistics().heap_size_limit < 700_000_000) {
    for (const kept = []; ; ) kept.push(new Array(10_000).fill(kept.length));
  }
  for (;;);
});
process.send({ ready: true });
