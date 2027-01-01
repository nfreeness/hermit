/**
 * Role build keys carried from the anchor release manifest to the supervised
 * API process. Only key identities cross the process boundary; nothing is
 * re-hashed in the child.
 */
export const ROLE_KEY_ENV = {
  supervisorBuildKey: 'HERMIT_SUPERVISOR_BUILD_KEY',
  apiBuildKey: 'HERMIT_API_BUILD_KEY',
  webBuildKey: 'HERMIT_WEB_BUILD_KEY',
  runnerBuildKey: 'HERMIT_RUNNER_BUILD_KEY',
  releaseBuildKey: 'HERMIT_RELEASE_BUILD_KEY',
} as const;

export interface ReleaseRoleKeys {
  supervisorBuildKey: string;
  apiBuildKey: string;
  webBuildKey: string;
  runnerBuildKey: string;
  releaseBuildKey: string;
}
