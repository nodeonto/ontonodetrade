import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthService, hashPassword } from '../auth/service.ts';
import { PlatformSqliteStore } from '../storage/platform-db.ts';

describe('AuthService default credentials', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createTempStore(): PlatformSqliteStore {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbt-auth-'));
    tempDirs.push(dir);
    return new PlatformSqliteStore(path.join(dir, 'platform.sqlite'));
  }

  it('authenticates maswaeecom@gmail.com with Admin@123456789 and removes legacy munishart@gmail.com account', () => {
    const store = createTempStore();
    store.createUser({
      id: 'usr:legacy',
      email: 'munishart@gmail.com',
      role: 'admin',
      passwordHash: hashPassword('12345'),
      createdAt: Date.now(),
      lastLoginAt: null,
    });

    const auth = new AuthService(store);
    expect(auth.login('munishart@gmail.com', '12345')).toBeNull();

    const session = auth.login('maswaeecom@gmail.com', 'Admin@123456789');
    expect(session).not.toBeNull();
    expect(session?.user.email).toBe('maswaeecom@gmail.com');
    expect(auth.verifySession(session?.token)?.email).toBe('maswaeecom@gmail.com');
  });
});
