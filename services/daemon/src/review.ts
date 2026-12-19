import { randomUUID } from "node:crypto";
import {
  CritiqueSchema, DecisionSchema, ReviewSchema, editorFailure, type Asset, type Critique, type Decision,
  type Job, type Project, type Review, type Turn, type FrameRange,
} from "@ave/contracts";
import { ContentAddressedStore } from "@ave/cas";
import {
  EvidenceSchema,
  FindingSchema,
  mayPass,
  stopReport,
  type Evidence,
  type Finding,
  type Budget,
  type ReviewRecord,
} from "@ave/project-model";
import { observe } from "./observe.js";
import { probe } from "./media.js";
import { active, type Store } from "./store.js";
import { affectedRegions, previewWindow, sampleReview, uncovered } from "./review-coverage.js";

type Row = { doc: string };

export class ReviewBook {
  constructor(private readonly store: Store, private readonly cas: ContentAddressedStore) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS reviews(
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), branch TEXT NOT NULL,
        revision TEXT NOT NULL REFERENCES revisions(id), turn TEXT NOT NULL, doc TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS review_branch ON reviews(project,branch);
      CREATE INDEX IF NOT EXISTS review_session ON reviews(turn,revision);
      CREATE TABLE IF NOT EXISTS decisions(
        project TEXT NOT NULL, branch TEXT NOT NULL, revision TEXT NOT NULL REFERENCES revisions(id),
        doc TEXT NOT NULL, PRIMARY KEY(project,branch,revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS review_evidence(
        id TEXT PRIMARY KEY, project TEXT NOT NULL, revision TEXT NOT NULL,
        turn TEXT NOT NULL, doc TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS review_evidence_rev ON review_evidence(project,revision);
      CREATE TABLE IF NOT EXISTS review_findings(
        id TEXT PRIMARY KEY, project TEXT NOT NULL, revision TEXT NOT NULL,
        subject TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0, doc TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS review_findings_rev ON review_findings(project,revision);
    `);
  }

  recordEvidence(project: string, turn: string, evidence: Evidence): Evidence {
    const parsed = EvidenceSchema.parse(evidence);
    this.store.db.prepare(
      `INSERT INTO review_evidence VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET doc=excluded.doc`,
    ).run(parsed.id, project, parsed.revision, turn, JSON.stringify(parsed));
    return parsed;
  }

  evidenceFor(project: string, revision: string): Evidence[] {
    const rows = this.store.db.prepare(
      `SELECT doc FROM review_evidence WHERE project=? AND revision=? ORDER BY rowid`,
    ).all(project, revision) as Row[];
    return rows.map(r => EvidenceSchema.parse(JSON.parse(r.doc)));
  }

  recordFinding(project: string, finding: Finding): Finding {
    const parsed = FindingSchema.parse(finding);
    this.store.db.prepare(
      `INSERT INTO review_findings VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET resolved=excluded.resolved, doc=excluded.doc`,
    ).run(parsed.id, project, parsed.revision, parsed.subject, parsed.resolved ? 1 : 0, JSON.stringify(parsed));
    return parsed;
  }

  findingsFor(project: string, revision: string): Finding[] {
    const rows = this.store.db.prepare(
      `SELECT doc FROM review_findings WHERE project=? AND revision=? ORDER BY rowid`,
    ).all(project, revision) as Row[];
    return rows.map(r => FindingSchema.parse(JSON.parse(r.doc)));
  }

  evaluateGate(
    project: string,
    revision: string,
    record: ReviewRecord,
    budget: Budget,
    lastPlayable?: string,
  ) {
    const evidence = this.evidenceFor(project, revision);
    const findings = this.findingsFor(project, revision);
    const passed = mayPass(record, findings, evidence);
    return {
      passed,
      report: passed ? null : stopReport(record, findings, evidence, budget, lastPlayable),
    };
  }

  list(project: string, branch: string, offset = 0) {
    const rows = this.store.db.prepare(`SELECT doc FROM (
      SELECT rowid,doc FROM reviews WHERE project=? AND branch=? ORDER BY rowid DESC LIMIT 100 OFFSET ?
    ) ORDER BY rowid`).all(project, branch, offset) as Row[];
    return rows.map(r => ReviewSchema.parse(JSON.parse(r.doc)));
  }

  private save(value: Review) {
    const review = ReviewSchema.parse(value);
    this.store.transaction(() => {
      this.store.db.prepare(`INSERT INTO reviews VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET doc=excluded.doc`)
        .run(review.id, review.project, review.branch, review.revision, review.turn, JSON.stringify(review));
      this.store.record({ project: review.project, branch: review.branch, kind: "review", ref: review.id });
    });
    return review;
  }

  private targets(project: string, revision: string): FrameRange[] {
    if (this.store.selfReview(revision) !== "watch") return [];
    let current = this.store.revision(revision, project);
    const { frames, fps, sequence } = current.timeline;
    const targets = new Map<string, FrameRange>();
    while (current.parent) {
      const parent = this.store.revision(current.parent, project);
      if (!current.renderHash || current.renderHash !== parent.renderHash) {
        const rate = current.timeline.fps;
        const ratio = (fps.num * rate.den) / (fps.den * rate.num);
        for (const region of affectedRegions(parent, current)) {
          const start = Math.min(frames - 1, Math.floor(region.start * ratio));
          const end = Math.max(start + 1, Math.min(frames, Math.ceil(region.end * ratio)));
          targets.set(start + "/" + end, { start, end });
        }
        // Another edit elsewhere cannot dispose of a rejected shot. Revisit
        // its program time in the new render, even through bin-only revisions.
        if (this.store.selfReview(parent.id) !== "refine" || parent.timeline.sequence !== sequence) break;
      }
      current = parent;
    }
    return [...targets.values()].sort((a, b) => a.start - b.start || a.end - b.end);
  }

  window(turn: Turn, project: Project, requested?: number[]) {
    if (requested) return previewWindow(project.timeline, undefined, requested);
    const ref = { turn: turn.id, revision: project.revision };
    const missing = this.missing(ref, this.targets(project.id, ref.revision));
    return previewWindow(project.timeline, missing[0]);
  }

  private missing(review: Pick<Review, "turn" | "revision">, targets: FrameRange[]) {
    if (!targets.length) return [];
    const rows = this.store.db.prepare("SELECT doc FROM reviews WHERE turn=? AND revision=?")
      .iterate(review.turn, review.revision);
    const seen = new Set<number>();
    for (const row of rows) {
      for (const frame of ReviewSchema.parse(JSON.parse(String(row.doc))).frames) seen.add(frame);
    }
    return uncovered(targets, [...seen]);
  }

  async watch(turn: Turn, project: Project, job: Job, requested?: number[], signal?: AbortSignal, offset = 0) {
    // An immutable render is reusable after a fork. Evidence is recorded
    // afresh and must belong to the active turn and exact current revision.
    if (job.input.kind !== "preview" || job.status !== "succeeded" || !job.result?.qa ||
        (project.captionCount && !job.input.burnCaptions) ||
        project.id !== job.project || project.id !== turn.project || project.revision !== job.revision ||
        turn.branch !== project.activeBranch)
      editorFailure("QA_FAILED", "没有该版本经过解码验证的预览");
    const range = job.input.range ?? { start: 0, end: project.timeline.frames };
    if (!await this.cas.verifyBlob(job.result.blob))
      editorFailure("ARTIFACT_HASH_MISMATCH", "回看文件与解码复查时不一致");
    const file = this.cas.pathFor(job.result.blob);
    const info = await probe(file, signal);
    const asset: Asset = { id: job.id, item: 1, name: "preview.mp4", source: job.result.blob, info };
    const targets = this.targets(project.id, project.revision);
    const selected = requested ?? sampleReview(range, targets);
    const sheet = await observe(asset, file, {
      kind: "frames", asset: job.id, frames: selected.map(n => n - range.start), offset,
    }, signal);
    const audio = info.audio ? await observe(asset, file, { kind: "audio", asset: job.id }, signal) : undefined;
    if (!sheet.image) editorFailure("QA_FAILED", "没有可回看的画面");
    const thumbnail = await this.cas.putBytes(sheet.image, "image/jpeg");
    const frames = (sheet.details.frames as number[]).map(n => n + range.start);
    const current = active(this.store.workspace(project.id, project.version));
    if (current.id !== turn.branch || current.head !== project.revision)
      editorFailure("REVISION_CONFLICT", "回看期间工程已切换");
    const row = this.store.db.prepare("SELECT COUNT(*) AS n FROM reviews WHERE turn=?").get(turn.id)!;
    const review = this.save({
      id: randomUUID(), turn: turn.id, project: project.id, branch: turn.branch,
      revision: project.revision, job: job.id, at: Date.now(), range, frames, thumbnail,
      round: Number(row.n) + 1, verdict: "watch",
    });
    if (frames.length === 1) {
      this.recordEvidence(project.id, turn.id, {
        id: `${review.id}:still`,
        kind: "still",
        revision: project.revision,
        frames: [frames[0]!, frames[0]! + 1],
        observed: frames,
      });
    } else if (frames.length > 1) {
      this.recordEvidence(project.id, turn.id, {
        id: `${review.id}:sequence`,
        kind: "sequence",
        revision: project.revision,
        frames: [range.start, range.end],
        observed: frames,
      });
    }
    if (audio) {
      this.recordEvidence(project.id, turn.id, {
        id: `${review.id}:audio`,
        kind: "audio",
        revision: project.revision,
        frames: [range.start, range.end],
        observed: frames,
      });
    }
    const missing = this.missing(review, targets);
    return { review, image: sheet.image, audio: audio?.details, remaining: missing.slice(0, 32), remainingCount: missing.length,
      sheet: { ...sheet.details, frames, relativeToFrame: range.start } };
  }

  critique(id: string, turn: Turn, input: Critique) {
    const verdict = CritiqueSchema.parse(input);
    const row = this.store.db.prepare("SELECT doc FROM reviews WHERE id=? AND turn=?").get(id, turn.id) as Row | undefined;
    if (!row) editorFailure("NOT_FOUND", "找不到本轮渲染证据");
    const review = ReviewSchema.parse(JSON.parse(row.doc));
    const branch = active(this.store.workspace(turn.project));
    if (review.revision !== branch.head || branch.id !== turn.branch || review.round !== verdict.round || review.verdict !== "watch")
      editorFailure("REVISION_CONFLICT", "回看证据不属于当前版本或已使用");
    if (turn.mode !== "edit") editorFailure("PERMISSION_DENIED", "只出方案模式不能修改自审结论");
    if (verdict.verdict === "pass" && this.store.selfReview(review.revision) === "refine")
      editorFailure("WORKFLOW_STATE", "此版本已被打回，请在精修后重新回看");
    if (verdict.verdict === "pass") {
      const missing = this.missing(review, this.targets(review.project, review.revision));
      if (missing.length) {
        const { start, end } = missing[0];
        editorFailure("WORKFLOW_STATE", "回看尚未覆盖全部改动，请先查看帧区间 [" + start + ", " + end + ")");
      }
      const findings = this.findingsFor(review.project, review.revision);
      const evidence = this.evidenceFor(review.project, review.revision);
      if (findings.length > 0) {
        const record: ReviewRecord = {
          revision: review.revision,
          outcome: "continue",
          checks: [],
          evidence: evidence.map(e => e.id),
          spent: { operations: 0, renderSeconds: 0, evidenceFrames: review.frames.length },
        };
        if (!mayPass(record, findings, evidence)) {
          const report = stopReport(
            record,
            findings,
            evidence,
            { operations: 1, renderSeconds: 1, evidenceFrames: Math.max(1, review.frames.length) },
            review.revision,
          );
          const reasons = report.missingEvidence.map(u => `${u.claim}（${u.reason}）`).join("；") || report.reason;
          editorFailure("WORKFLOW_STATE", `尚有未解决的审片问题或证据不足，无法通过：${reasons}`);
        }
      }
    }
    return this.store.transaction(() => {
      this.store.setReview(review.revision, verdict.verdict);
      return this.save({ ...review, ...verdict });
    });
  }

  decision(project: Project) {
    const row = this.store.db.prepare("SELECT doc FROM decisions WHERE project=? AND branch=? AND revision=?")
      .get(project.id, project.activeBranch, project.revision) as Row | undefined;
    return row ? DecisionSchema.parse(JSON.parse(row.doc)) : null;
  }

  decide(p: Project, choice: Decision["choice"], feedback: string) {
    const decision = DecisionSchema.parse({
      project: p.id, revision: p.revision, branch: p.activeBranch, at: Date.now(), choice, feedback,
    });
    this.store.transaction(() => {
      this.store.db.prepare("INSERT OR REPLACE INTO decisions VALUES(?,?,?,?)")
        .run(p.id, p.activeBranch, p.revision, JSON.stringify(decision));
      this.store.record({ project: p.id, branch: p.activeBranch, ref: p.revision, kind: "review",
        summary: choice === "accept" ? "已采纳当前版本" : "请求重新精修" });
    });
    return decision;
  }
}
