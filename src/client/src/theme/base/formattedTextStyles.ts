/** Base theme owns shared presentation; components retain behavior. */
import katexCss from "katex/dist/katex.min.css?inline";
import formattedTextCss from "./formattedText.css?inline";
import { baseThemeStyles } from "./styles";

// Font faces are registered once in main.ts; shadow roots only need the rules.
const katexComponentCss = katexCss.replaceAll(/@font-face\s*{[^}]*}/g, "");

export const formattedTextStyles = baseThemeStyles(`${katexComponentCss}\n${formattedTextCss}`);
