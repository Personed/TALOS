import { expect, test } from "bun:test";
import { linkParts } from "../src/lib/text-links";

test("only closing parentheses belonging to the URL stay in the link", () => {
  for (const url of ["https://example.org/a(b)/c", "https://example.org/a(b(c))", "https://example.org/a(b)"]) {
    expect(linkParts(`(${url}).`)).toEqual([{ text: "(" }, { text: url, href: url }, { text: ")." }]);
  }
});
