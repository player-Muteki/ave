import { join, resolve } from "node:path";
import { binaries, repository, run } from "./process.js";
import { sha256Json } from "@ave/cas";
import type { WorkerPlugin, WorkerContext } from "./workers.js";
import type { WorkerTask } from "@ave/contracts";
import { GenerationProgress } from "./worker-output.js";
import { guardInference } from "./resource-budget.js";
import { Serial } from "./serial.js";

export function localWorkers(env: NodeJS.ProcessEnv = process.env): WorkerPlugin[] {
  const entry = join(repository, "services", "media-worker", "worker.py");
  const python = env.AVE_WORKER_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const plugins: WorkerPlugin[] = [];
  // Phone dictation can arrive outside the job queue. Permit CPU speech
  // during a visual job, but never run two GPU models at the same time.
  const slots = new Serial();
  function register(id: string, label: string, tasks: WorkerTask[], settings: Record<string, string>) {
    const slot = settings.AVE_ASR_DEVICE === "cpu" ? "speech" : id === "hdemucs" ? "audio" : "cuda";
    plugins.push({
      id, label, tasks, scope: "local", revision: sha256Json({ python, settings }),
      async execute({ dir, request, signal, frames, width, height, fps, step }: WorkerContext) {
        const progress = id === "vace" ? new GenerationProgress(frames, step) : undefined;
        const infer = () => guardInference(request.task, signal, child => run(python, ["-I", "-B", entry], {
          cwd: dir, signal: child, timeout: 24 * 3600_000, limit: 1024 * 1024, resourceLimitExitCode: 75,
          parentPipe: true, input: JSON.stringify({ request, width, height, frames, fps }),
          onOutput: progress && (data => progress.accept(data)),
          env: { ...settings, CUDA_VISIBLE_DEVICES: env.CUDA_VISIBLE_DEVICES, HOME: dir, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1",
            AVE_FFMPEG: binaries.ffmpeg, OMP_NUM_THREADS: "4", OPENBLAS_NUM_THREADS: "2",
            TOKENIZERS_PARALLELISM: "false" },
        }));
        await slots.run(slot, infer, signal);
        return progress?.finish();
      },
    });
  }
  if (env.AVE_ASR_MODEL) register("whisper", "Whisper 词级转写", ["transcribe"], {
    AVE_ASR_MODEL: resolve(env.AVE_ASR_MODEL), AVE_ASR_DEVICE: env.AVE_ASR_DEVICE === "cuda" ? "cuda" : "cpu",
  });
  if (env.AVE_SAM2_WEIGHTS) register("sam2", "SAM 2.1 分割跟踪", ["segment"], {
    AVE_SAM2_SOURCE: resolve(env.AVE_SAM2_SOURCE || join(repository, "references/sam2-upstream")),
    AVE_SAM2_WEIGHTS: resolve(env.AVE_SAM2_WEIGHTS),
  });
  if (env.AVE_VACE_MODEL) register("vace", "Wan VACE 局部编辑", ["generate", "relight"], {
    AVE_VACE_MODEL: resolve(env.AVE_VACE_MODEL),
  });
  if (env.AVE_DEMUCS_MODEL) register("hdemucs", "HDemucs 人声与伴奏", ["enhance", "separate"], {
    AVE_DEMUCS_MODEL: resolve(env.AVE_DEMUCS_MODEL),
  });
  return plugins;
}
