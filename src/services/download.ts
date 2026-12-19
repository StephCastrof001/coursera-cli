/**
 * Download orchestrator: tree → plan → probe → disk → manifest.
 *
 * The manifest is what lets a later read find one item without going back to
 * the API, where the signed URLs would already have expired. A separate
 * locations index remembers WHERE each course was downloaded, so `--out` does
 * not hide a course from the reader.
 */
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, DEFAULT_SUBTITLE_LANGS, LOCATIONS_FILE, RATE_LIMIT_MS } from "../constants.ts";
import type { Client } from "../http.ts";
import type { Outline, PlannedItem } from "../types.ts";
import { fetchOutline, planItems } from "./courses.ts";
import { probeItem, safeName } from "./transcripts.ts";

export interface DownloadedItem {
  itemId: string;
  name: string;
  kind: "lecture" | "supplement";
  lang?: string;
  file: string;
  bytes: number;
}

export interface Manifest {
  slug: string;
  courseId: string;
  dir: string;
  downloadedAt: string;
  items: DownloadedItem[];
  skipped: Array<{ itemId: string; name: string; type: string }>;
}

export interface DownloadOptions {
  outDir?: string;
  langs?: string[];
  /** Stop after N items. Takes the FIRST n of the plan (biased to module 1). */
  limit?: number;
  /** Representative sample: n lessons spread across modules, skipping intros and wrap-ups. */
  sample?: number;
  /** Seed for `sample`, so a sample can be repeated. */
  seed?: number;
  /** Exact item ids to download (to repeat or extend a sample). */
  items?: string[];
  onProgress?: (done: number, total: number, item: PlannedItem) => void;
}

/**
 * Folder an AGENT asked for (MCP `out`). A person typing `--out` chooses freely; an agent may be
 * steered by text it read, so its folder must stay inside an allowed root: the platform data dir,
 * plus any root listed in COURSERA_OUT_ROOT (separated by the platform path delimiter).
 */
