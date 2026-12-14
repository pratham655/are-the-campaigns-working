import fs from 'node:fs';
import path from 'node:path';
import { TRACES_DIR } from './config.js';

export class TraceLogger {
  constructor(traceFilename = 'agent_traces.jsonl') {
    fs.mkdirSync(TRACES_DIR, { recursive: true });
    this.tracePath = path.join(TRACES_DIR, traceFilename);
    // Start fresh for the run
    fs.writeFileSync(this.tracePath, '', 'utf8');
  }

  logCase(traceEntry) {
    fs.appendFileSync(this.tracePath, JSON.stringify(traceEntry) + '\n', 'utf8');
  }
}
