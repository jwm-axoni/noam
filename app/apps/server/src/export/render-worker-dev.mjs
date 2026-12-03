// Dev/test entry for the export render worker (renderHost.ts starts it only
// when it runs from .ts source; production starts dist/export/render-worker.js).
// `--import tsx` in the worker's execArgv is not enough: tsx 4 registers its
// hooks only on the main thread on Node older than 22.22.3 / 24.11.1, so the
// worker could not load a .ts file there (#251). Register explicitly instead.
import { register } from "tsx/esm/api";

register();
await import("./render-worker.ts");
