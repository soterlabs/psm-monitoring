import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

const issuer = 'https://soterlabs.cloudflareaccess.com';
// Cloudflare Access application AUD for psm.soterlabs.com.
const audience = 'cce82f46cde94e2b8b47b858d009602c5c02197cb33fa0606ce8d0f1bf769659';
const keys = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer));

export async function hasAccess(token: string | string[] | undefined, getKey: JWTVerifyGetKey = keys) {
  if (typeof token !== 'string') return false;
  try {
    const { payload } = await jwtVerify(token, getKey, {
      issuer,
      audience,
      algorithms: ['RS256'],
      requiredClaims: ['exp'],
    });
    // The login redirect also carries signed metadata for this audience.
    return payload.type === 'app';
  } catch {
    return false;
  }
}
