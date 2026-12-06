import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Role, TokenEntry } from '../config';

export type Perm = 'read' | 'operate' | 'simulate' | 'admin';
export const GRANTS: Record<Role, readonly Perm[]> = {
  viewer: ['read'],
  operator: ['read', 'operate'],
  simulator: ['read', 'simulate'],
  admin: ['read', 'operate', 'simulate', 'admin'],
};
export interface Principal { name: string; role: Role }

declare module 'fastify' {
  interface FastifyRequest { principal?: Principal }
  interface FastifyContextConfig { perm?: Perm }
}

const digest = (s: string) => createHash('sha256').update(s).digest();

/** Compares sha256 digests (always equal length) with timingSafeEqual and visits every entry: no early exit, no length leak. */
export function makeAuthenticator(tokens: readonly TokenEntry[]) {
  const table = tokens.map((t) => ({ principal: { name: t.name, role: t.role } as Principal, d: digest(t.token) }));
  return (presented: string): Principal | undefined => {
    const d = digest(presented);
    let found: Principal | undefined;
    for (const e of table) if (timingSafeEqual(d, e.d) && !found) found = e.principal;
    return found;
  };
}

const BEARER = /^Bearer ([^\s]+)$/i;
export const bearerOf = (req: FastifyRequest): string => BEARER.exec(req.headers.authorization ?? '')?.[1] ?? '';

/** onRequest hook factory. Same 401 for every failure mode so a caller cannot tell what was wrong. */
export function authHook(tokens: readonly TokenEntry[], errBody: (code: string, msg: string) => unknown) {
  if (tokens.length === 0) return async () => {};
  const authenticate = makeAuthenticator(tokens);
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const presented = bearerOf(req);
    // Always run a comparison (empty string included) so timing does not reveal whether a header was present.
    const principal = authenticate(presented);
    if (!principal || !presented) {
      return reply.code(401).header('www-authenticate', 'Bearer realm="bay-api"').send(errBody('UNAUTHENTICATED', 'Authentication required'));
    }
    req.principal = principal;
    const need = req.routeOptions.config?.perm;
    if (need && !GRANTS[principal.role].includes(need)) {
      return reply.code(403).send(errBody('FORBIDDEN', 'Insufficient permissions'));
    }
  };
}
