import { createContext } from 'react';

/**
 * The title bar's right slot. The right workbench portals its tab strip here so
 * its header shares the window's title bar row instead of drawing a second row
 * inside the content card.
 */
export const TitlebarPanelSlot = createContext<HTMLElement | null>(null);
