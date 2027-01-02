/**
 * The app mark has two versions: an ink pebble for light surfaces and a paper
 * pebble for dark surfaces. Both are rendered and CSS picks by the resolved
 * surface tone (`data-theme-tone`), not by the light/dark mode setting, so a
 * family whose light mode is itself dark still gets the right mark.
 */
export function LogoMark({ className = '' }: { className?: string }) {
  const base = className.trim();
  return (
    <>
      <img className={`${base} logo-mark-light`.trim()} src="/logo-mark.png" alt="" />
      <img className={`${base} logo-mark-dark`.trim()} src="/logo-mark-dark.png" alt="" />
    </>
  );
}
