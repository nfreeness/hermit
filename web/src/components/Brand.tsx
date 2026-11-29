import { isDevBuild } from '../env';
import { LogoMark } from './LogoMark';

/** The product wordmark. Dev builds append an orange "Dev" so the two
 * environments are distinguishable at a glance in the sidebar and the gate. */
export function Brand({ className = '' }: { className?: string }) {
  return (
    <span className={`brand ${className}`.trim()}>
      <LogoMark className="brand-mark" />
      <span className={`brand-name${isDevBuild ? ' brand-name-dev' : ''}`}>Hermit{isDevBuild ? ' Dev' : ''}</span>
    </span>
  );
}
