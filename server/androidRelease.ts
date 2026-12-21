import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';

type Release = { sha256: string; bytes: number; downloadUrl: string };
export function createAndroidReleaseReader(file: string) {
  let cached: { key: string; release: Promise<Release> } | undefined;
  return async () => {
    const info = await stat(file);
    const key = `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
    if (cached?.key !== key) {
      const release = (async () => {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file)) hash.update(chunk);
        return { sha256: hash.digest('hex'), bytes: info.size, downloadUrl: '/api/android/apk' };
      })();
      cached = { key, release };
      release.catch(() => { if (cached?.release === release) cached = undefined; });
    }
    return cached.release;
  };
}
