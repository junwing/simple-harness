import { readFileSync } from 'node:fs';
import { parsePasswordHash } from './password.ts';

const USER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const USERNAME_PATTERN = /^[A-Za-z0-9._@-]{1,64}$/;

export interface UserRecord {
  id: string;
  username: string;
  displayName: string;
  role: string;
  passwordHash: string;
}

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  role: string;
}

export function isValidUserId(id: string): boolean {
  return USER_ID_PATTERN.test(id);
}

function parseUser(value: unknown, index: number): UserRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`用户文件第 ${index + 1} 项不是对象`);
  }
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || !USER_ID_PATTERN.test(record.id)) {
    throw new Error(`用户文件第 ${index + 1} 项 id 不合法`);
  }
  if (typeof record.username !== 'string' || !USERNAME_PATTERN.test(record.username)) {
    throw new Error(`用户文件第 ${index + 1} 项 username 不合法`);
  }
  if (typeof record.displayName !== 'string' || record.displayName.trim() === '') {
    throw new Error(`用户文件第 ${index + 1} 项 displayName 不合法`);
  }
  if (typeof record.role !== 'string' || record.role.trim() === '') {
    throw new Error(`用户文件第 ${index + 1} 项 role 不合法`);
  }
  if (typeof record.passwordHash !== 'string' || parsePasswordHash(record.passwordHash) === undefined) {
    throw new Error(`用户文件第 ${index + 1} 项 passwordHash 格式不合法`);
  }
  return {
    id: record.id,
    username: record.username,
    displayName: record.displayName,
    role: record.role,
    passwordHash: record.passwordHash,
  };
}

/** 预置用户文件（只读）。 */
export class UserStore {
  private readonly byId = new Map<string, UserRecord>();
  private readonly byUsername = new Map<string, UserRecord>();

  private constructor(users: UserRecord[]) {
    for (const user of users) {
      this.byId.set(user.id, user);
      this.byUsername.set(user.username, user);
    }
  }

  /** 从文件加载用户并校验 id / username 唯一性。 */
  static load(filePath: string): UserStore {
    let text: string;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch (cause) {
      throw new Error(`无法读取用户文件：${filePath}`, { cause });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new Error(`用户文件不是合法 JSON：${filePath}`, { cause });
    }
    if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { users?: unknown }).users)) {
      throw new Error('用户文件必须包含 users 数组');
    }
    const rawUsers = (parsed as { users: unknown[] }).users;
    const users = rawUsers.map((item, index) => parseUser(item, index));
    const ids = new Set<string>();
    const usernames = new Set<string>();
    for (const user of users) {
      if (ids.has(user.id)) {
        throw new Error(`用户 id 重复：${user.id}`);
      }
      if (usernames.has(user.username)) {
        throw new Error(`用户名重复：${user.username}`);
      }
      ids.add(user.id);
      usernames.add(user.username);
    }
    return new UserStore(users);
  }

  getById(id: string): UserRecord | undefined {
    return this.byId.get(id);
  }

  getByUsername(username: string): UserRecord | undefined {
    return this.byUsername.get(username);
  }

  list(): UserRecord[] {
    return [...this.byId.values()];
  }

  static toPublic(user: UserRecord): PublicUser {
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
    };
  }
}
