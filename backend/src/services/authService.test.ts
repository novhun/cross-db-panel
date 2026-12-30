import { describe, expect, it } from 'vitest';
import { hostMatches } from '../middleware/localGuard.js';
import { AuthService, openSsoToken, sealSsoToken } from './authService.js';

const SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('hostMatches', () => {
  it('matches exact hosts and strips ports', () => {
    expect(hostMatches('localhost:4000', ['localhost', '127.0.0.1'])).toBe(true);
    expect(hostMatches('evil.com', ['localhost', '127.0.0.1'])).toBe(false);
  });

  it('supports wildcard subdomains', () => {
    const allowed = ['*.crossdata.example.com'];
    expect(hostMatches('mydb-a1b2c3.crossdata.example.com', allowed)).toBe(true);
    expect(hostMatches('mydb-a1b2c3.crossdata.example.com:443', allowed)).toBe(true);
    expect(hostMatches('crossdata.example.com', allowed)).toBe(false);
    expect(hostMatches('notcrossdata.example.com', allowed)).toBe(false);
  });
});

describe('SSO tokens and AuthService', () => {
  it('seals, opens, and enforces one-time replay protection', () => {
    const auth = new AuthService({
      mode: 'sso',
      adminUser: 'admin',
      ssoSecret: SECRET,
      idleMs: 60_000,
      disabledEngines: ['sqlite'],
      appName: 'CrossData',
      returnUrl: '',
    });

    const token = sealSsoToken(
      {
        jti: 'unique-jti-12345678',
        exp: Date.now() + 60_000,
        name: 'prod-pg',
        type: 'postgres',
        host: '10.0.0.5',
        port: 5432,
        username: 'dbadmin',
        password: 'super-secret-password',
        database: 'appdb',
        ssl: true,
      },
      SECRET,
    );

    const decoded = openSsoToken(token, SECRET);
    expect(decoded.name).toBe('prod-pg');
    expect(decoded.type).toBe('postgres');

    const session = auth.launchWithSso(token);
    expect(session.mode).toBe('sso');
    expect(session.connection?.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(auth.getEphemeralConnection(session.connection!.id)?.password).toBe('super-secret-password');

    // Replay must fail.
    expect(() => auth.launchWithSso(token)).toThrow(/already used/i);
  });

  it('rejects expired or tampered tokens', () => {
    const expired = sealSsoToken(
      { jti: 'expired-jti-12345678', exp: Date.now() - 1000, name: 'old', type: 'mysql', host: '1.2.3.4', port: 3306 },
      SECRET,
    );
    expect(() => openSsoToken(expired, SECRET)).toThrow(/expired/i);
    expect(() => openSsoToken(expired, 'wrong-secret-0123456789abcdef')).toThrow(/invalid/i);
  });

  it('authenticates password mode sessions', () => {
    const auth = new AuthService({
      mode: 'password',
      adminUser: 'admin',
      adminPassword: 'strong-password-123',
      idleMs: 60_000,
      disabledEngines: [],
      appName: 'CrossData',
      returnUrl: '',
    });

    expect(() => auth.loginWithPassword('admin', 'wrong')).toThrow(/invalid/i);
    const session = auth.loginWithPassword('admin', 'strong-password-123');
    expect(session.mode).toBe('password');
  });
});
