// Thin re-export of the single manifest/hash implementation in @hermit/runtime.
// Node imports the TypeScript source directly through type stripping.
import { hashTreeContent, normalizedLinkTarget, stageManifest } from '../../packages/runtime/src/manifest.ts';

/** @public Build-script export surface kept for stage tooling. */
export { hashTreeContent, normalizedLinkTarget, stageManifest };
