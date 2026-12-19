'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const { join } = require('node:path');

const buf = Buffer.allocUnsafe(256 * 1024);
function digest(file) {
  const sha = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    let n;
    while ((n = fs.readSync(fd, buf)) > 0) sha.update(buf.subarray(0, n));
    return sha.digest('hex');
  } finally { fs.closeSync(fd); }
}
function describe(dir, fileName) {
  const file = join(dir, fileName);
  return { fileName, size: fs.statSync(file).size, sha256: digest(file) };
}
module.exports = { digest, describe };