export function resolveAgentOut(out: string | undefined, roots: string[] = agentRoots()): string | undefined {
  if (!out) return undefined;
  if (out.startsWith("\\\\") || out.startsWith("//")) throw new Error("out: UNC paths are not allowed");
  const target = path.resolve(out);
  const inside = roots.some((root) => {
    const rel = path.relative(path.resolve(root), target);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
  if (!inside) throw new Error(`out: ${target} is outside the allowed roots (set COURSERA_OUT_ROOT to allow one)`);
  return target;
}

function agentRoots(): string[] {
  const extra = (process.env.COURSERA_OUT_ROOT ?? "").split(path.delimiter).filter(Boolean);
  return [DATA_DIR, ...extra];
}

export function courseDir(slug: string, outDir?: string): string {
  return outDir ? path.resolve(outDir) : path.join(DATA_DIR, slug);
}

function manifestPath(dir: string): string {
  return path.join(dir, "manifest.json");
}

type Locations = Record<string, string>;

function readLocations(): Locations {
  if (!fs.existsSync(LOCATIONS_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(LOCATIONS_FILE, "utf8")) as Locations;
  } catch {
    return {};
  }
}

function rememberLocation(slug: string, dir: string): void {
  fs.mkdirSync(path.dirname(LOCATIONS_FILE), { recursive: true });
  fs.writeFileSync(
    LOCATIONS_FILE,
    JSON.stringify({ ...readLocations(), [slug]: dir }, null, 2),
    "utf8",
  );
}

/**
 * Finds a downloaded course. An explicit `outDir` always wins; otherwise the
 * last known location is used, falling back to the default directory.
 */
export function readManifest(slug: string, outDir?: string): Manifest | null {
  const candidates = outDir
    ? [courseDir(slug, outDir)]
    : [readLocations()[slug], courseDir(slug)].filter((dir): dir is string => Boolean(dir));

  for (const dir of candidates) {
    const file = manifestPath(dir);
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8")) as Manifest;
  }
  return null;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Items that frame a course instead of teaching it: a sample made of these says nothing. */
const FRAMING = /\b(welcome|introduction|intro|overview|wrap[- ]?up|summary|conclusion|acknowledg|forum|resources|lecture notes|course goals|next steps)\b/i;

/** Small deterministic PRNG (mulberry32): same seed, same sample, on every machine. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Selection {
  limit?: number;
  sample?: number;
  seed?: number;
  items?: string[];
}

/**
 * Which planned items to download.
 * - `items`: exactly those ids.
 * - `sample`: n lessons stratified across modules (round-robin over shuffled modules), no framing items.
 * - `limit`: the first n (legacy behaviour).
 * The result keeps syllabus order so files stay numbered as in the course.
 */
export function selectItems(plan: PlannedItem[], selection: Selection): PlannedItem[] {
  const bySyllabus = (a: PlannedItem, b: PlannedItem) => a.moduleIndex - b.moduleIndex || a.itemIndex - b.itemIndex;
  if (selection.items?.length) {
    const wanted = new Set(selection.items);
    return plan.filter((item) => wanted.has(item.itemId)).sort(bySyllabus);
  }
  if (selection.sample) {
    const random = rng(selection.seed ?? 20261219);
    const shuffle = <T>(list: T[]): T[] => {
      const copy = [...list];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
      }
      return copy;
    };
    const pools = new Map<number, PlannedItem[]>();
    for (const item of plan) {
      // Only what can be downloaded counts toward the sample: quizzes and widgets come back empty.
      if (item.type !== "lecture" && item.type !== "supplement") continue;
      if (FRAMING.test(item.name)) continue;
      pools.set(item.moduleIndex, [...(pools.get(item.moduleIndex) ?? []), item]);
    }
    const queues = shuffle([...pools.keys()]).map((module) => shuffle(pools.get(module) ?? []));
    const picked: PlannedItem[] = [];
    while (picked.length < selection.sample && queues.some((queue) => queue.length)) {
      for (const queue of queues) {
        const next = queue.shift();
        if (next && picked.length < selection.sample) picked.push(next);
      }
    }
    return picked.sort(bySyllabus);
  }
  return selection.limit ? plan.slice(0, selection.limit) : plan;
}

export async function downloadCourse(
  client: Client,
  slug: string,
  options: DownloadOptions = {},
): Promise<Manifest> {
  const outline: Outline = await fetchOutline(client, slug);
  const plan = planItems(outline);
  const selected = selectItems(plan, options);
  const dir = courseDir(slug, options.outDir);
  fs.mkdirSync(dir, { recursive: true });

  const items: DownloadedItem[] = [];
  const skipped: Manifest["skipped"] = [];

  for (const [index, planned] of selected.entries()) {
    options.onProgress?.(index + 1, selected.length, planned);
    const result = await probeItem(
      client,
      outline.courseId,
      planned.itemId,
      options.langs ?? DEFAULT_SUBTITLE_LANGS,
    );

    if (result.kind === "empty") {
      skipped.push({ itemId: planned.itemId, name: planned.name, type: planned.type });
    } else {
      items.push(writeItem(dir, planned, result));
    }
    if (index < selected.length - 1) await sleep(RATE_LIMIT_MS);
  }

  const manifest: Manifest = {
    slug,
    courseId: outline.courseId,
    dir,
    downloadedAt: new Date().toISOString(),
    items,
    skipped,
  };
  fs.writeFileSync(manifestPath(dir), JSON.stringify(manifest, null, 2), "utf8");
  rememberLocation(slug, dir);
  return manifest;
}

function writeItem(
  dir: string,
  planned: PlannedItem,
  result: Exclude<Awaited<ReturnType<typeof probeItem>>, { kind: "empty" }>,
): DownloadedItem {
  const moduleDir = path.join(
    dir,
    `M${String(planned.moduleIndex).padStart(2, "0")}-${safeName(planned.moduleName, 50)}`,
  );
  fs.mkdirSync(moduleDir, { recursive: true });

  const prefix = String(planned.itemIndex).padStart(2, "0");
  const base = `${prefix}-${safeName(planned.name)}`;
  const isLecture = result.kind === "lecture";
  const file = path.join(moduleDir, isLecture ? `${base}.txt` : `${base}.reading.md`);
  const body = isLecture
    ? `# ${planned.name}\n\n> ${planned.moduleName} › ${planned.lessonName} (${result.lang})\n\n${result.text}\n`
    : `# ${planned.name}\n\n> ${planned.moduleName} › ${planned.lessonName}\n\n${result.markdown}\n`;

  fs.writeFileSync(file, body, "utf8");
  return {
    itemId: planned.itemId,
    name: planned.name,
    kind: result.kind,
    lang: isLecture ? result.lang : undefined,
    file,
    bytes: Buffer.byteLength(body, "utf8"),
  };
}
