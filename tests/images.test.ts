import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile, symlink, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createCodexAdapter } from '../packages/codex/src/index.ts';
import type { FullThread } from '../packages/codex/src/protocol.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const main = 'aaaaaaaa-0000-4000-8000-000000000001';
const privateId = 'aaaaaaaa-0000-4000-8000-000000000002';
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGMQa3KGIwbiOABhUw2xXNfuuQAAAABJRU5ErkJggg==';
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'pier-photos-'));
  const picture = join(dir, 'view.png');
  await writeFile(picture, Buffer.from(png, 'base64'));
  await symlink(picture, join(dir, 'link.png'));
  const utf = (file: string) => pathToFileURL(file).href;
  const t: FullThread = {
    id: main,
    preview: 'Image fixture',
    cwd: dir,
    status: { type: 'notLoaded' },
    updatedAt: 1,
    turns: [
      {
        id: 't',
        status: 'completed',
        items: [
          { id: 'q', type: 'userMessage', content: [{ type: 'text', text: 'show images' }] },
          { id: 'v', type: 'imageView', path: utf(picture) },
          {
            id: 'g',
            type: 'imageGeneration',
            status: 'completed',
            savedPath: utf(join(dir, 'generated.png')),
            result: png,
          },
          { id: 'm', type: 'imageView', path: utf(join(dir, 'missing.png')) },
          { id: 's', type: 'imageView', path: utf(join(dir, 'link.png')) },
          { id: 'd', type: 'imageView', path: '/dev/null' },
          { id: 'a', type: 'agentMessage', text: 'finished', phase: 'final_answer' },
        ],
      },
    ],
  };
  const other: FullThread = { ...t, id: privateId, cwd: '/private', turns: [] };
  const adapter = createCodexAdapter({
    rpc: {
      request: async (method, p) => {
        if (method === 'thread/list') return { data: [t, other] };
        if (method === 'thread/read') return { thread: p.threadId === main ? t : other };
        throw Error(method);
      },
    },
  });
  const journal = new SendJournal(dir);
  const app = buildServer({
    journal,
    service: new PierService([{ source: 'image-fixture', adapter }], (s) => s.cwd === dir),
    webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  return {
    dir,
    t,
    app,
    baseUrl,
    client,
    token: journal.token,
    picture,
    close: async () => {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
test('session-bound authenticated thumbnails and originals permit recorded raster inputs only', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const id = (await f.client.list()).sessions[0].id;
  const detail = await f.client.read(id);
  const key = (item: string) => {
    const p = detail.messages.find((m) => m.id === 't/' + item)?.presentation;
    assert.ok(p?.kind === 'attachment' && p.imageKey);
    return p.imageKey;
  };
  assert.doesNotMatch(JSON.stringify(detail), new RegExp(png.slice(0, 30)));
  for (const size of ['thumb', 'full'] as const) {
    const blob = await f.client.image(id, key('v'), { size });
    assert.equal(blob.type, 'image/webp');
    assert.equal(Buffer.from(await blob.arrayBuffer()).toString('ascii', 8, 12), 'WEBP');
  }
  // The native generated snapshot remains viewable even when its savedPath was never present.
  assert.equal((await f.client.image(id, key('g'))).type, 'image/webp');
  for (const item of ['m', 's', 'd'])
    await assert.rejects(f.client.image(id, key(item)), { status: 404 });
  await assert.rejects(new PierClient({ baseUrl: f.baseUrl }).image(id, key('v')), {
    status: 401,
  });
  await assert.rejects(f.client.image(id.replace(main, privateId), key('v')), { status: 404 });
  await assert.rejects(f.client.image(id, 'f'.repeat(64)), { status: 404 });
  await assert.rejects(f.client.image(id, '../../etc/passwd'), { status: 400 });
  if (process.getuid?.() !== 0) {
    await chmod(f.picture, 0);
    await assert.rejects(f.client.image(id, key('v')), { status: 404 });
    await chmod(f.picture, 0o600);
  }
  await writeFile(f.picture, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await assert.rejects(f.client.image(id, key('v')), { status: 415 });
});
test(
  'browser loads protected thumbnails, handles a missing image, and navigates the gallery with arrows and Escape',
  { timeout: 35_000 },
  async (t) => {
    const f = await fixture();
    t.after(f.close);
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(9000);
    const imageRequests: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/images/')) imageRequests.push(r.url());
    });
    await page.goto(f.baseUrl + '/#token=' + encodeURIComponent(f.token));
    const imageSession = `[data-testid="session-row"][data-session-id$="${main}"]`;
    await page.locator(imageSession).click();
    const strip = page.getByTestId('turn-images').last();
    await strip.getByRole('button', { name: '查看 view.png' }).scrollIntoViewIfNeeded();
    await strip.getByAltText('view.png').waitFor();
    await strip.getByRole('button', { name: '查看 missing.png' }).getByText('图片不可用').waitFor();
    await strip.getByRole('button', { name: '查看 view.png' }).click();
    const dialog = page.getByRole('dialog', { name: '图片预览' });
    await dialog.getByAltText('view.png').waitFor();
    const stage = dialog.locator('.turn-image-viewport');
    const expectZoom = async (which: string) => {
      await stage.locator('xpath=self::*[' + which + ']').waitFor();
    };
    await page.keyboard.press('=');
    await expectZoom('number(@data-zoom)>1');
    await page.keyboard.press('-');
    await expectZoom('@data-zoom="1"');
    await dialog.getByAltText('view.png').dblclick();
    await expectZoom('number(@data-zoom)>=2.5');
    const bounds = await stage.boundingBox();
    assert.ok(bounds);
    const middle = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    const img = dialog.getByAltText('view.png');
    const firstTransform = await img.evaluate((el) => getComputedStyle(el).transform);
    await page.mouse.move(middle.x, middle.y);
    await page.mouse.down();
    await page.mouse.move(middle.x + 60, middle.y + 30, { steps: 5 });
    await page.mouse.up();
    await page.waitForFunction((before) => {
      const el = document.querySelector('.turn-image-viewport img');
      return el && getComputedStyle(el).transform !== before;
    }, firstTransform);
    await page.keyboard.press('0');
    await expectZoom('@data-zoom="1"');
    await page.mouse.wheel(0, -250);
    await expectZoom('number(@data-zoom)>1');
    const download = dialog.getByRole('link', { name: '下载图片' });
    assert.equal(await download.getAttribute('download'), 'view.webp');
    const original = dialog.getByRole('link', { name: '新标签页打开' });
    assert.match((await original.getAttribute('href')) ?? '', /^blob:/);
    assert.match((await original.getAttribute('rel')) ?? '', /noopener/);
    await page.keyboard.press('ArrowRight');
    await dialog.getByAltText('generated.png').waitFor();
    await expectZoom('@data-zoom="1"');
    await page.keyboard.press('ArrowLeft');
    await dialog.getByAltText('view.png').waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    const mobile = await browser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    await mobile.goto(f.baseUrl + '/#token=' + encodeURIComponent(f.token));
    await mobile.getByTestId('mobile-sidebar-toggle').tap();
    await mobile.locator(imageSession).tap();
    await mobile.getByRole('button', { name: '查看 view.png' }).tap();
    const mobileDialog = mobile.getByRole('dialog', { name: '图片预览' }),
      area = mobileDialog.locator('.turn-image-viewport');
    await mobileDialog.getByAltText('view.png').waitFor();
    const box = await area.boundingBox();
    assert.ok(box);
    const x = box.x + box.width / 2,
      y = box.y + box.height / 2;
    const cdp = await mobile.context().newCDPSession(mobile);
    async function touch(
      type: 'touchStart' | 'touchMove' | 'touchEnd',
      ...points: { x: number; y: number; id: number }[]
    ) {
      await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
    }
    await touch('touchStart', { x: x - 20, y, id: 1 }, { x: x + 20, y, id: 2 });
    await touch('touchMove', { x: x - 58, y, id: 1 }, { x: x + 58, y, id: 2 });
    await touch('touchEnd');
    await area.locator('xpath=self::*[number(@data-zoom)>1.5]').waitFor();
    await mobile.touchscreen.tap(x, y);
    await mobile.touchscreen.tap(x, y);
    await area.locator('xpath=self::*[@data-zoom="1"]').waitFor();
    await touch('touchStart', { x: x + 80, y, id: 1 });
    await touch('touchMove', { x: x - 80, y, id: 1 });
    await touch('touchEnd');
    await mobileDialog.getByAltText('generated.png').waitFor();
    await mobile.close();
    assert.ok(imageRequests.some((s) => s.endsWith('size=full')));
    assert.ok(imageRequests.every((s) => !s.includes(f.token) && !s.includes(f.dir)));
  },
);
