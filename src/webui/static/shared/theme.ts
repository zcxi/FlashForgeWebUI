/** @fileoverview Shared default theme and compatibility with the former default palette. */

export interface ThemeColors {
  primary: string;
  secondary: string;
  background: string;
  surface: string;
  text: string;
}

export const DEFAULT_WEBUI_THEME: ThemeColors = {
  primary: '#2357b4',
  secondary: '#173d81',
  background: '#f4f7fb',
  surface: '#ffffff',
  text: '#17263b',
};

const LEGACY_WEBUI_THEME: ThemeColors = {
  primary: '#4285f4',
  secondary: '#357abd',
  background: '#121212',
  surface: '#1e1e1e',
  text: '#e0e0e0',
};

export function effectiveWebUITheme(theme: ThemeColors): ThemeColors {
  const keys = Object.keys(LEGACY_WEBUI_THEME) as Array<keyof ThemeColors>;
  return keys.every((key) => theme[key].toLowerCase() === LEGACY_WEBUI_THEME[key])
    ? DEFAULT_WEBUI_THEME
    : theme;
}
