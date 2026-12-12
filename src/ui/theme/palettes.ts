import type { ThemeStyle } from '../../contracts/preferences.ts';

export type ThemeMode = 'dark' | 'light';
export type { ThemeStyle };

export const PALETTES = {
  dark: {
    scheme: 'dark',
    page: '#121315',
    background: '#18191b',
    card: '#1f2023',
    'card-end': '#1f2023',
    foreground: '#eceef1',
    chip: '#b0b5be',
    muted: '#9ca2ad',
    subtle: '#9399a5',
    label: '#b4b9c2',
    hover: '#2b2d32',
    'hover-text': '#f0f2f5',
    accent: '#85a8ff',
    emphasis: '#dbe5ff',
    border: '#32353b',
    separator: '#ffffff12',
    track: '#ffffff16',
    control: '#26282c',
    'control-text': '#c5cad3',
    menu: '#1f2023',
    selected: '#31343a',
    ring: '#9fadc7',
    'ring-track': '#494e58',
    dot: '#767b84',
    success: '#85b89a',
    warning: '#d9b173',
    danger: '#e89393',
    shadow: '#0007',
  },
  light: {
    scheme: 'light',
    page: '#f4f5f7',
    background: '#f8f9fa',
    card: '#ffffff',
    'card-end': '#ffffff',
    foreground: '#1c2028',
    chip: '#49515f',
    muted: '#58606f',
    subtle: '#5e6776',
    label: '#4d5563',
    hover: '#e6e9ef',
    'hover-text': '#141820',
    accent: '#315fc4',
    emphasis: '#284e9b',
    border: '#d6dbe3',
    separator: '#141c2b16',
    track: '#e2e6ed',
    control: '#eef0f4',
    'control-text': '#343c4a',
    menu: '#ffffff',
    selected: '#dfe4ec',
    ring: '#4667a0',
    'ring-track': '#c5cedd',
    dot: '#6e7787',
    success: '#347451',
    warning: '#8b601b',
    danger: '#b13c3c',
    shadow: '#14234020',
  },
} as const;

export const SPECTRUM_PALETTES = {
  dark: {
    scheme: 'dark',
    page: '#050506',
    background: '#09090B',
    card: '#141414',
    'card-end': '#161618',
    inset: '#1E1E20',
    foreground: '#FAFAFA',
    chip: '#D4D4D8',
    muted: '#A1A1AA',
    subtle: '#9898A2',
    label: '#D4D4D8',
    hover: '#27272A',
    'hover-text': '#FFFFFF',
    accent: '#5B9BFF',
    emphasis: '#93C5FD',
    border: '#27272A',
    separator: '#FFFFFF12',
    track: '#242428',
    control: '#1E1E20',
    'control-text': '#E4E4E7',
    menu: '#1E1E20',
    selected: '#2C2C30',
    ring: '#5B9BFF',
    'ring-track': '#27272A',
    dot: '#71717A',
    success: '#3ED17A',
    warning: '#FBBC04',
    danger: '#F87166',
    shadow: '#000000A8',
    'g-blue': '#4285f4',
    'g-green': '#34a853',
    'g-yellow': '#fbbc04',
    'g-red': '#ea4335',
    'g-cyan': '#24c1e0',
    'g-purple': '#a162f7',
    'g-orange': '#fa903e',
    'g-teal': '#2dd4bf',
    'spectrum-grad': 'linear-gradient(90deg, #4285f4 0%, #34a853 38%, #fbbc04 72%, #ea4335 100%)',
    'spectrum-grad-v': 'linear-gradient(180deg, #4285f4 0%, #34a853 40%, #fbbc04 74%, #ea4335 100%)',
    'heat-0': '#1C1C1F',
    'heat-1': '#254E8E',
    'heat-2': '#2287B5',
    'heat-3': '#2BA45B',
    'heat-4': '#FBBC04',
    'blue-soft': '#4285f420',
    'blue-border': '#5b9bff4d',
    'success-soft': '#34a85324',
    'success-border': '#3ed17a48',
    'warning-soft': '#fbbc041a',
    'warning-border': '#fbbc0440',
  },
  light: {
    scheme: 'light',
    page: '#eef2f8',
    background: '#f6f8fc',
    card: '#ffffff',
    'card-end': '#fafcff',
    inset: '#f1f4f9',
    foreground: '#121826',
    chip: '#3a465c',
    muted: '#4a576e',
    subtle: '#526078',
    label: '#344056',
    hover: '#e4eaf4',
    'hover-text': '#0a0f1a',
    accent: '#1765cc',
    emphasis: '#1352a8',
    border: '#d4dce9',
    separator: '#0f172a14',
    track: '#dfe6f2',
    control: '#eef2f8',
    'control-text': '#243044',
    menu: '#ffffff',
    selected: '#dbe4f3',
    ring: '#1765cc',
    'ring-track': '#cbd5e6',
    dot: '#64748b',
    success: '#167936',
    warning: '#8f5400',
    danger: '#be2420',
    shadow: '#0f1e3a1f',
    'g-blue': '#1a73e8',
    'g-green': '#1e8e3e',
    'g-yellow': '#e39b00',
    'g-red': '#d93025',
    'g-cyan': '#0097a7',
    'g-purple': '#8430ce',
    'g-orange': '#e8710a',
    'g-teal': '#0f9d8a',
    'spectrum-grad': 'linear-gradient(90deg, #1a73e8 0%, #1e8e3e 38%, #f2b000 72%, #d93025 100%)',
    'spectrum-grad-v': 'linear-gradient(180deg, #1a73e8 0%, #1e8e3e 40%, #f2b000 74%, #d93025 100%)',
    'heat-0': '#e6ecf5',
    'heat-1': '#93c5fd',
    'heat-2': '#38bdf8',
    'heat-3': '#34a853',
    'heat-4': '#f59e0b',
    'blue-soft': '#1a73e818',
    'blue-border': '#1a73e847',
    'success-soft': '#1e8e3e1c',
    'success-border': '#16793640',
    'warning-soft': '#f59e0b1a',
    'warning-border': '#d9770642',
  },
} as const;

