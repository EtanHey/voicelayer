import { expect, test } from 'bun:test';
import screens from './fixtures/e2e-2.4/m4-screen.json';

test('M4 measured notch fixture leaves eight points on both physical edges', () => {
  const screen = screens[0];
  const left = screen.auxiliaryTopLeftArea;
  const right = screen.auxiliaryTopRightArea;
  expect(screen.safeAreaTop).toBe(32);
  expect(right.x - (left.x + left.width)).toBe(185);
  const excluded = { left: left.x + left.width - 8, right: right.x + 8 };
  expect(excluded.right - excluded.left).toBe(201);
  expect(excluded.left).toBeGreaterThan(0);
  expect(excluded.right).toBeLessThan(screen.frame.width);
});

// GitHub's isolated E2E job refuses a stale list; this finds it before the push.
test('the list of covered Swift tests matches the test files', () => {
  const check = Bun.spawnSync(['python3', '-B', 'scripts/generate-e2e-2.4-coverage.py', '--check'], {
    cwd: `${import.meta.dir}/..`,
    env: process.env,
  });
  expect(check.stderr.toString()).toBe('');
  expect(check.exitCode).toBe(0);
}, 30_000);
