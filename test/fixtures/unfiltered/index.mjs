// Test-only baseline: skip the context filter but keep the real provider and all other hooks.
import bridge from "../../../dist/plugin.js";

export default {
  ...bridge,
  setup(ctx) {
    const session = {
      ...ctx.session,
      hook(kind, ...args) {
        if (kind === "context") return { dispose: async () => {} };
        return ctx.session.hook(kind, ...args);
      },
    };
    return bridge.setup({ ...ctx, session });
  },
};
