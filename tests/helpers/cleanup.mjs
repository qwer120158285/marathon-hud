/**
 * 测试清理的统一入口。
 *
 * 临时目录 / 临时文件的删除是测试卫生，不是被测行为。有些环境会给「单轮累计删除数量」
 * 设阈值（WorkBuddy 的 node-safe-delete shim 默认 50 项），一次渲染任务或一批浏览器用例
 * 就足以撞上；此时 `rmSync` 直接抛错，而它抛在 `t.after` 里会被记成 hookFailed，
 * 让一个断言全过的用例显示为失败。
 *
 * 所以清理一律走这里：删不掉就留一条诊断说明路径，绝不改变用例结论。
 * 注意这只适用于清理——断言里该失败的地方仍然会失败。
 */
import { rmSync } from 'node:fs';

/**
 * 尽力删除一个文件或目录；失败只打诊断。
 *
 * @param {{ diagnostic: (message: string) => void }} t 测试上下文
 * @param {string} target 文件或目录路径
 */
export function removeQuietly(t, target) {
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (error) {
    t.diagnostic(`临时文件未清理（${error.code ?? error.message}）：${target}`);
  }
}
