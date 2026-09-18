/** Keep the AWS CLI credential source available after a long image build. */
export function artifactBuildEnvironment(
  profile: string | undefined,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const result = { ...environment };
  if (profile) {
    for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN']) {
      delete result[key];
    }
    result.AWS_PROFILE = profile;
  }
  return result;
}
