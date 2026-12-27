// Loaded into a gateway by process.e2e.test.ts, to make it fail the way a bug would.
process.stdin.on("data", (command) => {
  if (String(command).includes("reject")) Promise.reject(new Error("unexpected rejection"));
  if (String(command).includes("throw")) {
    setTimeout(() => {
      throw new Error("unexpected exception");
    });
  }
});
