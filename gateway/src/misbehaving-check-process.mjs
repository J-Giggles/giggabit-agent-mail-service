// Test stand-in for the process that checks attachments. The first cell of the file says how it misbehaves.
process.on("message", ({ content }) => {
  const behaviour = Buffer.from(content.subarray(0, 20)).toString("latin1").split(",")[0];
  if (behaviour === "exit") process.exit(0);
  if (behaviour === "hang") for (;;);
  if (behaviour === "exhaust") for (const kept = []; ; ) kept.push(new Array(10_000).fill(kept.length));
});
process.send({ ready: true });
