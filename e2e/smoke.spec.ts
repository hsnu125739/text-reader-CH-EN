import { expect, test, type Page } from '@playwright/test';

/**
 * 三條 E2E 冒煙（O4 / D-16）。後端全 mock（page.route 攔 /api/**），
 * 不真打 AI/TTS、不需通行碼真值。覆蓋 unit test 蓋不到的整合縫：
 * 匯入→播放→進度持久化、刪除 tombstone 跨分頁不復活、429 降級提示。
 */

const SAMPLE = [
  '冒煙測試文章',
  '',
  '第一句話用來確認匯入成功。',
  '第二句話用來確認播放進度。',
  '第三句話用來確認重新載入後仍記得位置。',
  '第四句話是結尾，確保總句數足夠。',
].join('\n');

/** 0.1 秒靜音 WAV，讓 <audio> 能真的 play/ended 而不依賴真 TTS。 */
function silentWav(): Buffer {
  const sampleRate = 8000;
  const samples = 800;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 12);
  buf.writeUInt16LE(1, 16);
  buf.writeUInt16LE(1, 18);
  buf.writeUInt32LE(sampleRate, 20);
  buf.writeUInt32LE(sampleRate * 2, 24);
  buf.writeUInt16LE(2, 28);
  buf.writeUInt16LE(16, 30);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  return buf;
}

const QUOTA = {
  monthKey: '2027-01',
  aiRequestsToday: 0,
  tiers: {
    wavenet: { tier: 'wavenet', usedChars: 0, hardLimitChars: 3_600_000, freeTierChars: 4_000_000 },
    neural2: { tier: 'neural2', usedChars: 0, hardLimitChars: 900_000, freeTierChars: 1_000_000 },
    chirp3_hd: { tier: 'chirp3_hd', usedChars: 0, hardLimitChars: 900_000, freeTierChars: 1_000_000 },
  },
};

async function mockBackend(page: Page, opts: { classifyStatus?: number } = {}): Promise<void> {
  await page.route('**/api/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    const json = (status: number, body: unknown) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        headers: { 'X-Contract-Version': '3' },
        body: JSON.stringify(body),
      });
    switch (pathname) {
      case '/api/auth/verify':
        return json(200, { ok: true, contractVersion: 3 });
      case '/api/quota':
        return json(200, QUOTA);
      case '/api/voices':
        return json(200, { voices: [], source: 'fallback' });
      case '/api/ai-classify':
        if (opts.classifyStatus && opts.classifyStatus !== 200) {
          return json(opts.classifyStatus, {
            error: { code: 'RATE_LIMITED', message: 'AI 額度達速率限制' },
          });
        }
        return json(200, { category: 'prose', confidence: 0.95 });
      case '/api/tts':
        return route.fulfill({
          status: 200,
          contentType: 'audio/wav',
          headers: {
            'X-Contract-Version': '3',
            'x-tts-chars-charged': '10',
            'x-tts-tier-remaining': '3599990',
          },
          body: silentWav(),
        });
      default:
        // ai-clean / ai-hierarchy 等背景整理：回空決策即可，不阻斷閱讀。
        return json(200, { decisions: [] });
    }
  });
}

async function unlockAndImport(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByLabel('通行碼').fill('e2e-passcode');
  await page.getByRole('button', { name: /解鎖|進入|確認/ }).click();
  await expect(page.getByRole('button', { name: /匯入/ }).first()).toBeVisible();
  await page.getByRole('button', { name: /匯入/ }).first().click();
  await page.getByRole('textbox', { name: '內容' }).fill(SAMPLE);
  await page.getByRole('button', { name: '匯入並閱讀' }).click();
  await expect(page.locator('.reader-sentence').first()).toBeVisible({ timeout: 60_000 });
}

test('匯入播放後進度留存（重新載入仍記得位置）', async ({ page }) => {
  await mockBackend(page);
  await unlockAndImport(page);

  // 點第三句播放（mock TTS 回靜音 WAV），進度應推進並持久化。
  const sentences = page.locator('.reader-sentence');
  await sentences.nth(2).click();
  await expect(sentences.nth(2)).toHaveAttribute('aria-current', 'true');

  await page.getByRole('button', { name: '返回書架' }).click();
  await expect(page.locator('.doc-card')).toHaveCount(1);
  await expect(page.locator('.doc-meta')).toContainText(/進度 [3-9]\d* \//);

  await page.reload();
  await expect(page.locator('.doc-card')).toHaveCount(1);
  await expect(page.locator('.doc-meta')).toContainText(/進度 [3-9]\d* \//);
});

test('刪除後 tombstone 不復活（跨分頁＋重新載入）', async ({ page, context }) => {
  await mockBackend(page);
  await unlockAndImport(page);
  await page.getByRole('button', { name: '返回書架' }).click();
  await expect(page.locator('.doc-card')).toHaveCount(1);

  // 第二分頁先開著書架（背景寫入/同步不應把已刪文件寫回來）。
  const page2 = await context.newPage();
  await mockBackend(page2);
  await page2.goto('/');
  await expect(page2.locator('.doc-card')).toHaveCount(1);

  await page.getByRole('button', { name: /^刪除 / }).click();
  await page.getByRole('button', { name: '確認刪除' }).click();
  await expect(page.locator('.doc-card')).toHaveCount(0);

  await page.reload();
  await expect(page.locator('.doc-card')).toHaveCount(0);
  await page2.reload();
  await expect(page2.locator('.doc-card')).toHaveCount(0);
  await expect(page2.getByText('書架目前是空的')).toBeVisible();
});

test('AI 分類 429 時降級提示且仍可閱讀（不阻斷匯入）', async ({ page }) => {
  await mockBackend(page, { classifyStatus: 429 });
  await unlockAndImport(page);
  await expect(page.getByRole('status')).toContainText('AI 分類失敗，已降級為一般文章規則');
  // 降級後內容仍在、可朗讀（句子按鈕存在）。
  await expect(page.locator('.reader-sentence').first()).toContainText('冒煙測試文章');
});
