import katex from "katex";
import type { Token } from "marked";
import type { MarkdownExtensionContribution, MarkdownExtensionToken } from "../../../shared/markdownTypes";

/** The built-in math tokenizer can inspect preceding native tokens; plugins cannot. */
export interface ContextualMarkdownExtension extends Omit<MarkdownExtensionContribution, "tokenize"> {
  tokenize(source: string, tokens: readonly Token[]): MarkdownExtensionToken | undefined;
}

const inlineMathRule = /^(\${1,2})(?!\$)((?:\\.|[^\\\n$])+?)\1(?=[\s?!.,:;)\]}…？！。，：；]|$)/;
const inlineMathSearchRule = /(\${1,2})(?!\$)((?:\\.|[^\\\n$])+?)\1(?=[\s?!.,:;)\]}…？！。，：；]|$)/g;
const blockMathRule = /^(\${2})\n((?:\\[^]|[^\\])+?)\n\1(?:\n|$)/;
const inlineOpeningBoundary = /[\s([{'"“‘]/;
const currencyLikeMath = /^\s*\d[\d,.]*(?:[;,:]?\s+)[A-Za-z]/;
const MAX_MATH_SOURCE_LENGTH = 4_096;

export const mathExtensions: readonly ContextualMarkdownExtension[] = [
  {
    id: "pi-web:inline-math",
    level: "inline",
    start: findInlineMathStart,
    tokenize(source, tokens) {
      if (!hasInlineOpeningBoundary(tokens)) return;
      const match = inlineMathRule.exec(source);
      if (match?.[1] === undefined || match[2] === undefined || isCurrencyLike(match[2])) return;
      return { raw: match[0], text: match[2].trim(), data: match[1].length === 2 };
    },
    render: renderMath,
  },
  {
    id: "pi-web:block-math",
    level: "block",
    start: () => undefined,
    tokenize(source) {
      const match = blockMathRule.exec(source);
      if (match?.[2] === undefined) return;
      return { raw: match[0], text: match[2].trim(), data: true };
    },
    render: renderMath,
  },
];

function findInlineMathStart(source: string): number | undefined {
  inlineMathSearchRule.lastIndex = 0;
  for (const match of source.matchAll(inlineMathSearchRule)) {
    const index = match.index;
    const body = match[2];
    if (body === undefined || isCurrencyLike(body)) continue;
    if (index === 0 || inlineOpeningBoundary.test(source[index - 1] ?? "")) return index;
  }
  return undefined;
}

function hasInlineOpeningBoundary(tokens: readonly Token[]): boolean {
  const previous = tokens[tokens.length - 1];
  if (previous === undefined) return true;
  const text: unknown = Reflect.get(previous, "text");
  const precedingContent = typeof text === "string" ? text : previous.raw;
  const lastCharacter = precedingContent.at(-1);
  return lastCharacter !== undefined && inlineOpeningBoundary.test(lastCharacter);
}

function isCurrencyLike(body: string): boolean {
  return currencyLikeMath.test(body);
}

function renderMath(token: MarkdownExtensionToken): string {
  if (token.text.length > MAX_MATH_SOURCE_LENGTH) return escapeHtml(token.raw);
  try {
    return katex.renderToString(token.text, {
      displayMode: token.data === true,
      maxExpand: 1_000,
      maxSize: 50,
      strict: "ignore",
      throwOnError: true,
      trust: false,
    });
  } catch {
    return escapeHtml(token.raw);
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
