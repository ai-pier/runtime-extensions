import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readVisualization, visualizationParts } from '../src/visualization.ts';
import type { FullThread } from '../src/protocol.ts';

function threadWithVisualization(
  threadId: string,
  cwd: string,
  htmlPath: string,
): {
  thread: FullThread;
  key: string;
} {
  const marker = `\uE200visualize\uE202${JSON.stringify({ path: htmlPath, title: 'Chart' })}\uE201`;
  const parts = visualizationParts(marker, threadId, 'turn-1', 'item-2');
  const ref = parts.find((p): p is Extract<(typeof parts)[number], { ref: unknown }> => 'ref' in p);
  assert.ok(ref);
  return {
    key: ref.ref.key,
    thread: {
      id: threadId,
      cwd,
      preview: 'chart',
      updatedAt: 1_700_000_000,
      status: { type: 'idle' },
      turns: [
        {
          id: 'turn-1',
          status: 'completed',
          items: [{ id: 'item-2', type: 'agentMessage', text: marker }],
        },
      ],
    },
  };
}

test('readVisualization serves thread-scoped codexHome files and authorized cwd visualizations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-codex-viz-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const codexHome = join(root, '.codex');
  const workspace = join(root, 'workspace');
  const homeViz = join(codexHome, 'visualizations', '2026', '12', '27', 'thread-a', 'native.html');
  const cwdViz = join(workspace, 'visualizations', 'tsukuba-corner.html');
  const workViz = join(workspace, 'work', 'diagram.htm');
  await mkdir(join(codexHome, 'visualizations', '2026', '12', '27', 'thread-a'), {
    recursive: true,
  });
  await mkdir(join(workspace, 'visualizations'), { recursive: true });
  await mkdir(join(workspace, 'work'), { recursive: true });
  await writeFile(homeViz, '<div>native-home</div>');
  await writeFile(cwdViz, '<div id="tsukuba-final-turn">track</div>');
  await writeFile(workViz, '<div>work-dir</div>');

  const nativeCase = threadWithVisualization('thread-a', workspace, homeViz);
  assert.equal(
    await readVisualization(codexHome, nativeCase.thread, nativeCase.key),
    '<div>native-home</div>',
  );

  const cwdCase = threadWithVisualization('thread-a', workspace, cwdViz);
  assert.equal(
    await readVisualization(codexHome, cwdCase.thread, cwdCase.key),
    '<div id="tsukuba-final-turn">track</div>',
  );

  const workCase = threadWithVisualization('thread-a', workspace, workViz);
  assert.equal(
    await readVisualization(codexHome, workCase.thread, workCase.key),
    '<div>work-dir</div>',
  );
});

test('readVisualization blocks dot-directories, cross-thread codexHome leaks, non-HTML, outside paths, root cwd, and symlinks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-codex-viz-sec-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const codexHome = join(root, '.codex');
  const otherThreadViz = join(
    codexHome,
    'visualizations',
    '2026',
    '12',
    '27',
    'other-thread',
    'secret.html',
  );
  const outsideHtml = join(root, 'outside.html');
  const workspace = join(root, 'workspace');
  const strayTopLevel = join(workspace, 'index.html');
  const dotGitHtml = join(workspace, '.git', 'leak.html');
  const envFile = join(workspace, 'visualizations', 'secret.env');
  const symlinkEscape = join(workspace, 'visualizations', 'escape.html');
  await mkdir(join(codexHome, 'visualizations', '2026', '12', '27', 'other-thread'), {
    recursive: true,
  });
  await mkdir(join(workspace, '.git'), { recursive: true });
  await mkdir(join(workspace, 'visualizations'), { recursive: true });
  await writeFile(otherThreadViz, '<div>other-thread</div>');
  await writeFile(outsideHtml, '<div>outside</div>');
  await writeFile(strayTopLevel, '<div>stray</div>');
  await writeFile(dotGitHtml, '<div>git</div>');
  await writeFile(envFile, 'SECRET=1');
  await symlink(outsideHtml, symlinkEscape);

  // Even when cwd === root (parent of .codex), dot-segment guard prevents cross-thread .codex leak.
  const crossThread = threadWithVisualization('thread-a', root, otherThreadViz);
  await assert.rejects(readVisualization(codexHome, crossThread.thread, crossThread.key), {
    code: 'visualization_unavailable',
    status: 404,
  });

  for (const [cwd, target] of [
    [workspace, strayTopLevel],
    [workspace, dotGitHtml],
    [workspace, envFile],
    [workspace, outsideHtml],
    [workspace, symlinkEscape],
    ['/', outsideHtml],
  ] as const) {
    const blocked = threadWithVisualization('thread-a', cwd, target);
    await assert.rejects(readVisualization(codexHome, blocked.thread, blocked.key), {
      code: 'visualization_unavailable',
      status: 404,
    });
  }
});
