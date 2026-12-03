import type { ContentAddressedStore } from "@ave/cas";
import { TransactionCoordinator } from "./coordinator.js";
import { DeviceGrantRepository } from "./repositories/device-grant-repository.js";
import { ProjectAssetRevisionRepository } from "./repositories/project-asset-repository.js";
import { PlanApprovalRepository } from "./repositories/plan-approval-repository.js";
import { JobOutboxRepository } from "./repositories/job-outbox-repository.js";
import { ObjectEditRepository } from "./repositories/object-edit-repository.js";

export class AveStore {
  readonly coordinator: TransactionCoordinator;
  readonly devices: DeviceGrantRepository;
  readonly projects: ProjectAssetRevisionRepository;
  readonly plans: PlanApprovalRepository;
  readonly jobs: JobOutboxRepository;
  readonly objectEdits: ObjectEditRepository;

  static async create(rootDir?: string): Promise<AveStore> {
    const coordinator = await TransactionCoordinator.open(rootDir);
    return new AveStore(coordinator);
  }

  constructor(coordinator: TransactionCoordinator) {
    this.coordinator = coordinator;
    this.devices = new DeviceGrantRepository(coordinator);
    this.projects = new ProjectAssetRevisionRepository(coordinator, this.devices);
    this.plans = new PlanApprovalRepository(coordinator, this.devices, this.projects);
    this.jobs = new JobOutboxRepository(coordinator, this.devices, this.projects, this.plans);
    this.objectEdits = new ObjectEditRepository(
      coordinator,
      this.devices,
      this.projects,
      this.plans,
      this.jobs,
    );
    this.plans.bindObjectEdits(this.objectEdits);
    this.jobs.bindObjectEdits(this.objectEdits);
    this.jobs.recoverJobs();
  }

  bindCas(cas: ContentAddressedStore): void {
    this.coordinator.bindCas(cas);
  }

  /**
   * Conservatively scans all persisted state tables for 64-hex SHA-256 blob
   * references so CAS garbage collection never removes any live asset, proxy,
   * probe, frame index, artifact, mask, render, or upload reference.
   */
  collectReferencedBlobs(): Set<string> {
    const referenced = new Set<string>();
    const hexPattern = /\b[0-9a-f]{64}\b/g;
    const sources: ReadonlyArray<{ table: string; column: string }> = [
      { table: "assets", column: "document" },
      { table: "jobs", column: "document" },
      { table: "object_edits", column: "document" },
      { table: "mask_anchors", column: "document" },
      { table: "editing_versions", column: "document" },
      { table: "editing_candidates", column: "payload" },
      { table: "editing_renders", column: "document" },
      { table: "plans", column: "document" },
      { table: "artifacts", column: "document" },
      { table: "preview_sheets", column: "blob" },
      { table: "contact_sheets", column: "blob" },
      { table: "uploads", column: "expected_sha256" },
      { table: "upload_receipts", column: "sha256" },
    ];
    for (const { table, column } of sources) {
      const rows = this.coordinator.rows(`SELECT ${column} FROM ${table}`);
      for (const text of rows) {
        if (typeof text !== "string") continue;
        for (const match of text.matchAll(hexPattern)) {
          referenced.add(match[0]);
        }
      }
    }
    return referenced;
  }

  close(): void {
    this.coordinator.close();
  }
}
