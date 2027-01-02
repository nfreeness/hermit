import { LogoMark } from './LogoMark';

/** The product wordmark. It stays identical across release and dev builds;
 * dev environments are marked separately in the sidebar footer. */
export function Brand({ className = '' }: { className?: string }) {
  return (
    <span className={`brand ${className}`.trim()}>
      <LogoMark className="brand-mark" />
      <span className="brand-name">Hermit</span>
    </span>
  );
}
