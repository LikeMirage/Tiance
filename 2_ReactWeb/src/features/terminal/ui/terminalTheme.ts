import type { ITheme, Terminal } from "@xterm/xterm";
import { toOpaqueHex } from "../../../shared/theme/themeColorValue";

// The dock paints the editor surface once. With a wallpaper, xterm still needs
// its underlying RGB for contrast, inverse text and selection blending.
function terminalBackground(editor: string, base: string) {
  const surface = editor === "transparent" ? base : editor;
  const rgb = toOpaqueHex(surface);
  return rgb ? rgb + "00" : surface;
}

export function terminalTheme(style: Pick<CSSStyleDeclaration, "getPropertyValue">): ITheme {
  const token = (name: string) => style.getPropertyValue(name).trim();
  return {
    background: terminalBackground(token("--editor-background"), token("--app-background-base")),
    foreground: token("--editor-foreground"),
    cursor: token("--color-accent"),
    cursorAccent: token("--color-text-selection-text"),
    selectionBackground: token("--color-text-selection-bg"),
    selectionForeground: token("--color-text-selection-text"),
    scrollbarSliderBackground: token("--scrollbar-thumb"),
    scrollbarSliderHoverBackground: token("--scrollbar-thumb-hover"),
    scrollbarSliderActiveBackground: token("--color-accent"),
    red: token("--color-danger"),
    green: token("--color-success"),
    yellow: token("--color-warning"),
    brightRed: token("--color-danger-text"),
    brightGreen: token("--color-success-text"),
    brightYellow: token("--color-warning-text"),
  };
}

export function followTerminalTheme(terminal: Terminal) {
  const root = document.documentElement;
  const observer = new MutationObserver(() => {
    const theme = terminalTheme(getComputedStyle(root));
    const current = terminal.options.theme;
    if (Object.keys(theme).some(key => theme[key as keyof ITheme] !== current?.[key as keyof ITheme])) {
      terminal.options.theme = theme;
    }
  });
  // Editing the current theme can change tokens without changing its id or mode.
  observer.observe(root, { attributeFilter: ["data-theme", "style"] });
  return () => observer.disconnect();
}
