// Runs bcrypt work for utils/password.js on its own thread.
import { parentPort } from "node:worker_threads";
import bcrypt from "bcryptjs";

parentPort.on("message", async ({ id, op, password, cost, hash }) => {
  try {
    const result = op === "hash" ? await bcrypt.hash(password, cost) : await bcrypt.compare(password, hash);
    parentPort.postMessage({ id, result });
  } catch (err) {
    parentPort.postMessage({ id, error: err.message });
  }
});
