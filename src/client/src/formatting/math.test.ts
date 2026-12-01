// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { toSafeMarkdownHtml } from "./markdown";

function render(source: string): string {
  return toSafeMarkdownHtml(source);
}

describe("chat math", () => {
  it("accepts inline math next to common punctuation", () => {
    expect(render("Euler's identity ($e^{i\\pi}+1=0$).")).toContain('class="katex"');
  });

  it("does not parse currency-like or mixed currency and math text as one formula", () => {
    expect(render("The plans cost $10 and $20.")).not.toContain('class="katex"');
    expect(render("The plans cost $10 and $")).not.toContain('class="katex"');

    const mixed = render("It costs $10; equation $x$.");
    expect(mixed).toContain("It costs $10; equation");
    expect(mixed.match(/class="katex"/g)).toHaveLength(1);
    expect(mixed).toMatch(/<span[^>]*>x<\/span>/u);
  });

  it("requires an opening boundary even after formatted Markdown", () => {
    expect(render("a$x$")).not.toContain('class="katex"');
    expect(render("**foo**$x$")).not.toContain('class="katex"');
    expect(render("`code`$x$")).not.toContain('class="katex"');
    expect(render("**foo** $x$")).toContain('class="katex"');
    expect(render("foo $x$")).toContain('class="katex"');
  });

  it("leaves math delimiters inside code untouched", () => {
    const inlineCode = render("`$E = mc^2$`");
    const codeBlock = render("```text\n$$\nE = mc^2\n$$\n```");

    expect(inlineCode).not.toContain('class="katex"');
    expect(inlineCode).toContain("<code>$E = mc^2$</code>");
    expect(codeBlock).not.toContain('class="katex"');
    expect(codeBlock).toContain("E = mc^2");
  });

  it("leaves incomplete streaming formulas as source text", () => {
    const html = render("Computing $\\sqrt{x");

    expect(html).not.toContain('class="katex"');
    expect(html).toContain("$\\sqrt{x");
  });

  it("falls back to escaped source when KaTeX rejects malformed or excessive input", () => {
    const malformed = render("$\\frac{1}{$");
    const deeplyNested = render(`$${"{".repeat(2_000)}x${"}".repeat(2_000)}$`);
    const oversized = render(`$${"x".repeat(4_097)}$`);

    expect(malformed).not.toContain('class="katex"');
    expect(malformed).toContain("$\\frac{1}{$");
    expect(deeplyNested).not.toContain('class="katex"');
    expect(oversized).not.toContain('class="katex"');
  });

  it("caps layout sizes and does not trust commands that create arbitrary links", () => {
    const oversizedRule = render("$\\rule{1000000000em}{1000000000em}$");
    const untrustedLink = render("$\\href{javascript:alert(1)}{click}$");

    expect(oversizedRule).toContain("border-right-width: 50em");
    expect(oversizedRule).not.toContain("1000000000em");
    expect(untrustedLink).not.toContain('href="javascript:');
    expect(untrustedLink).not.toContain("<a ");
  });
});
