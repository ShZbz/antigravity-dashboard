export type ThemeMode = 'dark' | 'light';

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

export type PaletteKey = keyof (typeof PALETTES)['dark'];

function declarations(theme: ThemeMode): string {
  return Object.entries(PALETTES[theme])
    .map(([key, value]) => `--pulse-${key}:${value}`)
    .join(';');
}

export function css(selector: string): string {
  return `${selector}{${declarations('dark')}}${selector}[data-pulse-theme="light"]{${declarations('light')}}@media(prefers-color-scheme:light){${selector}:not([data-pulse-theme]){${declarations('light')}}}`;
}

// Shadow selectors need the attribute inside :host(), unlike ordinary DOM.
export function shadowCss(): string {
  return `:host{${declarations('dark')}}:host([data-pulse-theme="light"]){${declarations('light')}}`;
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
