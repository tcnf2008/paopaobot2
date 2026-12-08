import type {
  PostToolUseHook,
  PostToolUseHookContext,
  PreCompactHook,
  PreCompactHookContext,
  PreToolUseHook,
  PreToolUseHookContext,
  PreToolUseHookDecision,
  SessionEndHook,
  SessionEndHookContext
} from "./types.ts";

export class LifecycleHookRegistry {
  private readonly preToolUseHooks: PreToolUseHook[] = [];
  private readonly postToolUseHooks: PostToolUseHook[] = [];
  private readonly preCompactHooks: PreCompactHook[] = [];
  private readonly sessionEndHooks: SessionEndHook[] = [];

  registerPreToolUse(hook: PreToolUseHook): () => void {
    this.preToolUseHooks.push(hook);
    return () => {
      const idx = this.preToolUseHooks.indexOf(hook);
      if (idx >= 0) this.preToolUseHooks.splice(idx, 1);
    };
  }

  registerPostToolUse(hook: PostToolUseHook): () => void {
    this.postToolUseHooks.push(hook);
    return () => {
      const idx = this.postToolUseHooks.indexOf(hook);
      if (idx >= 0) this.postToolUseHooks.splice(idx, 1);
    };
  }

  registerPreCompact(hook: PreCompactHook): () => void {
    this.preCompactHooks.push(hook);
    return () => {
      const idx = this.preCompactHooks.indexOf(hook);
      if (idx >= 0) this.preCompactHooks.splice(idx, 1);
    };
  }

  registerSessionEnd(hook: SessionEndHook): () => void {
    this.sessionEndHooks.push(hook);
    return () => {
      const idx = this.sessionEndHooks.indexOf(hook);
      if (idx >= 0) this.sessionEndHooks.splice(idx, 1);
    };
  }

  async runPreToolUse(ctx: PreToolUseHookContext): Promise<PreToolUseHookDecision> {
    let currentInput = ctx.input;
    for (const hook of this.preToolUseHooks) {
      const result = await hook({ ...ctx, input: currentInput });
      if (!result) {
        continue;
      }
      if (result.decision === "deny" || result.decision === "require_approval") {
        return result;
      }
      if (result.updatedInput) {
        currentInput = result.updatedInput;
      }
    }
    return { decision: "allow", updatedInput: currentInput };
  }

  async runPostToolUse(ctx: PostToolUseHookContext): Promise<void> {
    for (const hook of this.postToolUseHooks) {
      await hook(ctx);
    }
  }

  async runPreCompact(ctx: PreCompactHookContext): Promise<void> {
    for (const hook of this.preCompactHooks) {
      await hook(ctx);
    }
  }

  async runSessionEnd(ctx: SessionEndHookContext): Promise<void> {
    for (const hook of this.sessionEndHooks) {
      await hook(ctx);
    }
  }
}
