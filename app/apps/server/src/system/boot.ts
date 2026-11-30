/**
 * Imported FIRST by index.ts: loads .env and routes console.* through the
 * structured logger before any other module (config.ts included) logs.
 */
import "dotenv/config";
import { installConsoleBridge } from "./log.js";

installConsoleBridge();
