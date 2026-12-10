// Compression of replay segments. A segment is up to 512 KB of JSON; gzip of
// that on the main thread is time taken from the page being recorded, so it
// runs in a worker where the page allows one and on the main thread where it
// does not.

/** gzip where the browser can; nothing when it cannot, and the segment goes out as it is. */
export function gzip(text: string): Promise<Blob | undefined> {
  try {
    if (typeof CompressionStream === "undefined") return Promise.resolve(undefined);
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
    return new Response(stream).blob().then(
      (blob) => blob,
      () => undefined,
    );
  } catch {
    return Promise.resolve(undefined);
  }
}

/**
 * The worker: it answers `{ id, text }` with `{ id, bytes }`, or `{ id }`
 * alone when it could not compress. Kept as text so that the SDK stays one
 * file and needs no second URL to load.
 */
export const WORKER_SOURCE =
  "onmessage=function(e){var d=e.data,f=function(){postMessage({id:d.id})};" +
  'try{new Response(new Blob([d.text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer()' +
  ".then(function(b){postMessage({id:d.id,bytes:b},[b])},f)}catch(_){f()}}";

/** A worker that has not answered by then is given up on, for this segment and the next. */
export const WORKER_TIMEOUT_MS = 3000;

export interface Compressor {
  /** The gzip of `text`, or nothing when the browser cannot compress. */
  gzip(text: string): Promise<Blob | undefined>;
  /** Ends the worker. Compression after this runs on the main thread. */
  close(): void;
}

interface Job {
  text: string;
  done: (packed: Blob | undefined) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * A compressor that uses a worker when `useWorker` is set and the page lets
 * one start. The worker is started with the first segment. If it cannot
 * start (a Content Security Policy without `worker-src blob:`), fails, or
 * does not answer in time, it is dropped for good and every segment it had,
 * and every later one, is compressed on the main thread: no segment is lost
 * to the worker.
 */
export function createCompressor(useWorker: boolean, debug: (...args: unknown[]) => void = () => {}): Compressor {
  let worker: Worker | undefined;
  let url: string | undefined;
  let broken =
    !useWorker ||
    typeof Worker === "undefined" ||
    typeof CompressionStream === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function";
  let seq = 0;
  const jobs = new Map<number, Job>();

  function release(): void {
    const w = worker;
    worker = undefined;
    if (w) {
      try {
        w.terminate();
      } catch {
        // already gone
      }
    }
    if (url) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // nothing to free
      }
      url = undefined;
    }
  }

  /** Gives the worker up and compresses what it still had on the main thread. */
  function fail(why: unknown): void {
    if (!broken) debug("replay compression worker off:", why);
    broken = true;
    release();
    const waiting = [...jobs.values()];
    jobs.clear();
    for (const job of waiting) {
      clearTimeout(job.timer);
      void gzip(job.text).then(job.done);
    }
  }

  function start(): Worker | undefined {
    if (worker || broken) return worker;
    try {
      url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" }));
      const w = new Worker(url);
      w.onmessage = (e: MessageEvent<{ id: number; bytes?: ArrayBuffer }>) => {
        const job = e.data && jobs.get(e.data.id);
        if (!job) return;
        jobs.delete(e.data.id);
        clearTimeout(job.timer);
        job.done(e.data.bytes ? new Blob([e.data.bytes]) : undefined);
      };
      // A policy that blocks the worker shows up here, not as an exception.
      w.onerror = (e) => {
        if (e && typeof e.preventDefault === "function") e.preventDefault();
        fail("it could not run");
      };
      worker = w;
    } catch (err) {
      fail(err);
    }
    return worker;
  }

  return {
    gzip(text) {
      const w = start();
      if (!w) return gzip(text);
      return new Promise((done) => {
        const id = ++seq;
        jobs.set(id, { text, done, timer: setTimeout(() => fail("it did not answer"), WORKER_TIMEOUT_MS) });
        try {
          w.postMessage({ id, text });
        } catch (err) {
          fail(err);
        }
      });
    },
    close() {
      broken = true;
      fail("closed");
    },
  };
}
