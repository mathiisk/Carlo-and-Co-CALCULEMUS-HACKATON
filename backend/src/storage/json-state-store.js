const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { emptyState, normalizeState } = require('../state');

class JsonStateStore {
  constructor({ dataDir }) {
    this.driver = 'json';
    this.dataDir = dataDir;
    this.dbPath = path.join(dataDir, 'db.json');
    this.updateQueue = Promise.resolve();
  }

  async init() {
    await fsp.mkdir(this.dataDir, { recursive: true });
    if (!fs.existsSync(this.dbPath)) {
      await this.write(emptyState());
    }
  }

  async read() {
    await this.init();
    try {
      const raw = await fsp.readFile(this.dbPath, 'utf8');
      return normalizeState(JSON.parse(raw));
    } catch (error) {
      if (error.code !== 'ENOENT' && fs.existsSync(this.dbPath)) {
        const backupPath = `${this.dbPath}.corrupt-${Date.now()}`;
        await fsp.rename(this.dbPath, backupPath).catch(() => {});
        console.error(`Could not read db.json. Backed it up to ${backupPath}.`, error);
      }
      const state = emptyState();
      await this.write(state);
      return state;
    }
  }

  async write(value) {
    await fsp.mkdir(this.dataDir, { recursive: true });
    const tempPath = `${this.dbPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fsp.writeFile(tempPath, JSON.stringify(normalizeState(value), null, 2), 'utf8');
      await fsp.rename(tempPath, this.dbPath);
    } finally {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
    }
  }

  async update(mutator) {
    const operation = this.updateQueue.then(async () => {
      const state = await this.read();
      const result = await mutator(state);
      await this.write(state);
      return result === undefined ? state : result;
    });
    this.updateQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async health() {
    await fsp.access(this.dataDir, fs.constants.R_OK | fs.constants.W_OK);
    return { ok: true, driver: this.driver };
  }

  async close() {}
}

module.exports = { JsonStateStore };
