export type SurfaceTone = 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

/** Split between light paper surfaces and dark ink surfaces. */
const DARK_SURFACE_LUMINANCE = 0.35;

/**
 * Resolves the actual brightness of a surface colour, independent of the
 * selected light/dark mode. Some theme families only ship a dark (or only a
 * light) palette, so their surface tone can disagree with `data-theme`.
 */
export function surfaceTone(color: string): SurfaceTone | null {
  const value = color.trim();
  let rgb: [number, number, number] | null = null;
  const hex = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const digits = hex[1].length === 3 ? [...hex[1]].map((channel) => channel + channel).join('') : hex[1];
    rgb = [0, 2, 4].map((offset) => Number.parseInt(digits.slice(offset, offset + 2), 16)) as [number, number, number];
  } else {
    const match = value.match(/^rgba?\(([^)]+)\)$/i);
    if (match) {
      const parts = match[1].split(',').map((part) => Number(part.trim()));
      if (parts.length >= 3 && parts.slice(0, 3).every((part) => Number.isFinite(part))) {
        rgb = [parts[0], parts[1], parts[2]];
      }
    }
  }
  if (!rgb) return null;
  const channel = (raw: number): number => {
    const normalized = raw / 255;
    return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
  return luminance < DARK_SURFACE_LUMINANCE ? 'dark' : 'light';
}
