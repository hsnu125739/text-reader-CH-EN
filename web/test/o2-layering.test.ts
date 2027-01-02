/**
 * O2 分層收斂鎖定測試：ai-decisions 拆解（domain 純型別/驗證、
 * core 邏輯）、player DI（ports 注入、app 組裝）、ESLint 矩陣與
 * no-cycle 強制＋例外清單。行為零改變由既有 433 測試與 corpus 護航。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  isValidAiDecisionRole,
  isValidAiHierarchyLevel,
  VALID_AI_ROLES,
} from '../src/domain/ai-decisions';
import { asSynthesisApiError } from '../src/core/player/ports';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../src');
const read = (rel: string) => readFileSync(path.join(SRC, rel), 'utf8');
const importsOf = (rel: string) =>
  [...read(rel).matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);

describe('O2 ai-decisions 拆解', () => {
  it('domain/ai-decisions 零 core/app/api/adapters 依賴，只留型別與驗證', () => {
    for (const spec of importsOf('domain/ai-decisions.ts')) {
      expect(spec).not.toMatch(/\.\.\/(core|app|api|adapters|components|hooks|parsers)\//);
    }
    const domain = read('domain/ai-decisions.ts');
    expect(domain).not.toMatch(/export function (apply|select|carry|restore|describe|expand|build|isDefault)/);
  });

  it('驗證語意不變：合法角色/棄權、層級 1–6/棄權', () => {
    expect(VALID_AI_ROLES.size).toBe(13);
    expect(isValidAiDecisionRole('heading')).toBe(true);
    expect(isValidAiDecisionRole('none')).toBe(true);
    expect(isValidAiHierarchyLevel(1)).toBe(true);
    expect(isValidAiHierarchyLevel(6)).toBe(true);
    expect(isValidAiHierarchyLevel(0)).toBe(false);
    expect(isValidAiHierarchyLevel(7)).toBe(false);
    expect(isValidAiHierarchyLevel(2.5)).toBe(false);
    expect(isValidAiHierarchyLevel('none')).toBe(true);
  });

  it('carry-over/merge/hierarchy 邏輯在 core/ai-decisions', () => {
    const core = read('core/ai-decisions.ts');
    for (const name of [
      'carryAiDecisionsExact',
      'applyAiMergeDecisions',
      'selectCrossPageMergePairs',
      'applyAiHierarchyDecisions',
      'selectBlocksForAiHierarchy',
      'applyAiDecisions',
      'selectAiWindow',
    ]) {
      expect(core).toContain(`export function ${name}`);
    }
  });
});

describe('O2 player DI 解耦', () => {
  it('core/player 零 api/client、adapters/db、app 直依', () => {
    for (const rel of [
      'core/player/ports.ts',
      'core/player/synthesis.ts',
      'core/player/preload.ts',
      'core/player/reader-player.ts',
      'core/player/facade.ts',
      'core/player/index.ts',
    ]) {
      for (const spec of importsOf(rel)) {
        expect(spec, `${rel} -> ${spec}`).not.toMatch(/\.\.\/\.\.\/(api|adapters|app)\//);
      }
    }
  });

  it('ports 定義 synthesizeFn/cacheStore，app/player-assembly 組裝實作', () => {
    const ports = read('core/player/ports.ts');
    expect(ports).toContain('synthesizeFn: SynthesizeFn');
    expect(ports).toContain('cacheStore: AudioCacheStorePort');
    const assembly = read('app/player-assembly.ts');
    expect(assembly).toContain("from '../api/client'");
    expect(assembly).toContain("from '../adapters/db'");
    expect(assembly).toContain('synthesizeFn: synthesizeTts');
  });

  it('合成錯誤結構判讀與 ApiClientError 語意一致', () => {
    const apiErr = Object.assign(new Error('額度用完'), {
      name: 'ApiClientError',
      code: 'QUOTA_EXCEEDED',
    });
    expect(asSynthesisApiError(apiErr)).toEqual({
      code: 'QUOTA_EXCEEDED',
      message: '額度用完',
    });
    expect(asSynthesisApiError(new Error('一般錯誤'))).toBeNull();
    expect(asSynthesisApiError('字串')).toBeNull();
  });
});

describe('O2 ESLint 矩陣與 no-cycle', () => {
  it('eslint.config 含矩陣、no-cycle 與明示例外清單', () => {
    const config = readFileSync(path.join(HERE, '../../eslint.config.mjs'), 'utf8');
    expect(config).toContain('LAYER_MATRIX');
    expect(config).toContain('LAYER_EXCEPTIONS');
    expect(config).toContain("'layering/matrix': 'error'");
    expect(config).toContain("'layering/no-cycle': 'error'");
    // 例外逐檔明示（不得整層放行）
    for (const file of [
      'domain/block-boundary.ts',
      'domain/types.ts',
      'core/rebuild.ts',
      'core/reanalyze.ts',
      'core/staged-loader.ts',
      'adapters/formats/pdf.ts',
      'adapters/formats/non-pdf.ts',
    ]) {
      expect(config).toContain(`file: '${file}'`);
    }
  });
});
