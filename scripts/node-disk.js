/*
 * node-disk.js
 * ------------
 * 與 web/assets/js/disk.js 的 VirtualDisk 介面相同，但真的把檔案寫到磁碟上
 * （預設在系統暫存資料夾）。每次 append 都是一次 fs.writeSync，readAt 是一次
 * fs.readSync，I/O 位元組數與次數都會計數。
 */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");

class NodeDisk {
  constructor(dir) {
    this.dir = dir || fs.mkdtempSync(path.join(os.tmpdir(), "ir-index-"));
    fs.mkdirSync(this.dir, { recursive: true });
    this.fds = new Map();
    this.sizes = new Map();
    this.resetStats();
  }
  resetStats() { this.stats = { bytesWritten: 0, bytesRead: 0, writeOps: 0, readOps: 0 }; }
  _p(name) { return path.join(this.dir, name); }
  append(name, chunk) {
    let fd = this.fds.get(name);
    if (fd === undefined) { fd = fs.openSync(this._p(name), "w+"); this.fds.set(name, fd); this.sizes.set(name, 0); }
    fs.writeSync(fd, chunk, 0, chunk.length, this.sizes.get(name));
    this.sizes.set(name, this.sizes.get(name) + chunk.length);
    this.stats.bytesWritten += chunk.length; this.stats.writeOps++;
  }
  close(name) { /* 保持開啟，之後還要讀 */ if (!this.sizes.has(name)) this.sizes.set(name, 0); }
  size(name) { return this.sizes.get(name) || 0; }
  readAt(name, offset, len) {
    const fd = this.fds.get(name);
    const end = Math.min(this.size(name), offset + len);
    const out = Buffer.allocUnsafe(Math.max(0, end - offset));
    if (out.length) fs.readSync(fd, out, 0, out.length, offset);
    this.stats.bytesRead += out.length; this.stats.readOps++;
    return new Uint8Array(out.buffer, out.byteOffset, out.length);
  }
  remove(name) {
    const fd = this.fds.get(name);
    if (fd !== undefined) { fs.closeSync(fd); this.fds.delete(name); }
    this.sizes.delete(name);
    try { fs.unlinkSync(this._p(name)); } catch (e) { /* 忽略 */ }
  }
  list() { return Array.from(this.sizes.keys()); }
  destroy() { this.list().forEach((n) => this.remove(n)); try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ } }
}
module.exports = { NodeDisk };
