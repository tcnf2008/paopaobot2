import test from "node:test";
import assert from "node:assert/strict";
import { isImeKeyboardEvent } from "./imeHandling";

test("isImeKeyboardEvent returns true when nativeEvent.isComposing is true", () => {
  const event = {
    key: "Enter",
    keyCode: 13,
    nativeEvent: { isComposing: true }
  };
  assert.equal(isImeKeyboardEvent(event), true);
});

test("isImeKeyboardEvent returns true when direct event.isComposing is true", () => {
  const event = {
    key: "Enter",
    keyCode: 13,
    isComposing: true
  };
  assert.equal(isImeKeyboardEvent(event), true);
});

test("isImeKeyboardEvent returns true when keyCode is 229", () => {
  const event = {
    key: "Enter",
    keyCode: 229
  };
  assert.equal(isImeKeyboardEvent(event), true);
});

test("isImeKeyboardEvent returns true when state.isComposing is true", () => {
  const event = {
    key: "Enter",
    keyCode: 13,
    nativeEvent: { isComposing: false }
  };
  assert.equal(isImeKeyboardEvent(event, { isComposing: true }), true);
});

test("isImeKeyboardEvent returns true for Enter key within grace period after compositionend", () => {
  const now = Date.now();
  const event = {
    key: "Enter",
    keyCode: 13,
    nativeEvent: { isComposing: false }
  };
  // 刚结束合成 20ms（小于默认 100ms 保护期）
  assert.equal(
    isImeKeyboardEvent(event, {
      isComposing: false,
      lastCompositionEndTime: now - 20
    }),
    true
  );
});

test("isImeKeyboardEvent returns false for Enter key after grace period expires", () => {
  const now = Date.now();
  const event = {
    key: "Enter",
    keyCode: 13,
    nativeEvent: { isComposing: false }
  };
  // 合成结束已经过去 200ms（超出 100ms 保护期，属于正常的人类再次按 Enter 发送）
  assert.equal(
    isImeKeyboardEvent(event, {
      isComposing: false,
      lastCompositionEndTime: now - 200
    }),
    false
  );
});

test("isImeKeyboardEvent returns false for non-Enter key even within grace period", () => {
  const now = Date.now();
  const event = {
    key: "a",
    keyCode: 65,
    nativeEvent: { isComposing: false }
  };
  assert.equal(
    isImeKeyboardEvent(event, {
      isComposing: false,
      lastCompositionEndTime: now - 20
    }),
    false
  );
});

test("isImeKeyboardEvent returns false for normal Enter key when not composing", () => {
  const event = {
    key: "Enter",
    keyCode: 13,
    nativeEvent: { isComposing: false }
  };
  assert.equal(isImeKeyboardEvent(event), false);
});
