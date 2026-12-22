// Tab-navigation performance guards (2026-12-22).
// Muhammad: «تنقل بين تابات تقيل جدا». Root causes pinned here:
// 1. Only the active page was mounted, so every tab switch back
//    remounted the page and re-fetched everything behind a skeleton.
//    Fix: keep-alive of the last 5 visited pages, hidden pages keep
//    a frozen refresh signal (no refetch while hidden, one refetch
//    on return only if data changed meanwhile).
// 2. AssistantPanel (largest component, closed by default) sat in
//    the entry bundle. Fix: lazy, mounted only after first open.
// 3. Layout refetched the shift pill on every tab switch.
// 4. Identical concurrent GETs each hit the network. Fix: dedupe.
// 5. Page chunks loaded only after the tap. Fix: prefetch on tab
//    hover/focus/touch + idle-prefetch of daily reception pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8');
const layout = fs.readFileSync(path.join(ROOT, 'src/components/Layout.tsx'), 'utf8');
const api = fs.readFileSync(path.join(ROOT, 'src/lib/api.ts'), 'utf8');

test('visited pages stay mounted (keep-alive, capped for weak device)', () => {
  assert.match(app, /MAX_KEPT_PAGES = 5/);
  assert.match(app, /visitedRoutes\.map\(\(route\)/);
  assert.match(app, /display: isActive \? 'contents' : 'none'/);
});

test('hidden pages keep a frozen refresh signal (no hidden refetch)', () => {
  assert.match(app, /frozenSignalRef/);
  assert.match(app, /const signal = isActive \? refreshSignal : \(frozenSignalRef\.current\[route\]/);
});

test('assistant panel is lazy and mounts only after first open', () => {
  assert.match(layout, /const AssistantPanel = lazy\(/);
  assert.match(layout, /assistantEverOpened &&/);
  assert.doesNotMatch(layout, /import \{ AssistantPanel,/);
});

test('shift pill does not refetch on every tab switch', () => {
  assert.doesNotMatch(layout, /loadShift\(\);\n  \}, \[activeRoute\]\)/);
});

test('concurrent identical GETs share one request', () => {
  assert.match(api, /inFlightGets/);
  assert.match(api, /method0 === 'GET'/);
});

test('tabs prefetch their chunk before the tap', () => {
  assert.match(app, /export function prefetchRoute/);
  assert.match(layout, /onMouseEnter=\{\(\) => onPrefetchRoute\?\.\(tabKey\)\}/);
  assert.match(layout, /onTouchStart=\{\(\) => onPrefetchRoute\?\.\(tabKey\)\}/);
  assert.match(app, /requestIdleCallback/);
});
