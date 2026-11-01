// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { marked } from "marked";
import { toSafeMarkdownHtml } from "./markdown";
import { PLAIN_CODE_BLOCK_POLICY } from "./codeBlockPolicy";

const workspace = { machineId: "remote /1", projectId: "p", workspaceId: "w", root: "/srv/work" };

afterEach(() => { document.body.replaceChildren(); });

function root(html: string): HTMLDivElement {
  const element = document.createElement("div");
  element.innerHTML = html;
  return element;
}

it("preserves accessible math through sanitization without making Markdown or TeX commands trusted", () => {
  const source = [
    "**Formula:** $E = mc^2$.",
    "$$\n\\int_0^1 x^2\\,dx = \\frac{1}{3}\n$$",
    '<img src="x" onerror="alert(1)"><script>alert(1)</script>',
    "[unsafe](javascript:alert%281%29) [safe](https://example.test)",
    "$\\href{javascript:alert(1)}{click}$ $\\htmlClass{injected}{x}$ $\\includegraphics{https://example.test/track.png}$",
  ].join("\n\n");
  const element = root(toSafeMarkdownHtml(source));

  expect(element.querySelector("strong")?.textContent).toBe("Formula:");
  expect(element.querySelector("math annotation")?.textContent).toBe("E = mc^2");
  expect(element.querySelector('math[display="block"] annotation')?.textContent).toBe("\\int_0^1 x^2\\,dx = \\frac{1}{3}");
  expect(element.querySelector("script, img, iframe, .injected")).toBeNull();
  expect(element.textContent).toContain('<img src="x" onerror="alert(1)">');
  expect([...element.querySelectorAll("a")].map((anchor) => anchor.getAttribute("href"))).toEqual([null, "https://example.test"]);
  expect(element.querySelector<HTMLAnchorElement>("a[href]")?.rel).toBe("noreferrer noopener");
  expect([...element.querySelectorAll("*")].some((node) => [...node.attributes].some((attribute) => attribute.name.startsWith("on")))).toBe(false);
});

it("keeps rejected math source inert after the Markdown sanitizer", () => {
  const source = '$\\frac{<img src=x onerror=alert(1)>}{$';
  const element = root(toSafeMarkdownHtml(source));
  expect(element.querySelector("img, math")).toBeNull();
  expect(element.textContent).toContain(source);
});

it("keeps math alongside workspace image consent, download links and independent code-block policies", () => {
  const source = '$x^2$ ![inside](image.png) ![outside](/tmp/image.png) ![remote](https://example.test/image.png) [download](result.txt)\n\n```text\n$literal$\n```';
  const plain = toSafeMarkdownHtml(source, workspace, "math-policy", false, PLAIN_CODE_BLOCK_POLICY);
  const element = root(plain);
  expect(element.querySelector("math annotation")?.textContent).toBe("x^2");
  expect(element.querySelector(".plain-code-block")?.textContent).toBe("$literal$\n");
  expect(element.querySelectorAll("math")).toHaveLength(1);
  expect(element.querySelector("pre, button")).toBeNull();
  const images = element.querySelectorAll("pi-web-markdown-image");
  expect(images).toHaveLength(2);
  expect(images[0]?.hasAttribute("outside")).toBe(false);
  expect(images[1]?.hasAttribute("outside")).toBe(true);
  expect([...images].every((image) => image.hasAttribute("loading-disabled"))).toBe(true);
  expect(element.querySelector("img")?.hasAttribute("src")).toBe(false);
  expect(element.querySelector("a")?.getAttribute("data-workspace-file")).toBe("result.txt");

  const enhanced = root(toSafeMarkdownHtml(source, workspace, "math-policy", true));
  expect(enhanced.querySelector("math annotation")?.textContent).toBe("x^2");
  expect(enhanced.querySelector("pre code")?.textContent).toBe("$literal$\n");
  expect(enhanced.querySelector(".code-copy-button")).not.toBeNull();
  expect(enhanced.querySelector("img")?.getAttribute("src")).toBe("https://example.test/image.png");
  expect(enhanced.querySelector("pi-web-markdown-image")?.hasAttribute("loading-disabled")).toBe(false);
  expect(toSafeMarkdownHtml(source, workspace, "math-policy", false, PLAIN_CODE_BLOCK_POLICY)).toBe(plain);
});

it("does not register chat math on the shared Markdown parser used by plugins", () => {
  const source = "Chat-only $x + y$ extension";
  expect(root(toSafeMarkdownHtml(source)).querySelector("math")).not.toBeNull();
  const plugin = root(marked.parse(source, { async: false }));
  expect(plugin.querySelector("math")).toBeNull();
  expect(plugin.textContent).toContain(source);
});
