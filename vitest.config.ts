import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: ["test/**/*.test.ts"],
        // Day boundaries ("today", the daily cost cap) follow the process time zone.
        env: { TZ: "UTC" },
    },
});
