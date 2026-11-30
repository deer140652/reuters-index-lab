/*
 * disk.js
 * -------
 * 「磁碟」的抽象層。BSBI 與 SPIMI 把 partial index 與最終索引寫到這裡，
 * 合併與檢索時再從這裡讀回來；所有讀寫都會被計數（位元組數、I/O 次數）。
 *
 *   VirtualDisk：網頁用。檔案存在記憶體的 Uint8Array 中，但只能透過
 *                append / readAt 存取，和真實檔案一樣必須「寫出去、讀回來」。
 *   NodeDisk   ：Node 用（scripts/node-disk.js），真的寫到暫存資料夾。
 *
 * 兩者介面相同：
 *   append(name, Uint8Array)   在檔尾追加
 *   close(name)                寫完
 *   size(name)                 檔案大小（bytes）
 *   readAt(name, offset, len)  讀出一段，回傳 Uint8Array
 *   remove(name) / list()
 *   stats                      { bytesWritten, bytesRead, writeOps, readOps }
 *
 * 另外提供 ByteWriter / ByteReader：有固定大小緩衝區的二進位讀寫器
 * （little-endian u16 / u32、UTF-8 字串）。
 *
 * 對外公開為 Disk。
 */
(function (global) {
  "use strict";

  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function newStats() { return { bytesWritten: 0, bytesRead: 0, writeOps: 0, readOps: 0 }; }

  // -------------------------------------------------------------------
  // VirtualDisk
  // -------------------------------------------------------------------
  class VirtualDisk {
    constructor() { this.files = new Map(); this.stats = newStats(); }
    append(name, chunk) {
      let f = this.files.get(name);
      if (!f) { f = { chunks: [], size: 0, data: null }; this.files.set(name, f); }
      f.chunks.push(chunk.slice());           // 複製：呼叫端之後會重用緩衝區
      f.size += chunk.length;
      f.data = null;
      this.stats.bytesWritten += chunk.length; this.stats.writeOps++;
    }
    close(name) { this._data(name); }
    _data(name) {
      const f = this.files.get(name);
      if (!f) throw new Error("沒有這個檔案：" + name);
      if (!f.data) {
        const out = new Uint8Array(f.size);
        let o = 0;
        f.chunks.forEach((c) => { out.set(c, o); o += c.length; });
        f.data = out; f.chunks = [out];
      }
      return f.data;
    }
    size(name) { const f = this.files.get(name); return f ? f.size : 0; }
    readAt(name, offset, len) {
      const d = this._data(name);
      const end = Math.min(d.length, offset + len);
      this.stats.bytesRead += end - offset; this.stats.readOps++;
      return d.slice(offset, end);
    }
    remove(name) { this.files.delete(name); }
    list() { return Array.from(this.files.keys()); }
    resetStats() { this.stats = newStats(); }
  }

  // -------------------------------------------------------------------
  // ByteWriter：累積在固定大小的緩衝區，滿了才寫到磁碟
  // -------------------------------------------------------------------
  class ByteWriter {
    constructor(disk, name, bufSize) {
      this.disk = disk; this.name = name;
      this.buf = new Uint8Array(bufSize || 65536);
      this.view = new DataView(this.buf.buffer);
      this.pos = 0; this.written = 0;
    }
    _need(n) { if (this.pos + n > this.buf.length) this.flush(); }
    u16(v) { this._need(2); this.view.setUint16(this.pos, v, true); this.pos += 2; }
    u32(v) { this._need(4); this.view.setUint32(this.pos, v, true); this.pos += 4; }
    u32s(arr, from, to) {            // 連續寫入一串 u32（postings）
      for (let i = from; i < to; i++) this.u32(arr[i]);
    }
    str(s) {
      const b = enc.encode(s);
      this.u16(b.length); this._need(b.length);
      this.buf.set(b, this.pos); this.pos += b.length;
    }
    get offset() { return this.written + this.pos; }   // 目前寫到檔案的第幾個 byte
    flush() {
      if (!this.pos) return;
      this.disk.append(this.name, this.buf.subarray(0, this.pos));
      this.written += this.pos; this.pos = 0;
    }
    close() { this.flush(); this.disk.close(this.name); return this.written; }
  }

  // -------------------------------------------------------------------
  // ByteReader：一次從磁碟讀入一個緩衝區大小的資料，循序解碼
  // -------------------------------------------------------------------
  class ByteReader {
    constructor(disk, name, bufSize) {
      this.disk = disk; this.name = name;
      this.bufSize = bufSize || 65536;
      this.fileSize = disk.size(name);
      this.fileOff = 0;                 // 緩衝區開頭對應的檔案位置
      this.buf = new Uint8Array(0); this.view = null; this.pos = 0;
    }
    eof() { return this.fileOff + this.pos >= this.fileSize; }
    _need(n) {
      if (this.pos + n <= this.buf.length) return;
      const keep = this.buf.subarray(this.pos);
      const start = this.fileOff + this.pos;
      const more = this.disk.readAt(this.name, start + keep.length, Math.max(this.bufSize, n) - keep.length);
      const nb = new Uint8Array(keep.length + more.length);
      nb.set(keep); nb.set(more, keep.length);
      this.buf = nb; this.view = new DataView(nb.buffer); this.fileOff = start; this.pos = 0;
      if (nb.length < n) throw new Error("檔案提早結束：" + this.name);
    }
    u16() { this._need(2); const v = this.view.getUint16(this.pos, true); this.pos += 2; return v; }
    u32() { this._need(4); const v = this.view.getUint32(this.pos, true); this.pos += 4; return v; }
    u32s(n) {
      const out = new Uint32Array(n);
      for (let i = 0; i < n; i++) out[i] = this.u32();
      return out;
    }
    str() {
      const n = this.u16(); this._need(n);
      const s = dec.decode(this.buf.subarray(this.pos, this.pos + n)); this.pos += n; return s;
    }
  }

  const utf8Len = (s) => {
    let n = 0;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); n += c < 0x80 ? 1 : c < 0x800 ? 2 : 3; }
    return n;
  };

  global.Disk = { VirtualDisk, ByteWriter, ByteReader, utf8Len, newStats };
})(typeof window !== "undefined" ? window : globalThis);
