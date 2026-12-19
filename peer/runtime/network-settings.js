import fs from 'fs';
import path from 'path';

export const networkSettingsFile = dataDir => path.join(dataDir, 'network.json');

export function readHomeRouter(dataDir) {
  try {
    const { homeRouter } = JSON.parse(fs.readFileSync(networkSettingsFile(dataDir), 'utf8'));
    if (homeRouter !== undefined && typeof homeRouter !== 'boolean') throw new Error('network.json homeRouter must be a boolean');
    return homeRouter;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
