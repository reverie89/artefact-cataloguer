import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

import { invoke } from "@tauri-apps/api/core";
import { checkForUpdate, openReleasesPage, parseVersion, updateIsNewer } from "./updateCheck";

describe("checkForUpdate", () => {
  beforeEach(() => vi.mocked(invoke).mockClear());

  it("returns the newer version string from Rust", async () => {
    vi.mocked(invoke).mockResolvedValueOnce("1.6.0");
    await expect(checkForUpdate()).resolves.toBe("1.6.0");
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("check_for_update");
  });

  it("returns null when the release is not newer", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(null);
    await expect(checkForUpdate()).resolves.toBeNull();
  });

  it("rejects a non-conforming payload instead of casting", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ version: "1.6.0" });
    await expect(checkForUpdate()).rejects.toThrow();
  });

  it("propagates network failures", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("offline"));
    await expect(checkForUpdate()).rejects.toThrow("offline");
  });
});

describe("openReleasesPage", () => {
  it("invokes the Rust opener command", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    await openReleasesPage();
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("open_releases_page");
  });
});

describe("parseVersion", () => {
  it("parses plain and v-prefixed versions", () => {
    expect(parseVersion("1.5.0")).toEqual({ major: 1, minor: 5, patch: 0 });
    expect(parseVersion("v2.10.3")).toEqual({ major: 2, minor: 10, patch: 3 });
    expect(parseVersion(" 0.1.2 ")).toEqual({ major: 0, minor: 1, patch: 2 });
  });

  it("rejects malformed input", () => {
    expect(parseVersion("")).toBeNull();
    expect(parseVersion("not-a-version")).toBeNull();
    expect(parseVersion("v1.6")).toBeNull();
    expect(parseVersion("1.6.0-beta.1")).toBeNull();
  });
});

describe("updateIsNewer", () => {
  it("flags only strictly newer known releases", () => {
    expect(updateIsNewer("1.6.0", "1.5.0")).toBe(true);
    expect(updateIsNewer("1.5.1", "1.5.0")).toBe(true);
    expect(updateIsNewer("2.0.0", "1.9.9")).toBe(true);
    expect(updateIsNewer("1.5.0", "1.5.0")).toBe(false);
    expect(updateIsNewer("1.4.9", "1.5.0")).toBe(false);
  });

  it("accepts the v prefix on either side", () => {
    expect(updateIsNewer("v1.6.0", "1.5.0")).toBe(true);
    expect(updateIsNewer("1.6.0", "v1.5.0")).toBe(true);
    expect(updateIsNewer("v1.5.0", "v1.5.0")).toBe(false);
  });

  it("never flags on unparseable input", () => {
    expect(updateIsNewer("", "1.5.0")).toBe(false);
    expect(updateIsNewer("1.6.0", "")).toBe(false);
    expect(updateIsNewer("junk", "1.5.0")).toBe(false);
  });
});
