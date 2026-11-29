// Tiny JSON-file store. One file, rewritten atomically; fine for a prototype with a handful of sabhas.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function createStore(dir) {
  const file = path.join(dir, 'db.json');
  await mkdir(dir, { recursive: true });
  let db = { sabhas: [] };
  try {
    db = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(db.sabhas)) db = { sabhas: [] };
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[store] could not read ${file}, starting empty:`, err.message);
  }

  let writing = Promise.resolve();
  const persist = () => {
    writing = writing.then(async () => {
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify(db));
      await rename(tmp, file);
    }).catch((err) => console.error('[store] write failed:', err.message));
    return writing;
  };

  return {
    list: () => db.sabhas,
    get: (id) => db.sabhas.find((s) => s.id === id) || null,
    async insert(sabha) {
      db.sabhas.unshift(sabha);
      await persist();
      return sabha;
    },
    async replace(id, sabha) {
      const i = db.sabhas.findIndex((s) => s.id === id);
      if (i < 0) return null;
      db.sabhas[i] = sabha;
      await persist();
      return sabha;
    },
    async remove(id) {
      const before = db.sabhas.length;
      db.sabhas = db.sabhas.filter((s) => s.id !== id);
      if (db.sabhas.length !== before) await persist();
      return db.sabhas.length !== before;
    },
  };
}
