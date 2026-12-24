// 请求级生命周期：统一截止时间、取消信号与单次上游尝试的子作用域。
import { setTimeout as delay } from "node:timers/promises";

export class RequestScopeError extends Error {
  constructor(message, code = "scope_error") {
    super(message);
    this.name = "RequestScopeError";
    this.code = code;
  }
}

function abortReason(value, fallbackMessage, fallbackName = "AbortError") {
  if (value instanceof Error) return value;
  return new DOMException(String(value || fallbackMessage), fallbackName);
}

export function createRequestScope({ signal, budgetMs = 0, now = Date.now } = {}) {
  const startedAt = now();
  const hasBudget = Number.isFinite(budgetMs) && budgetMs > 0;
  const deadlineAt = hasBudget ? startedAt + budgetMs : Infinity;
  const controller = new AbortController();
  let disposed = false;
  let timedOut = false;
  let timer = null;

  const onParentAbort = () => {
    if (!controller.signal.aborted) controller.abort(abortReason(signal?.reason, "client cancelled"));
  };
  if (signal) {
    if (signal.aborted) onParentAbort();
    else signal.addEventListener("abort", onParentAbort, { once: true });
  }
  if (hasBudget) {
    timer = setTimeout(() => {
      timedOut = true;
      if (!controller.signal.aborted) controller.abort(new RequestScopeError("armor: request budget exhausted", "budget_exhausted"));
    }, budgetMs);
    timer.unref?.();
  }

  const remainingMs = () => (deadlineAt === Infinity ? Infinity : Math.max(0, deadlineAt - now()));
  const throwIfInactive = () => {
    if (disposed) throw new RequestScopeError("armor: request scope disposed", "disposed");
    if (controller.signal.aborted) {
      const reason = controller.signal.reason;
      if (reason instanceof RequestScopeError) throw reason;
      throw abortReason(reason, timedOut ? "armor: request budget exhausted" : "armor: request cancelled", timedOut ? "TimeoutError" : "AbortError");
    }
    if (remainingMs() <= 0) throw new RequestScopeError("armor: request budget exhausted", "budget_exhausted");
  };
  const timeoutFor = (ms, cap = Infinity) => {
    throwIfInactive();
    const requested = Number.isFinite(ms) && ms > 0 ? ms : Infinity;
    const capped = Number.isFinite(cap) && cap > 0 ? cap : Infinity;
    const value = Math.min(requested, capped, remainingMs());
    if (!(value > 0)) throw new RequestScopeError("armor: request budget exhausted", "budget_exhausted");
    return Math.max(1, value);
  };
  const beginAttempt = ({ timeoutMs = 0 } = {}) => {
    throwIfInactive();
    const child = new AbortController();
    const left = remainingMs();
    const requested = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : Infinity;
    const budget = Math.min(requested, left);
    if (!(budget > 0)) throw new RequestScopeError("armor: request budget exhausted", "budget_exhausted");
    let attemptTimer = null;
    let attemptDisposed = false;
    const onScopeAbort = () => {
      if (!child.signal.aborted) child.abort(abortReason(controller.signal.reason, "request cancelled"));
    };
    if (controller.signal.aborted) onScopeAbort();
    else controller.signal.addEventListener("abort", onScopeAbort, { once: true });
    if (Number.isFinite(budget)) {
      attemptTimer = setTimeout(() => {
        if (!child.signal.aborted) child.abort(new DOMException("armor: attempt timed out", "TimeoutError"));
      }, budget);
      attemptTimer.unref?.();
    }
    const attemptSignal = AbortSignal.any([controller.signal, child.signal]);
    const dispose = () => {
      if (attemptDisposed) return;
      attemptDisposed = true;
      if (attemptTimer) clearTimeout(attemptTimer);
      controller.signal.removeEventListener("abort", onScopeAbort);
      if (!child.signal.aborted) child.abort(new DOMException("armor: attempt disposed", "AbortError"));
    };
    return {
      signal: attemptSignal,
      remainingMs: () => Math.max(0, Math.min(left, remainingMs())),
      get aborted() { return attemptSignal.aborted; },
      cancel(reason) { if (!child.signal.aborted) child.abort(abortReason(reason, "attempt cancelled")); },
      dispose,
    };
  };

  return {
    startedAt,
    deadlineAt,
    get signal() { return controller.signal; },
    get aborted() { return controller.signal.aborted; },
    get timedOut() { return timedOut; },
    get disposed() { return disposed; },
    remainingMs,
    active() { return !disposed && !controller.signal.aborted && remainingMs() > 0; },
    throwIfInactive,
    timeoutFor,
    beginAttempt,
    async sleep(ms) {
      throwIfInactive();
      const wait = Math.min(Math.max(0, Number(ms) || 0), remainingMs());
      if (wait <= 0) throw new RequestScopeError("armor: request budget exhausted", "budget_exhausted");
      try {
        await delay(wait, undefined, { signal: controller.signal });
      } catch (error) {
        if (controller.signal.aborted) throw abortReason(controller.signal.reason, "request cancelled");
        throw error;
      }
    },
    cancel(reason) {
      if (!controller.signal.aborted) controller.abort(abortReason(reason, "request cancelled"));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onParentAbort);
      if (!controller.signal.aborted) controller.abort(new DOMException("armor: scope disposed", "AbortError"));
    },
  };
}
