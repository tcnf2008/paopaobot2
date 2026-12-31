import type { TaskSnapshot } from "@paopao/shared";

const states = { pending: "○", running: "●", completed: "✓", failed: "×", blocked: "暂停" };

export function TaskPlanCard({ task }: { task?: TaskSnapshot }) {
  if (!task?.plan.length) return null;
  const done = task.plan.filter(step => step.status === "completed").length;
  return (
    <details className="task-plan-card" open={done < task.plan.length}>
      <summary>执行计划 · {done}/{task.plan.length}</summary>
      {task.latestSummary && <p>{task.latestSummary}</p>}
      {task.plan.map(step => (
        <div key={step.id} data-state={step.status}>
          {states[step.status]}　{step.title}
        </div>
      ))}
    </details>
  );
}
