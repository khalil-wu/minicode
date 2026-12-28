import { expect, it } from "vitest";
import { remoteHostColors } from "./remote-host-colors";

it("matches desktop FmcO.W for single hosts, mixed catalogs and repeated IDs", () => {
  expect(remoteHostColors([])).toEqual({});
  expect(remoteHostColors(["new"])).toEqual({ new: "#12bde8" });
  expect(remoteHostColors(["one", "remote-ssh-codex-managed:test"])).toEqual({ one: "#6ebda1", "remote-ssh-codex-managed:test": "#8e9dff" });
  expect(remoteHostColors(["b", "a", "c"])).toEqual({ a: "#c8a567", b: "#12bde8", c: "#b390ff" });
  const ids = Object.freeze(["d", "b", "b", "e", "a"]);
  expect(remoteHostColors(ids)).toEqual({ a: "#cea26a", b: "#25c2c3", d: "#57b0ff", e: "#c38aff" });
});
