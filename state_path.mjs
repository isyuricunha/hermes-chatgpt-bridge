import path from 'node:path';
import os from 'node:os';
import {existsSync} from 'node:fs';

// The Python host passes the selected profile and data directory to all child processes.
const home = process.env.HERMES_HOME || path.join(process.env.HOME || os.homedir(), '.hermes');
const legacy = path.join(home, 'chatgpt-bridge');
const native = path.join(home, 'plugin-data', 'chatgpt-bridge');
if (existsSync(legacy) && existsSync(native)) {
  throw new Error('Two bridge state directories exist; reconcile offline before starting');
}
export const dataDir = process.env.HERMES_CHATGPT_DATA_DIR || (existsSync(legacy) ? legacy : native);
