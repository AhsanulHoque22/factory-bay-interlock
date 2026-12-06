import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config';

const TOK = 'a'.repeat(32);
const dev = (env: Record<string, string> = {}) => loadConfig({ ...env });

describe('loadConfig', () => {
  it('development with no env: open auth, simulator on, safe defaults', () => {
    const c = dev();
    expect(c.nodeEnv).toBe('development');
    expect(c.tokens).toEqual([]);
    expect(c.enableSimulator).toBe(true);
    expect(c.port).toBe(3000);
    expect(c.host).toBe('127.0.0.1');
    expect(c.bodyLimit).toBe(64 * 1024);
    expect(c.allowedOrigins).toEqual([]);
    expect(c.trustProxy).toBe(false);
  });

  it('production without tokens refuses to start', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(ConfigError);
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/BAY_TOKENS/);
  });

  it('production defaults: simulator off, explicit opt-in allowed', () => {
    const env = { NODE_ENV: 'production', BAY_TOKENS: `ops:admin:${TOK}` };
    expect(loadConfig(env).enableSimulator).toBe(false);
    expect(loadConfig({ ...env, ENABLE_SIMULATOR_ENDPOINTS: 'true' }).enableSimulator).toBe(true);
  });

  it('parses name:role:token lists', () => {
    const c = dev({ BAY_TOKENS: `a:viewer:${TOK}, b:operator:${'b'.repeat(32)}` });
    expect(c.tokens.map((t) => [t.name, t.role])).toEqual([['a', 'viewer'], ['b', 'operator']]);
  });

  it('rejects short tokens, unknown roles, duplicate names and duplicate tokens, all in one error', () => {
    try {
      dev({ BAY_TOKENS: `a:viewer:short,b:root:${TOK},a:admin:${'c'.repeat(32)},d:admin:${'c'.repeat(32)}`, PORT: 'abc' });
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      const m = (e as Error).message;
      expect(m).toMatch(/PORT/);
      expect(m).toMatch(/at least 24/);
      expect(m).toMatch(/role/);
      expect(m).toMatch(/duplicate/i);
      expect(m).not.toContain(TOK); // never echo a secret
    }
  });

  it('parses TRUST_PROXY, ALLOWED_ORIGINS, LOG_LEVEL, booleans', () => {
    expect(dev({ TRUST_PROXY: 'true' }).trustProxy).toBe(true);
    expect(dev({ TRUST_PROXY: '2' }).trustProxy).toBe(2);
    expect(dev({ TRUST_PROXY: '10.0.0.0/8' }).trustProxy).toBe('10.0.0.0/8');
    expect(dev({ ALLOWED_ORIGINS: 'https://a.example, https://b.example' }).allowedOrigins).toEqual(['https://a.example', 'https://b.example']);
    expect(() => dev({ ALLOWED_ORIGINS: '*' })).toThrow(/ALLOWED_ORIGINS/);
    expect(() => dev({ LOG_LEVEL: 'loud' })).toThrow(/LOG_LEVEL/);
    expect(dev({ RATE_LIMIT_ENABLED: 'false' }).rateLimit.enabled).toBe(false);
    expect(() => dev({ RATE_LIMIT_ENABLED: 'maybe' })).toThrow(/RATE_LIMIT_ENABLED/);
  });
});
