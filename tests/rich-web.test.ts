import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { history, readToolBody } from '../packages/codex/src/messages.ts';
import type { FullThread } from '../packages/codex/src/protocol.ts';
import { PierService } from '../packages/core/src/service.ts';
import { selectExchanges } from '../packages/core/src/timeline.ts';
import type { Adapter, NativeChange, NativeSession } from '../packages/core/src/index.ts';

const fence = (lang: string, source: unknown) =>
  ['```' + lang, typeof source === 'string' ? source : JSON.stringify(source), '```'].join('\n');
const files = {
  id: 'edit',
  type: 'fileChange',
  status: 'completed',
  changes: [
    {
      path: 'src/report.ts',
      kind: { type: 'update' },
      diff:
        '@@ -1 +1,31 @@\n-old title\n+new title\n' +
        '+an extra report entry to verify deferred diff loading\n'.repeat(30),
    },
  ],
};
const view = {
  title: '索引详情',
  fallback: '项目索引',
  sections: [
    {
      items: [
        { type: 'metric', label: '文档数量', value: '42' },
        { type: 'row', title: '按来源查看', action: { id: 'to-origin', push: { page: 'origin' } } },
        { type: 'button', title: '请求重建索引', action: { id: 'build', reply: '现在重建' } },
      ],
    },
  ],
  pages: { origin: { sections: [{ items: [{ type: 'text', text: '来自本地项目' }] }] } },
};
const unsafeView = {
  fallback: '此卡仅有文本摘要',
  sections: [
    { items: [{ type: 'html', html: '<script>window.attemptedCardScript = true</script>' }] },
  ],
};
const markdown = [
  '# 项目报告',
  '| 阶段 | 结果 |\n| --- | --- |\n| 审阅 | 完成 |',
  '\\(x^2\\)',
  fence('ts', 'const value: number = 42; // <img src="https://media.invalid/in-code.png">'),
  fence('mermaid', 'flowchart LR\nA[Input] --> B[Output]'),
  fence('persona-view', view),
  fence('persona-view', unsafeView),
  fence('persona-card', {
    type: 'ring',
    title: '计数分布',
    segments: [
      { label: '成功', value: 4 },
      { label: '失败', value: 1 },
    ],
  }),
  '![来自模型的图片](https://media.invalid/pier.png)',
].join('\n\n');

