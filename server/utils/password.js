// Password hashing (bcrypt) on a small pool of worker threads.
//
// bcryptjs is plain JavaScript: on the main thread every hash or check (~0.1 s) runs one after
// another, so 60 people signing in at the same moment wait up to ~7 s each and every other request
// waits too. Here the work is spread over several threads (one per spare CPU core, at most 4), so
// sign-ins run side by side and the server keeps answering other requests meanwhile.
//
// Same interface as bcryptjs (hash, compare) and the same hash format, so stored passwords keep
// working. If a worker cannot start, the work falls back to the main thread.
import os from "node:os";
import { Worker } from "node:worker_threads";
import bcrypt from "bcryptjs";

const SIZE = Math.max(1, Math.min(4, (os.availableParallelism?.() ?? os.cpus().length) - 1));
const workers = [];
const pending = new Map(); // id -> { resolve, reject, worker }
const load = new Map(); // worker -> jobs in progress
let nextId = 0;
let disabled = false;

function spawn() {
  const worker = new Worker(new URL("./password.worker.js", import.meta.url));
  load.set(worker, 0);
  worker.on("message", ({ id, result, error }) => {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    setLoad(worker, -1);
    error ? job.reject(new Error(error)) : job.resolve(result);
  });
  worker.on("error", (err) => retire(worker, err));
  worker.on("exit", (code) => code !== 0 && retire(worker, new Error(`password worker stopped (${code})`)));
  // After the listeners (adding a "message" listener holds the worker again): an idle worker never
  // keeps the process, or a test run, alive.
  worker.unref();
  workers.push(worker);
  return worker;
}

/** Holds the process open only while the worker has a job in progress. */
function setLoad(worker, delta) {
  const n = load.get(worker) + delta;
  load.set(worker, n);
  if (delta > 0 && n === 1) worker.ref();
  if (n === 0) worker.unref();
}

/** A worker died: its jobs fail (the caller sees an error, as with a failed hash) and it is replaced on demand. */
function retire(worker, err) {
  const i = workers.indexOf(worker);
  if (i >= 0) workers.splice(i, 1);
  load.delete(worker);
  for (const [id, job] of pending) {
    if (job.worker === worker) {
      pending.delete(id);
      job.reject(err);
    }
  }
}

function leastBusy() {
  if (workers.length < SIZE) {
    try {
      return spawn();
    } catch {
      disabled = true; // worker threads unavailable: use the main thread from now on
      return null;
    }
  }
  return workers.reduce((a, b) => (load.get(b) < load.get(a) ? b : a));
}

function run(message) {
  const worker = disabled ? null : leastBusy();
  if (!worker) {
    return message.op === "hash"
      ? bcrypt.hash(message.password, message.cost)
      : bcrypt.compare(message.password, message.hash);
  }
  const id = ++nextId;
  setLoad(worker, +1);
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, worker });
    worker.postMessage({ id, ...message });
  });
}

/** Hashes a password; cost = bcrypt work factor (rounds). */
export function hash(password, cost) {
  return run({ op: "hash", password: String(password), cost });
}

/** True when the password matches the stored bcrypt hash. */
export function compare(password, passwordHash) {
  return run({ op: "compare", password: String(password), hash: String(passwordHash) });
}

export default { hash, compare };
