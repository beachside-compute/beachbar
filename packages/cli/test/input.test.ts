import { describe, expect, test } from "bun:test";

import { readText, splitChannel } from "../src/input";

const noStdin = { stdin: () => Promise.resolve("") };

describe("splitChannel", () => {
  test("a lone argument is the text without --file", () => {
    expect(splitChannel(["hello"], false)).toEqual([null, ["hello"]]);
  });

  test("a lone argument is the channel with --file", () => {
    expect(splitChannel(["ops"], true)).toEqual(["ops", []]);
  });

  test("channel then text", () => {
    expect(splitChannel(["ops", "hello", "there"], false)).toEqual(["ops", ["hello", "there"]]);
  });

  test("stdin dash is never a channel", () => {
    expect(splitChannel(["-"], false)).toEqual([null, ["-"]]);
  });

  test("channel then stdin dash", () => {
    expect(splitChannel(["ops", "-"], false)).toEqual(["ops", ["-"]]);
  });

  test("--file with text arguments is left for readText to refuse", () => {
    expect(splitChannel(["ops", "hello"], true)).toEqual([null, ["ops", "hello"]]);
  });
});

describe("readText", () => {
  test("a missing --file is a usage error, not an internal one", async () => {
    const failure = await readText([], "/nonexistent/beachbar.txt", noStdin, "message").catch(
      (cause: unknown) => cause,
    );

    expect(failure).toMatchObject({ code: "INVALID", reason: "usage" });
  });
});