test(
  'native rich transcripts keep opened work, render safe cards, and update on native activity',
  { timeout: 55_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-rich-'));
    const id = 'b2345678-1234-4234-9234-123456789012';
    const project = join(dir, 'project');
    const stamp = '2026-05-02T10:00:00Z';
    const session: NativeSession = {
      nativeId: id,
      cwd: project,
      updatedAt: stamp,
      title: '原生渲染回归',
      activity: { state: 'running' },
    };
    const other: NativeSession = {
      ...session,
      title: '另一段会话',
      nativeId: 'c2345678-1234-4234-9234-123456789012',
      updatedAt: '2026-05-01T00:00:00Z',
      activity: { state: 'idle' },
    };
    const thread: FullThread = {
      id,
      cwd: project,
      preview: session.title,
      updatedAt: Date.parse(stamp) / 1000,
      status: { type: 'active' },
      historyMode: 'paginated',
      turns: [
        ...Array.from({ length: 26 }, (_, i) => ({
          id: 'older-' + i,
          status: 'completed',
          items: [
            { id: 'q', type: 'userMessage', content: [{ type: 'text', text: '之前的问题 ' + i }] },
            { id: 'note', type: 'agentMessage', phase: 'final_answer', text: '历史条目 ' + i },
          ],
        })),

        {
          id: 'prior',
          status: 'completed',
          items: [
            {
              id: 'ask',
              type: 'userMessage',
              content: [{ type: 'text', text: '请汇总项目。\n'.repeat(16) + '最后一行。' }],
            },
            {
              id: 'narration',
              type: 'agentMessage',
              phase: 'commentary',
              text: '正在运行第一批命令。',
            },
            {
              id: 'thinking',
              type: 'reasoning',
              summary: ['**Comparing commands**\n\n只展示公开的步骤说明。'],
            },
            { id: 'empty-thought', type: 'reasoning', summary: [] },
            { id: 'command-a', type: 'commandExecution', command: 'read-a', status: 'completed' },
            { id: 'command-b', type: 'commandExecution', command: 'read-b', status: 'completed' },
            { id: 'command-c', type: 'commandExecution', command: 'read-c', status: 'completed' },
            {
              id: 'second-report',
              type: 'agentMessage',
              phase: 'commentary',
              text: '接下来修改文件。',
            },
            files,
            {
              id: 'git',
              type: 'commandExecution',
              command: 'git status',
              status: 'failed',
              aggregatedOutput: 'fixture failed',
              exitCode: 2,
            },
            {
              id: 'plan',
              type: 'dynamicToolCall',
              tool: 'update_plan',
              status: 'completed',
              arguments: { plan: [{ step: '整理原生记录', status: 'completed' }] },
            },
            { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: markdown },
          ],
        },
        {
          id: 'current',
          status: 'inProgress',
          items: [
            { id: 'ask2', type: 'userMessage', content: [{ type: 'text', text: '再查一次。' }] },
            { id: 'live-thought', type: 'reasoning', summary: ['检查新数据。'] },
            {
              id: 'live-tool',
              type: 'commandExecution',
              status: 'inProgress',
              command: 'read-report',
            },
          ],
        },
      ],
    };
    let notify: ((hint: NativeChange) => void) | undefined;
    let writes = 0;
    let toolReads = 0;
    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [session, other];
      },
      async lookup(key) {
        assert.ok(key === id || key === other.nativeId);
        return key === id ? session : other;
      },
      async observe(fn) {
        notify = fn;
        return () => {
          notify = undefined;
        };
      },
      async read(key, options) {
        return {
          session: await this.lookup(key),
          access: { mode: 'read-only', reason: '历史会话' },
          turns:
            key === id
              ? thread.turns.map((t) => ({
                  id: t.id,
                  status: t.status === 'inProgress' ? ('running' as const) : ('completed' as const),
                  ...(t.id === 'prior' ? { durationMs: 1_034_000 } : {}),
                }))
              : undefined,
          messages:
            key === id
              ? history(thread, options?.toolBodies)
              : [{ role: 'assistant', id: 'other', text: '另一段原始记录。' }],
        };
      },
      async readToolBody(key, ref) {
        assert.equal(key, id);
        assert.equal(ref.turnId, 'prior');
        assert.equal(ref.itemId, files.id);
        toolReads++;
        return { source: session, body: readToolBody(files, ref, id) };
      },
      async send() {
        writes++;
        throw new Error('unexpected delivery');
      },
    };
    const journal = new SendJournal(dir);
    const server = buildServer({
      journal,
      service: new PierService([{ adapter, source: 'local' }], (s) => s.cwd === project),
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    let browser;
    try {
      const address = await server.listen({ host: '127.0.0.1', port: 0 });
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        headless: true,
      });
      const page = await browser.newPage({
        viewport: { width: 1140, height: 760 },
        reducedMotion: 'reduce',
      });
      page.setDefaultTimeout(12_000);
      const errors: string[] = [],
        external: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route('https://media.invalid/**', async (route) => {
        external.push(route.request().url());
        await route.abort();
      });
      // A rolling daemon restart makes the TLS gateway temporarily answer 502. The existing
      // browser tab must recover the stream, clear its status, and receive the native changes below.
      let streamAttempts = 0;
      let releaseUpstream!: () => void;
      const upstreamReady = new Promise<void>((resolve) => {
        releaseUpstream = resolve;
      });
      await page.route('**/api/events', async (route) => {
        if (++streamAttempts === 1)
          return route.fulfill({ status: 502, body: 'Upstream unavailable' });
        await upstreamReady;
        await route.continue();
      });
      await page.goto(address + '/#token=' + journal.token, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('session-row').filter({ hasText: session.title }).click();
      const connectionBanner = page.getByTestId('connection-banner');
      await connectionBanner.waitFor();
      releaseUpstream();
      await connectionBanner.waitFor({ state: 'hidden' });
      assert.ok(streamAttempts >= 2);
      const transcript = page.getByTestId('transcript');
      await transcript.getByRole('heading', { name: '项目报告' }).waitFor();
      await transcript.getByTestId('mermaid').getByRole('img', { name: 'Mermaid 图表' }).waitFor();
      await transcript.locator('math').waitFor();
      const code = transcript.locator('.flow-code').filter({ hasText: 'const value' });
      await code.scrollIntoViewIfNeeded();
      await code.locator('.hljs-keyword').filter({ hasText: 'const' }).waitFor();
      const indicator = page.locator('.thread-head .activity-running i');
      assert.equal(await indicator.evaluate((el) => getComputedStyle(el).animationName), 'none');

      const prior = transcript.locator('[data-turn="prior"]');
      assert.equal(await prior.locator('.entry-assistant').count(), 3);
      assert.equal(await prior.getByText('正在运行第一批命令。', { exact: true }).count(), 1);
      const userBubble = prior.getByTestId('message').filter({ hasText: '最后一行。' }).first();
      await userBubble.getByRole('button', { name: '展开' }).click();
      await userBubble.getByRole('button', { name: '收起' }).click();
      const card = transcript.getByTestId('interactive-card').filter({ hasText: '索引详情' });
      await card.getByText('42', { exact: true }).waitFor();
      await card.getByRole('button', { name: '查看 · 按来源查看' }).click();
      await transcript.getByText('来自本地项目', { exact: true }).waitFor();
      await transcript.getByRole('button', { name: '返回上一页' }).click();
      assert.ok(await card.getByRole('button', { name: '请求重建索引' }).isDisabled());
      await transcript.getByText('此卡仅有文本摘要', { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => Reflect.has(window, 'attemptedCardScript')), false);
      const chart = transcript.getByRole('figure', { name: '图表' });
      await chart.locator('canvas').waitFor();
      await page.waitForFunction(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('.flow-chart canvas');
        const ctx = canvas?.getContext('2d');
        return (
          canvas &&
          ctx &&
          ctx.getImageData(0, 0, canvas.width, canvas.height).data.some((n) => n !== 0)
        );
      });

      await chart.getByText('图表数据', { exact: true }).click();
      await chart.getByRole('cell', { name: '4', exact: true }).waitFor();
      assert.deepEqual(external, []);
      const groups = prior.getByTestId('work-group');
      assert.equal(await groups.count(), 2);
      const past = groups.first();
      const edits = groups.last();
      const toggle = past.locator('.flow-work-toggle');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      await toggle.click();
      assert.equal(await past.getByText('正在运行第一批命令。', { exact: true }).count(), 0);
      await edits.locator('.flow-work-toggle').click();
      assert.equal(
        await edits
          .locator('details')
          .filter({ has: page.getByText('编辑 1 个文件 · 运行 1 条命令', { exact: true }) })
          .first()
          .getAttribute('open'),
        '',
      );
      // Structured checklists belong to the plan projection, never duplicate work traces.
      const expectedSteps = [{ text: '整理原生记录', status: 'completed' }];
      const priorPlan = history(thread).find(
        (message) => message.turnId === 'prior' && message.presentation?.kind === 'plan',
      );
      assert.deepEqual(
        priorPlan?.presentation?.kind === 'plan' ? priorPlan.presentation.steps : undefined,
        expectedSteps,
      );
      const priorExchange = selectExchanges(history(thread)).find(
        (exchange) => exchange.nativeTurnId === 'prior',
      );
      assert.deepEqual(priorExchange?.latestStepsPlan?.steps, expectedSteps);
      assert.equal(await prior.getByText('整理原生记录', { exact: true }).count(), 0);
      assert.equal(await page.getByTestId('plan-dock').count(), 0);
      const actions = past.getByText('运行 3 条命令', { exact: true });
      await past.getByTestId('reasoning').waitFor();
      await actions.click();
      await past.getByTestId('reasoning').waitFor({ state: 'detached' });
      await actions.click();
      await past.getByTestId('reasoning').waitFor();
      assert.equal(await past.getByTestId('reasoning').count(), 1);
      const thought = past.getByTestId('reasoning');
      await thought.getByText('Comparing commands', { exact: true }).waitFor();
      assert.match(await thought.innerText(), /Comparing commands 只展示公开的步骤说明/);
      await thought.click();
      assert.match(await thought.innerText(), /只展示公开的步骤说明/);
      await past.getByText('read-b', { exact: true }).waitFor();
      const edit = edits.getByTestId('tool-step').filter({ hasText: '修改文件' });
      assert.equal(
        toolReads,
        0,
        'collapsed groups and visible step summaries must not read tool bodies',
      );
      await edit.locator(':scope > summary').click();
      await edit.getByText('src/report.ts', { exact: true }).click();
      await edit.getByTestId('diff').getByText('+new title', { exact: true }).waitFor();
      assert.equal(toolReads, 1);
      await edit.locator(':scope > summary').click();
      await edit.locator(':scope > summary').click();
      await edit.getByText('src/report.ts', { exact: true }).click();
      await edit.getByTestId('diff').getByText('+new title', { exact: true }).waitFor();
      assert.equal(toolReads, 1, 'reopening the same exact body uses the scoped cache');
      await transcript.getByRole('button', { name: /查看更早|向上滚动加载更早/ }).click();
      await transcript.getByText('历史条目 0', { exact: true }).waitFor();
      const live = transcript.locator('[data-turn="current"]').getByTestId('work-group');
      await live.getByRole('button', { name: /正在工作.*已执行 1 步/ }).click();
      await live.getByTestId('tool-step').locator('summary').click();
      // Update the original native item. The real daemon observer -> journal -> SSE -> SDK path rereads the same tool.
      const turn = thread.turns.find((t) => t.id === 'current')!;
      Object.assign(turn.items[2], {
        status: 'completed',
        exitCode: 0,
        aggregatedOutput: 'SECOND SNAPSHOT',
      });
      assert.ok(notify, 'native observer registered');
      notify({ nativeId: id, scope: 'messages' });
      await live.getByText('SECOND SNAPSHOT', { exact: true }).waitFor();
      turn.items.push({ id: 'reply-current', type: 'agentMessage', text: '新的 **半句' });
      notify({ nativeId: id, scope: 'messages' });
      await transcript
        .locator('[data-turn="current"] > .entry-assistant')
        .getByText('半句', { exact: true })
        .waitFor();
      assert.equal(await live.getByText('半句', { exact: true }).count(), 0);
      turn.items[3].text = '新的 **完整句子**。';
      turn.status = 'completed';
      session.activity = { state: 'idle' };
      session.updatedAt = '2026-05-02T10:01:00Z';
      notify({ nativeId: id, scope: 'session' });
      await transcript.getByText('完整句子', { exact: true }).waitFor();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      await edit.getByTestId('diff').getByText('+new title', { exact: true }).waitFor();
      await transcript.getByText('历史条目 0', { exact: true }).waitFor();
      await page.setViewportSize({ width: 390, height: 844 });
      const themeBackgrounds: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate(
          (value) => document.documentElement.setAttribute('data-theme', value),
          theme,
        );
        themeBackgrounds.push(
          await page.evaluate(() => getComputedStyle(document.body).backgroundColor),
        );
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        );
        assert.equal(await transcript.getByText('完整句子', { exact: true }).count(), 1);
      }
      assert.notEqual(
        themeBackgrounds[0],
        themeBackgrounds[1],
        'light/dark must apply distinct native page styles',
      );

      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      assert.equal(
        await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches),
        true,
      );
      await page.getByRole('button', { name: '‹ 会话列表' }).click();
      await page.getByTestId('session-row').filter({ hasText: other.title }).click();
      await transcript.getByText('另一段原始记录。', { exact: true }).waitFor();
      assert.equal(await transcript.getByTestId('work-group').count(), 0);
      assert.equal(writes, 0);
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
    } finally {
      await browser?.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
