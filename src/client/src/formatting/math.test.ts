import { Marked } from "marked";
import { describe, expect, it } from "vitest";
import { mathExtension } from "./math";

const markdown = new Marked(mathExtension());

function render(source: string): string {
  return markdown.parse(source, { async: false, breaks: true, gfm: true });
}

describe("mathExtension", () => {
  it("renders inline and display LaTeX with accessible MathML", () => {
    const inline = render("Einstein wrote $E = mc^2$.");
    const display = render("$$\n\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}\n$$");

    expect(inline).toContain('class="katex"');
    expect(inline).toContain('<annotation encoding="application/x-tex">E = mc^2</annotation>');
    expect(display).toContain('class="katex-display"');
    expect(display).toContain('display="block"');
  });

  it("accepts inline math next to common punctuation", () => {
    expect(render("Euler's identity ($e^{i\\pi}+1=0$).")).toContain('class="katex"');
  });

  it("does not parse currency-like or mixed currency and math text as one formula", () => {
    expect(render("The plans cost $10 and $20.")).not.toContain('class="katex"');
    expect(render("The plans cost $10 and $")).not.toContain('class="katex"');

    const mixed = render("It costs $10; equation $x$.");
    expect(mixed).toContain("It costs $10; equation");
    expect(mixed.match(/class="katex"/g)).toHaveLength(1);
    expect(mixed).toContain('<annotation encoding="application/x-tex">x</annotation>');
  });

  it("requires an opening boundary even after formatted Markdown", () => {
    expect(render("a$x$")).not.toContain('class="katex"');
    expect(render("**foo**$x$")).not.toContain('class="katex"');
    expect(render("`code`$x$")).not.toContain('class="katex"');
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

    expect(oversizedRule).toContain("width:50em");
    expect(oversizedRule).not.toContain("width:1000000000em");
    expect(untrustedLink).not.toContain('href="javascript:');
    expect(untrustedLink).not.toContain("<a ");
  });
});
