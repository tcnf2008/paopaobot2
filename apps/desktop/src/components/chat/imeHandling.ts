/**
 * 键盘事件与输入法（IME）合成状态兼容处理
 */

export interface ImeKeyboardEventLike {
  key: string;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean };
  isComposing?: boolean;
}

export interface ImeStateLike {
  /**
   * 组件内部记录的是否处于 composition 状态
   */
  isComposing?: boolean;
  /**
   * 上一次 compositionend 事件触发的时间戳（毫秒）
   */
  lastCompositionEndTime?: number;
  /**
   * compositionend 触发后忽略伴随 Enter 击键的保护窗口（毫秒），默认 100ms
   */
  gracePeriodMs?: number;
}

/**
 * 判断键盘事件是否属于输入法（IME）合成过程中的按键，或者由上屏动作触发的伴随 Enter 事件。
 *
 * 背景与时序原理：
 * 在拼音输入法下输入英文字符（例如输入 "hello" 后按 Enter 将拼音直接作为英文上屏）时，
 * 各操作系统与浏览器可能出现以下两种事件派发时序：
 * 1. keydown (nativeEvent.isComposing 为 true 或 keyCode 为 229) -> compositionend -> keyup
 * 2. 某些环境（如 macOS Chrome / Electron）在按 Enter 结束合成时：
 *    输入法先派发 compositionend，紧接着在下一个宏/微任务派发 keydown (key: "Enter", keyCode: 13, isComposing: false)
 *
 * 为避免在输入法上屏英文或候选词时错误触发“Enter 发送消息”，必须综合判断：
 * - 原生 isComposing 标识是否为 true
 * - keyCode 是否为 229（IME 合成事件的标准代码）
 * - 组件是否正处于 composition 状态
 * - 若按键为 Enter，是否处于刚刚结束合成的冷却保护期（默认 100ms）内
 */
export function isImeKeyboardEvent(
  event: ImeKeyboardEventLike,
  state?: ImeStateLike
): boolean {
  // 1. 原生事件携带的 isComposing 标志位
  if (event.nativeEvent?.isComposing || event.isComposing) {
    return true;
  }

  // 2. IME 标准 keyCode（229 表示输入法正在处理）
  if (event.keyCode === 229) {
    return true;
  }

  // 3. 当前组件内部记录的合成状态为进行中
  if (state?.isComposing) {
    return true;
  }

  // 4. 输入法确认上屏伴随派发的 Enter 键（紧随 compositionend 到达）
  const gracePeriod = state?.gracePeriodMs ?? 100;
  if (
    event.key === "Enter" &&
    state?.lastCompositionEndTime !== undefined &&
    Date.now() - state.lastCompositionEndTime < gracePeriod
  ) {
    return true;
  }

  return false;
}
