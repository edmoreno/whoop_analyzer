// Module worker: heavy file parsing happens here so multi-GB Apple Health
// zips don't freeze the page. Same code path as the main thread (parsers.js).

import { loadHeartRate } from './parsers.js';

self.onmessage = async (e) => {
  const { id, file, tz, source } = e.data;
  try {
    const result = await loadHeartRate(
      file, tz, source, (p) => self.postMessage({ id, progress: p }));
    self.postMessage({ id, result });
  } catch (err) {
    self.postMessage({ id, error: err.message || String(err) });
  }
};
