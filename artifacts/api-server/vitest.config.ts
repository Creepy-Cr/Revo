import { defineConfig } from "vitest/config";

/** Placeholders the modules require at load time. No test calls a model. */
export const testEnv = {
  OPENAI_API_KEY: "test-only-not-a-key",
  CUSTODY_MASTER_SECRET: "test-only-custody-master-secret",
};

export default defineConfig({ test: { env: testEnv } });
