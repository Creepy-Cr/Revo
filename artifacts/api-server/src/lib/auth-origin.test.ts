import { afterEach, describe, expect, it, vi } from "vitest";
import { allowedOrigins } from "./auth";

afterEach(() => vi.unstubAllEnvs());

describe("allowedOrigins", () => {
  it("adds the local addresses during development only", () => {
    vi.stubEnv("APP_ORIGINS", "https://therevo.xyz");
    vi.stubEnv("NODE_ENV", "development");
    expect(allowedOrigins()).toContain("http://localhost:5173");
    vi.stubEnv("NODE_ENV", "production");
    expect(allowedOrigins()).toEqual(["https://therevo.xyz"]);
  });

  it("keeps the configured order, because the first origin is named in the sign-in message", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_ORIGINS", " https://therevo.xyz/ , https://www.therevo.xyz");
    expect(allowedOrigins()).toEqual(["https://therevo.xyz", "https://www.therevo.xyz"]);
  });

  it("ignores wildcards, other schemes and anything that is not a URL", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_ORIGINS", "*,therevo.xyz,javascript:alert(1),ftp://therevo.xyz,");
    expect(allowedOrigins()).toEqual([]);
  });
});
