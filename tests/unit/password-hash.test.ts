import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "../../src/services/auth.service.js";

describe("password hashing", () => {
  it("accepts hashes made by bcryptjs, which stored them before the native library", async () => {
    // Made with bcryptjs 3.0.3 at cost 10. The second password is multi-byte.
    const stored = [
      ["correct-horse-battery", "$2b$10$TN.pA1hDQfTDh/b4upnlPekP.rzoKnpqo4zhiJR4gaRoKx76hd2NO"],
      ["pässwörd-ключ-鍵-0123", "$2b$10$Rydp8yrm7m5Q9ip0nhKGS.Klxmd/5fBVH1FtuNLBvHCS0s26XvhA6"],
    ];
    for (const [password, hash] of stored) {
      expect(await verifyPassword(password, hash)).toBe(true);
      expect(await verifyPassword(`${password}!`, hash)).toBe(false);
    }
  });

  it("does not block the event loop while many people sign in at once", async () => {
    const hash = await hashPassword("correct-horse-battery");
    let longestGapMs = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      longestGapMs = Math.max(longestGapMs, now - last);
      last = now;
    }, 5);
    try {
      await Promise.all(Array.from({ length: 20 }, () => verifyPassword("wrong-password", hash)));
      // One more turn, so a gap still open when the hashing ended is counted.
      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      clearInterval(timer);
    }
    // Hashing on the event loop gave gaps of about two seconds here. The limit is far
    // above what a busy CI machine adds.
    expect(longestGapMs).toBeLessThan(300);
  });
});
