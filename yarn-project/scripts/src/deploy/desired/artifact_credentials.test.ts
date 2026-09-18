import { artifactBuildEnvironment } from './artifact_credentials.js';

describe('artifact build credentials', () => {
  const ambient = {
    AWS_PROFILE: 'another-account',
    AWS_ACCESS_KEY_ID: 'old-id',
    AWS_SECRET_ACCESS_KEY: 'old-secret',
    AWS_SESSION_TOKEN: 'old-session',
    AWS_SECURITY_TOKEN: 'old-session',
    AWS_CONFIG_FILE: '/operator/aws-config',
    AWS_REGION: 'us-east-1',
  };

  it('retains the selected profile so each later AWS call can refresh role credentials', () => {
    const result = artifactBuildEnvironment('oxide-staging', ambient);
    expect(result.AWS_PROFILE).toBe('oxide-staging');
    expect(result.AWS_CONFIG_FILE).toBe(ambient.AWS_CONFIG_FILE);
    expect(result.AWS_REGION).toBe(ambient.AWS_REGION);
    for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN']) {
      expect(result[key]).toBeUndefined();
    }
    expect(ambient.AWS_ACCESS_KEY_ID).toBe('old-id');
  });

  it('retains the ambient credential chain when no explicit profile was selected', () => {
    expect(artifactBuildEnvironment(undefined, ambient)).toEqual(ambient);
    expect(artifactBuildEnvironment(undefined, { AWS_PROFILE: 'sso-staging' })).toEqual({ AWS_PROFILE: 'sso-staging' });
  });
});
