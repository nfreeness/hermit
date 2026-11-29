/**
 * The app mark has two versions: an ink pebble for the light theme and a paper
 * pebble for the dark one. Both are rendered and CSS picks by `data-theme`, so
 * switching themes repaints without React having to subscribe to the root
 * attribute.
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
