#!/usr/bin/env node
/**
 * 本機私有 corpus 建立工具（O4 / D-16）。
 *
 * 真實檔案永不入 GitHub：本工具只依「本機 manifest」把使用者檔案複製到
 * corpus/private/<id>/source.<ext> 並產生 case.json；corpus/private/ 已被
 * .gitignore 排除，baseline 亦只在本機產生（private 案例明細只存 hash）。
 *
 * 用法：
 *   1. 建立 corpus/private-manifest.local.json（*.local 已 gitignore），格式：
 *      [{ "id": "f1-sheet-music", "category": "sheet_music",
 *         "source": "/absolute/path/to/real-file.pdf" }, ...]
 *      category 可選：prose / academic / sheet_music / slides / bible_outline
 *      （指定類別＝fake 分類，不打真 AI）。
 *   2. node corpus/tools/setup-private-corpus.mjs [manifest 路徑]
 *   3. UPDATE_CORPUS_BASELINE=1 npm run corpus   # 本機產生 baseline（先人審差異，Q-18）
 *   4. npm run corpus                            # 之後回歸比對
 *   5. git status --porcelain                    # 應不含任何真實檔 / private baseline
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifestPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(ROOT, 'corpus/private-manifest.local.json');

if (!existsSync(manifestPath)) {
  console.error(`找不到 manifest：${manifestPath}\n請先依本檔檔頭格式建立（*.local 不入 git）。`);
  process.exit(1);
}

const entries = JSON.parse(readFileSync(manifestPath, 'utf8'));
if (!Array.isArray(entries) || entries.length === 0) {
  console.error('manifest 必須是非空陣列。');
  process.exit(1);
}

const CATEGORIES = new Set(['prose', 'academic', 'sheet_music', 'slides', 'bible_outline']);
for (const entry of entries) {
  const { id, category, source } = entry;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id ?? '')) throw new Error(`id 不合法：${id}`);
  if (!CATEGORIES.has(category)) throw new Error(`[${id}] category 不合法：${category}`);
  if (!source || !existsSync(source)) throw new Error(`[${id}] 來源檔不存在：${source}`);
  const ext = path.extname(source).toLowerCase();
  const dir = path.join(ROOT, 'corpus/private', id);
  mkdirSync(dir, { recursive: true });
  copyFileSync(source, path.join(dir, `source${ext}`));
  writeFileSync(
    path.join(dir, 'case.json'),
    `${JSON.stringify({ id, license: 'private', category }, null, 2)}\n`,
    'utf8',
  );
  console.log(`private/${id} ← ${path.basename(source)} (${category})`);
}
console.log(
  `\n完成 ${entries.length} 案例。接著：UPDATE_CORPUS_BASELINE=1 npm run corpus 產生本機 baseline，` +
    '\n並以 git status --porcelain 確認真實檔與 baseline 未被 git 追蹤。',
);
