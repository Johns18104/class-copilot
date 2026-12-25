#!/usr/bin/env node
/**
 * 把本地磁盘 DATA_DIR/uploads 下的历史文件补传到已配置的对象存储。
 * 用法（需先设好 S3_* 环境变量，或 .env 文件）：
 *   node --env-file=.env scripts/uploads-to-s3.mjs
 * 特性：只补传不删除本地文件；已存在的对象会被覆盖为本地版本（幂等）；失败列出原因并以非 0 退出。
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../server/config.js';
import { createStorage } from '../server/storage.js';

if (config.storage.mode !== 's3') {
  console.error('当前未启用对象存储：请先设置 S3_ENDPOINT / S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY 等环境变量。');
  process.exit(2);
}

const storage = createStorage(config);
const root = path.resolve(config.uploadsDir);

async function walk(dir, list = []) {
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return list;
    throw err;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) await walk(full, list);
    else if (ent.isFile()) list.push(full);
  }
  return list;
}

const files = await walk(root);
if (!files.length) {
  console.log(`本地目录没有需要补传的文件：${root}`);
  process.exit(0);
}

let done = 0;
const failed = [];
for (const full of files) {
  const key = path.relative(root, full).split(path.sep).join('/');
  try {
    const buf = await fs.promises.readFile(full);
    await storage.put(key, buf);
    done++;
    console.log(`✓ ${key}（${buf.length} 字节）`);
  } catch (err) {
    failed.push({ key, reason: err && err.message ? err.message : String(err) });
    console.error(`✗ ${key}：${failed[failed.length - 1].reason}`);
  }
}

console.log(`\n补传完成：成功 ${done} / 共 ${files.length}，失败 ${failed.length}`);
if (failed.length) process.exit(1);
