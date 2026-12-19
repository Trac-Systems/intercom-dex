import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { networkSettingsFile, readHomeRouter } from '../../peer/runtime/network-settings.js';

export function homeRouterSetting(dataDir, enable) {
  if (!isAbsolute(dataDir ?? '')) throw new Error('Absolute data directory required');
  if (enable === undefined) return { homeRouter: readHomeRouter(dataDir) ?? false, appliesAfterRestart: true };
  if (typeof enable !== 'boolean') throw new Error('enable must be a boolean');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = networkSettingsFile(dataDir);
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify({ homeRouter: enable }) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, file);
  } catch (error) {
    try { unlinkSync(temporary); } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') throw cleanupError; }
    throw error;
  }
  return { homeRouter: enable, appliesAfterRestart: true };
}
