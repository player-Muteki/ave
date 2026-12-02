import type { EditingRender } from "@ave/contracts";
import type { TransactionCoordinator } from "./coordinator.js";

export function hasEditingRenders(tx: TransactionCoordinator, projectId: string): boolean {
  return Boolean(tx.db.prepare("SELECT 1 FROM editing_renders WHERE project_id = ? LIMIT 1").get(projectId));
}

export function listEditingRenders(tx: TransactionCoordinator, projectId: string): EditingRender[] {
  return tx.rows("SELECT document FROM editing_renders WHERE project_id = ? ORDER BY rowid", projectId)
    .map(row => JSON.parse(row) as EditingRender);
}

export function editingRenderForPlan(tx: TransactionCoordinator, projectId: string, planId: string): EditingRender | undefined {
  const row = tx.rows("SELECT document FROM editing_renders WHERE project_id = ? AND plan_id = ?", projectId, planId)[0];
  return row ? JSON.parse(row) as EditingRender : undefined;
}

export function recordEditingRender(tx: TransactionCoordinator, projectId: string, render: EditingRender): EditingRender {
  tx.db.prepare("INSERT INTO editing_renders(project_id, plan_id, document) VALUES (?, ?, ?)")
    .run(projectId, render.planId, JSON.stringify(render));
  tx.emit(projectId, "editing.render.requested", render);
  return render;
}
