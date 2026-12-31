import fsp from 'node:fs/promises';

// Keep the entire read/modify/write transaction ordered, including after a failed write.
export function serializeUpdates(update) {
  let tail = Promise.resolve();
  return (...args) => {
    const result = tail.then(() => update(...args));
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
}

export async function readStoredJson(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    if (error instanceof SyntaxError) throw new Error(`Повреждён JSON в файле ${file}`);
    throw error;
  }
}
