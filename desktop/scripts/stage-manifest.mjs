// Thin re-export of the single manifest/hash implementation in @hermit/runtime.
// Node imports the TypeScript source directly through type stripping.
import {
  NODE_MARKER_FILE,
  RUNTIME_ARCHIVE_ROOT_FILES,
  STAGE_MANIFEST_FILE,
  hashTreeContent,
  nodeBinaryPath,
  nodeKeyFor,
  normalizedLinkTarget,
  readNodeMarker,
  readStageManifest,
  resolveStageManifest,
  stageManifest,
} from '../../packages/runtime/src/manifest.ts';

/** @public Build-script export surface kept for stage tooling. */
export {
  NODE_MARKER_FILE,
  RUNTIME_ARCHIVE_ROOT_FILES,
  STAGE_MANIFEST_FILE,
  hashTreeContent,
  nodeBinaryPath,
  nodeKeyFor,
  normalizedLinkTarget,
  readNodeMarker,
  readStageManifest,
  resolveStageManifest,
  stageManifest,
};
