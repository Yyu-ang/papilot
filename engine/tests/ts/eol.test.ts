import { expect, it } from "vitest";
import { comparableLines, eolMatch, includesText, sameText, textWithEolOf, withEolOf } from "../../src/core/eol.ts";

it("compares Git's LF text with CRLF text on disk without changing line numbers", () => {
  expect(comparableLines(["a\r\n", "b\n", "c\r", "d"])).toEqual(["a", "b", "c", "d"]);
  expect(sameText(Buffer.from("a\r\nb\r\n"), Buffer.from("a\nb\n"))).toBe(true);
  expect(sameText(Buffer.from("a\r\nb\r\n"), Buffer.from("a\nc\n"))).toBe(false);
  expect(sameText(Buffer.from("a\r\n\0"), Buffer.from("a\n\0")), "binary content must match exactly").toBe(false);
  expect(sameText(null, Buffer.from(""))).toBe(false);
});

it("writes text in the line endings of the file it replaces", () => {
  expect(withEolOf(Buffer.from("a\nb\n"), Buffer.from("x\r\ny\r\n")).toString()).toBe("a\r\nb\r\n");
  expect(withEolOf(Buffer.from("a\nb\r\n"), Buffer.from("x\r\n")).toString()).toBe("a\r\nb\r\n");
  expect(withEolOf(Buffer.from("a\nb\n"), Buffer.from("x\ny\n")).toString()).toBe("a\nb\n");
  expect(withEolOf(Buffer.from("a\n\0"), Buffer.from("x\r\n")).toString(), "binary content stays").toBe("a\n\0");
  expect(textWithEolOf("a\r\nb", "x\ny")).toBe("a\nb");
});

it("matches a model's find text in a file with other line endings", () => {
  expect(eolMatch("a\r\nb\r\n", "a\nb", "a\nc")).toEqual({ find: "a\r\nb", replace: "a\r\nc", at: [0] });
  expect(eolMatch("a\nb\n", "a\r\nb", "c\r\n")).toEqual({ find: "a\nb", replace: "c\n", at: [0] });
  // A CRLF passage in a mostly LF file is found, and its replacement keeps the passage's CRLF.
  const mixed = "one\ntwo\nthree\nfour\nx\r\ny\r\nfive\n";
  expect(eolMatch(mixed, "x\ny", "x\nz")).toEqual({ find: "x\r\ny", replace: "x\r\nz", at: [mixed.indexOf("x")] });
  expect(eolMatch(mixed, "x\r\ny", "x\r\nz").replace, "text found as given keeps its line endings").toBe("x\r\nz");
  // A find that starts with LF never matches the LF half of a CRLF pair.
  const crlf = "Intro.\r\n\\section{B}\r\n";
  expect(eolMatch(crlf, "\n\\section{B}", "\nNew.\n\n\\section{B}")).toEqual({ find: "\r\n\\section{B}", replace: "\r\nNew.\r\n\r\n\\section{B}", at: [6] });
  expect(eolMatch("a\nb\na\nb\n", "a\nb").at, "each occurrence counts").toEqual([0, 4]);
  // Passages that differ only in line endings look the same to a reader without CRs: ambiguous.
  expect(eolMatch("a\nb\nc\r\na\r\nb\r\n", "a\nb").at).toHaveLength(2);
  expect(eolMatch("a\nb\nc\r\na\r\nb\r\n", "a\r\nb").at).toHaveLength(2);
  expect(eolMatch("a\na\na\na\n", "a").at, "counting stops once the match is ambiguous").toHaveLength(2);
  expect(eolMatch("abc", "").at, "an empty find matches nothing").toEqual([]);
  // A passage that mixes line endings within itself still looks like its LF twin.
  expect(eolMatch("A\r\nB\nC\nA\nB\nC", "A\nB\nC").at).toEqual([0, 7]);
  const inner = "Intro.\nA\r\nB\nC\nEnd.\n";
  expect(eolMatch(inner, "A\nB\nC", "A\nB2\nC")).toEqual({ find: "A\r\nB\nC", replace: "A\r\nB2\nC", at: [7] });
  // A trailing CR is the CR of a CRLF only at a line end.
  expect(eolMatch("Sample size = 10\r\n", "Sample size = 1\r", "Sample size = 2\r").at).toEqual([]);
  expect(includesText("Sample size = 10\r\n", "Sample size = 1\r")).toBe(false);
  expect(includesText("Sample size = 1\r\n", "Sample size = 1\r")).toBe(true);
  expect(eolMatch("Intro.\nSome.\nEnd.\n", "Intro.\r\nSome.\r", "Intro.\r\nNew.\r")).toEqual({ find: "Intro.\nSome.", replace: "Intro.\nNew.", at: [0] });
  // Lines copied with the CR of their CRLF still match.
  expect(eolMatch("Other.\r\nSome.\r\nEnd.\r\n", "Other.\r\nSome.\r", "Other.\r\nNew.\r")).toEqual({ find: "Other.\r\nSome.", replace: "Other.\r\nNew.", at: [0] });
  expect(eolMatch("a b", "c").at).toEqual([]);
  expect(eolMatch("a\r\nb\r\n", "a", "a\nc").replace, "single-line text takes the file's line endings").toBe("a\r\nc");
  expect(includesText("a\r\nb\r\n", "a\nb")).toBe(true);
  expect(includesText("a\r\nb\r\n", "a\nc")).toBe(false);
});
