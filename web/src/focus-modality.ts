/**
 * Record how the current focus was acquired.
 *
 * `:focus-visible` cannot do this alone: browsers match it for text fields
 * even when they are tapped, so a phone would draw the global focus ring
 * around every active input. The ring is therefore opt-in — only a Tab press
 * turns on keyboard mode, and any pointer press turns it off before the new
 * element receives focus. `layout.css` keys its ring off the attribute.
 */
function setModality(mode: 'keyboard' | 'pointer') {
  document.documentElement.dataset.focusModality = mode;
}

// A fresh page has no keyboard context; programmatic focus (dialogs, search)
// should not ring until the user actually traverses with Tab.
setModality('pointer');

document.addEventListener(
  'keydown',
  (event) => {
    if (event.key === 'Tab') setModality('keyboard');
  },
  true,
);

// Capture so the flag is set before the browser moves focus on click/tap.
document.addEventListener('pointerdown', () => setModality('pointer'), true);
document.addEventListener('touchstart', () => setModality('pointer'), { capture: true, passive: true });
