import type { EditingRender } from "@ave/contracts";
import type { TransactionCoordinator } from "./coordinator.js";

export function hasEditingRenders(tx: TransactionCoordinator, projectId: string): boolean {
  return Boolean(tx.db.prepare("SELECT 1 FROM editing_renders WHERE project_id = ? LIMIT 1").get(projectId));
}

type RenderRow = { document: string; previewJobId: string | null; targetVersion?: number };
const projection = `r.document, (SELECT j.job_id FROM jobs j WHERE j.project_id=r.project_id
  AND j.kind='preview' AND json_extract(j.document,'$.planId')=r.plan_id ORDER BY j.rowid DESC LIMIT 1) AS previewJobId`;

function binding(row: RenderRow, targetVersion?: number): EditingRender {
  const original: EditingRender = JSON.parse(row.document);
  const result = { ...original, ...(row.previewJobId && { previewJobId: row.previewJobId }) };
  if (targetVersion === undefined || (original.version === targetVersion && !original.candidateId))
    return result;
  const { candidateId, version, ...rest } = result;
  return { ...rest, version: targetVersion, projectedFrom: { version, ...(candidateId && { candidateId }) } };
}

/** Only explicit restoration and candidate application share editable content.
 * A normal edit always starts a new identity even if its bytes happen to match.
 */
export function versionRenderBindings(
  tx: TransactionCoordinator,
  projectId: string,
  version: number,
): EditingRender[] {
  const rows = tx.db
    .prepare(
      `
    WITH RECURSIVE lineage(version) AS (
      SELECT ? UNION ALL SELECT json_extract(v.metadata,'$.source.restoredVersion')
      FROM editing_versions v JOIN lineage l ON v.project_id=? AND v.version=l.version
      WHERE json_extract(v.metadata,'$.source.restoredVersion') IS NOT NULL
    ), origins(version,candidate_id) AS (
      SELECT version,NULL FROM lineage UNION ALL
      SELECT c.base_version,c.candidate_id FROM lineage l
      JOIN editing_versions v ON v.project_id=? AND v.version=l.version
      JOIN editing_candidates c ON c.project_id=v.project_id AND c.candidate_id=json_extract(v.metadata,'$.source.candidateId')
      WHERE json_extract(v.metadata,'$.kind')='candidate' AND c.status='applied'
    )
    SELECT ${projection} FROM origins o JOIN editing_renders r ON r.project_id=?
      AND json_extract(r.document,'$.version')=o.version AND json_extract(r.document,'$.candidateId') IS o.candidate_id
    WHERE json_extract(r.document,'$.purpose')='preview'
      OR (o.version=? AND o.candidate_id IS NULL)
    ORDER BY r.rowid`,
    )
    .all(version, projectId, projectId, projectId, version) as RenderRow[];
  return rows.map((row) => binding(row, version));
}

export function candidateRenderBindings(
  tx: TransactionCoordinator,
  projectId: string,
  candidateIds: string[],
): EditingRender[] {
  if (!candidateIds.length) return [];
  const rows = tx.db
    .prepare(
      `SELECT ${projection} FROM editing_renders r WHERE r.project_id=?
    AND json_extract(r.document,'$.candidateId') IN (SELECT value FROM json_each(?))
    ORDER BY r.rowid`,
    )
    .all(projectId, JSON.stringify(candidateIds)) as RenderRow[];
  return rows.map((row) => binding(row));
}

export function editingWorkspaceRenders(
  tx: TransactionCoordinator,
  projectId: string,
  version: number,
  candidateIds: string[],
): EditingRender[] {
  // Keep one older playable version for display during an interrupted/new render.
  const previous = tx.db
    .prepare(
      `SELECT r.document, j.job_id AS previewJobId,
      COALESCE(v.version,json_extract(r.document,'$.version')) AS targetVersion
    FROM editing_renders r JOIN jobs j ON j.project_id=r.project_id AND j.kind='preview'
      AND json_extract(j.document,'$.planId')=r.plan_id AND json_extract(j.document,'$.state')='awaiting_review'
    LEFT JOIN editing_versions v ON v.project_id=r.project_id
      AND json_extract(v.metadata,'$.source.candidateId')=json_extract(r.document,'$.candidateId')
    WHERE r.project_id=? AND json_extract(r.document,'$.range') IS NULL AND json_extract(r.document,'$.purpose')='preview'
      AND (json_extract(r.document,'$.candidateId') IS NULL OR v.version IS NOT NULL)
      AND COALESCE(v.version,json_extract(r.document,'$.version'))<?
    ORDER BY targetVersion DESC,r.rowid DESC LIMIT 1`,
    )
    .get(projectId, version) as RenderRow | undefined;
  return [
    ...(previous ? [binding(previous, previous.targetVersion)] : []),
    ...candidateRenderBindings(tx, projectId, candidateIds),
    ...versionRenderBindings(tx, projectId, version),
  ];
}

export function editingRenderForPlan(
  tx: TransactionCoordinator,
  projectId: string,
  planId: string,
): EditingRender | undefined {
  const row = tx.rows(
    "SELECT document FROM editing_renders WHERE project_id = ? AND plan_id = ?",
    projectId,
    planId,
  )[0];
  return row ? (JSON.parse(row) as EditingRender) : undefined;
}

export function recordEditingRender(
  tx: TransactionCoordinator,
  projectId: string,
  render: EditingRender,
): EditingRender {
  tx.db
    .prepare("INSERT INTO editing_renders(project_id, plan_id, document) VALUES (?, ?, ?)")
    .run(projectId, render.planId, JSON.stringify(render));
  tx.emit(projectId, "editing.render.requested", render);
  return render;
}
