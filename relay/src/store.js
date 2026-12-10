// Device/task store. In-memory by default; when a data file is given,
// state is loaded from it and saved (atomically) on every mutation.
// Only key *hashes* are ever stored - never plaintext device keys,
// never file contents.

import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';

export class Store {
  constructor(file = null) {
    this.file = file;
    this.devices = new Map(); // id -> {id,label,keyHash,createdAt,lastSeenAt,revoked}
    this.tasks = new Map(); // id -> task object
    if (file && existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      for (const d of raw.devices || []) this.devices.set(d.id, d);
      for (const t of raw.tasks || []) this.tasks.set(t.id, t);
    }
  }

  save() {
    if (!this.file) return;
    const data = JSON.stringify({
      devices: [...this.devices.values()],
      tasks: [...this.tasks.values()],
    });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, data);
    renameSync(tmp, this.file);
  }

  addDevice(device) {
    this.devices.set(device.id, device);
    this.save();
  }

  getDevice(id) {
    return this.devices.get(id) || null;
  }

  findDeviceByKeyHash(keyHash) {
    for (const d of this.devices.values()) {
      if (d.keyHash === keyHash && !d.revoked) return d;
    }
    return null;
  }

  revokeDevice(id) {
    const d = this.devices.get(id);
    if (!d) return false;
    d.revoked = true;
    this.save();
    return true;
  }

  touchDevice(id) {
    const d = this.devices.get(id);
    if (d) {
      d.lastSeenAt = new Date().toISOString();
      this.save();
    }
  }

  listDevices() {
    return [...this.devices.values()];
  }

  addTask(task) {
    this.tasks.set(task.id, task);
    this.save();
  }

  getTask(id) {
    return this.tasks.get(id) || null;
  }

  updateTask(task) {
    this.tasks.set(task.id, task);
    this.save();
  }

  listTasks() {
    return [...this.tasks.values()];
  }
}
