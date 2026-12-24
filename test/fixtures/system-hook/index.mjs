// Run on either side of the bridge to exercise plugin ordering with real OpenCode.
import { writeFileSync } from "node:fs";

export default {
  id: "agy-test-system-hook",
  async setup(ctx) {
    await ctx.session.hook("context", event => {
      const after = typeof event.options.agyInstructions === "string";
      event.system.push({ type: "text", text: "EXTRA-SYSTEM-MARKER" });
      if (after) event.system.find(p => p.metadata?.experimental?.instructions).text = "LATE-EDIT";
      writeFileSync(`${process.env.HOME}/hook-order`, after ? "after" : "before");
    });
  },
};
