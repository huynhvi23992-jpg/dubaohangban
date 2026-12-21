/// <reference lib="webworker" />
// Runs reading + forecasting off the main thread so the page stays responsive.
import { readTable } from './read';
import { run, type Options } from './forecast';

interface Job { name: string; data: ArrayBuffer; options: Options }

self.onmessage = async (e: MessageEvent<Job>) => {
  try {
    const rows = await readTable(e.data.name, e.data.data);
    const result = run(rows, e.data.options, 120);
    (self as unknown as Worker).postMessage({ ok: true, result });
  } catch (err) {
    (self as unknown as Worker).postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
