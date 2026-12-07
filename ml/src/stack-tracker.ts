/**
 * 解決中のスタックを追跡する。
 *
 * the-fool の resolveStack は core.stack から pop してから resolve するため、
 * prompt が出た時点のスタックは core.stack に残っていない。
 * エンジンを改変せずに文脈を取るため、Stack.prototype.resolve を包んで解決中のスタックを記録する。
 */
import { Stack } from '@/package/core/class/stack';
import type { Core } from '@/package/core/index';

const active = new WeakMap<Core, Stack[]>();
let installed = false;

export function installStackTracker(): void {
  if (installed) return;
  installed = true;
  const original = Stack.prototype.resolve;
  Stack.prototype.resolve = async function (this: Stack, core: Core, onlySelfResolve?: boolean): Promise<void> {
    const list = active.get(core) ?? [];
    active.set(core, list);
    list.push(this);
    try {
      return await original.call(this, core, onlySelfResolve);
    } finally {
      const i = list.lastIndexOf(this);
      if (i >= 0) list.splice(i, 1);
    }
  };
}

/** 解決中のスタック（古い順） */
export function activeStacks(core: Core): Stack[] {
  return active.get(core) ?? [];
}