export type PaletteKey = keyof (typeof PALETTES)['dark'];
export type SpectrumPaletteKey = keyof (typeof SPECTRUM_PALETTES)['dark'];

function declarations(theme: ThemeMode): string {
  return Object.entries(PALETTES[theme])
    .map(([key, value]) => `--pulse-${key}:${value}`)
    .join(';');
}

export function spectrumDeclarations(theme: ThemeMode): string {
  return Object.entries(SPECTRUM_PALETTES[theme])
    .map(([key, value]) => `--pulse-${key}:${value}`)
    .join(';');
}

export function css(selector: string): string {
  return [
    `${selector}{${declarations('dark')}}`,
    `${selector}[data-pulse-theme="light"]{${declarations('light')}}`,
    `@media(prefers-color-scheme:light){${selector}:not([data-pulse-theme]){${declarations('light')}}}`,
    `${selector}[data-pulse-style="spectrum"]{${spectrumDeclarations('dark')}}`,
    `${selector}[data-pulse-style="spectrum"][data-pulse-theme="light"]{${spectrumDeclarations('light')}}`,
    `@media(prefers-color-scheme:light){${selector}[data-pulse-style="spectrum"]:not([data-pulse-theme]){${spectrumDeclarations('light')}}}`,
  ].join('');
}

// Shadow selectors need the attribute inside :host(), unlike ordinary DOM.
export function shadowCss(): string {
  return [
    `:host{${declarations('dark')}}`,
    `:host([data-pulse-theme="light"]){${declarations('light')}}`,
    `:host([data-pulse-style="spectrum"]){${spectrumDeclarations('dark')}}`,
    `:host([data-pulse-style="spectrum"][data-pulse-theme="light"]){${spectrumDeclarations('light')}}`,
  ].join('');
}

// Scoped tokens for Usage Dashboard when hosted inside an inline Shadow DOM whose outer host stays native.
export function scopedSpectrumCss(selector: string): string {
  return [
    `${selector}[data-pulse-style="spectrum"]{${spectrumDeclarations('dark')}}`,
    `${selector}[data-pulse-style="spectrum"][data-pulse-theme="light"]{${spectrumDeclarations('light')}}`,
    `:host([data-pulse-theme="light"]) ${selector}[data-pulse-style="spectrum"]{${spectrumDeclarations('light')}}`,
  ].join('');
}

export function explicitTheme(element: Element | null): ThemeMode | null {
  if (!element) return null;
  for (const key of ['data-theme', 'data-color-mode', 'data-theme-mode', 'data-vscode-theme-kind']) {
    const value = element.getAttribute(key)?.toLowerCase() ?? '';
    if (/^(light|light-theme|vs|vscode-light|hc-light)$/.test(value)) return 'light';
    if (/^(dark|dark-theme|vs-dark|vscode-dark|hc-black|hc-dark)$/.test(value)) return 'dark';
  }
  const classes = element.classList;
  const light = ['light', 'light-theme', 'theme-light', 'vscode-light', 'vs'].some((value) =>
    classes.contains(value),
  );
  const dark = ['dark', 'dark-theme', 'theme-dark', 'vscode-dark', 'vs-dark', 'hc-black'].some(
    (value) => classes.contains(value),
  );
  return light === dark ? null : light ? 'light' : 'dark';
}
