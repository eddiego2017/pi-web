import katex from "katex";
import type { MarkedExtension, Token, Tokens } from "marked";

interface MathToken extends Tokens.Generic {
  type: "inlineMath" | "blockMath";
  raw: string;
  text: string;
  displayMode: boolean;
}

const inlineMathRule = /^(\${1,2})(?!\$)((?:\\.|[^\\\n$])+?)\1(?=[\s?!.,:;)\]}…？！。，：；]|$)/;
const inlineMathSearchRule = /(\${1,2})(?!\$)((?:\\.|[^\\\n$])+?)\1(?=[\s?!.,:;)\]}…？！。，：；]|$)/g;
const blockMathRule = /^(\${2})\n((?:\\[^]|[^\\])+?)\n\1(?:\n|$)/;
const inlineOpeningBoundary = /[\s([{'"“‘]/;
const currencyLikeMath = /^\s*\d[\d,.]*(?:[;,:]?\s+)[A-Za-z]/;
const MAX_MATH_SOURCE_LENGTH = 4_096;

export function mathExtension(): MarkedExtension {
  return {
    extensions: [
      {
        name: "inlineMath",
        level: "inline",
        start: findInlineMathStart,
        tokenizer(source, tokens) {
          if (!hasInlineOpeningBoundary(tokens)) return;
          const match = inlineMathRule.exec(source);
          if (match?.[1] === undefined || match[2] === undefined || isCurrencyLike(match[2])) return;
          return mathToken("inlineMath", match[0], match[2], match[1].length === 2);
        },
        renderer: renderMath,
      },
      {
        name: "blockMath",
        level: "block",
        tokenizer(source) {
          const match = blockMathRule.exec(source);
          if (match?.[1] === undefined || match[2] === undefined) return;
          return mathToken("blockMath", match[0], match[2], true);
        },
        renderer: renderMath,
      },
    ],
  };
}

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

function hasInlineOpeningBoundary(tokens: Token[]): boolean {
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

function mathToken(type: MathToken["type"], raw: string, text: string, displayMode: boolean): MathToken {
  return { type, raw, text: text.trim(), displayMode };
}

function renderMath(token: Tokens.Generic): string {
  if (!isMathToken(token)) return "";
  if (token.text.length > MAX_MATH_SOURCE_LENGTH) return escapeHtml(token.raw);
  try {
    return katex.renderToString(token.text, {
      displayMode: token.displayMode,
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

function isMathToken(token: Tokens.Generic): token is MathToken {
  return (token.type === "inlineMath" || token.type === "blockMath")
    && typeof token["text"] === "string"
    && typeof token["displayMode"] === "boolean";
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
