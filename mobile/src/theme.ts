// Colors from the desktop app (ui/shared/tokens.css), light and dark.
import { useColorScheme } from 'react-native';

const light = {
  bg: '#f4f5f9',
  surface: '#ffffff',
  surface2: '#f1f3f8',
  border: '#e3e6ee',
  text: '#11141d',
  text2: '#3b4152',
  muted: '#6a7186',
  accent: '#5865f2',
  accentText: '#ffffff',
  accentSoft: 'rgba(88, 101, 242, 0.10)',
  ok: '#15803d',
  err: '#c62828',
  warn: '#c27c00',
};

export type Theme = typeof light;

const dark: Theme = {
  bg: '#0c0e14',
  surface: '#141821',
  surface2: '#1a1f2b',
  border: '#252b39',
  text: '#eceef5',
  text2: '#c3c8d6',
  muted: '#8b92a7',
  accent: '#6d7bff',
  accentText: '#ffffff',
  accentSoft: 'rgba(109, 123, 255, 0.16)',
  ok: '#4ade80',
  err: '#f87171',
  warn: '#fbbf24',
};

export function useTheme(): Theme {
  return useColorScheme() === 'dark' ? dark : light;
}
