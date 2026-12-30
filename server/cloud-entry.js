#!/usr/bin/env node
/**
 * 云端轻量版启动入口（0.13.0）：CLOUD_LIGHT=1 node server/cloud-entry.js
 * 只服务 L1/L2 轻量数据（没有邮箱、手机、原始文件、信息确认、邮件、审计、MCP）；
 * 通常由 scripts/make-cloud-bundle.mjs 生成的 dist-cloud/ 目录直接运行。
 */
process.env.CLOUD_LIGHT = '1';
await import('./cloud-server.js');
