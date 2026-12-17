import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/**
 * Datasets live in `datasets/<eval>/v<N>/{dev,heldout}/*.json`; each file is a JSON array of cases
 * with a unique string `id`. `datasets/hashes.json` maps "<eval>/v<N>" to the content hash of each
 * released version. A released version is frozen: if its files change, loading it fails.
 */

export type Split = "dev" | "heldout";
export type SplitSelection = Split | "all";
export const SPLITS: readonly Split[] = ["dev", "heldout"];

export interface DatasetCase {
  id: string;
}

export interface LoadedDataset<Case extends DatasetCase = DatasetCase> {
  name: string;
  version: string;
  /** The version folder, for evals that keep shared files (e.g. seed memories) beside the splits. */
  dir: string;
  /** sha256 of every file in the version folder. */
  hash: string;
  /** True when the version is recorded in hashes.json (and so frozen). */
  released: boolean;
  cases: Array<Case & { split: Split }>;
}

export class DatasetIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatasetIntegrityError";
  }
}

const HASHES_FILE = "hashes.json";

/**
 * Loads a dataset version (the latest `v<N>` folder by default) and the cases for `split`.
 * Fails if a released version's files no longer match the hash recorded when it was released.
 */
export async function loadDataset<Case extends DatasetCase = DatasetCase>(
  datasetsDir: string,
  name: string,
  split: SplitSelection,
  version?: string,
): Promise<LoadedDataset<Case>> {
  const resolvedVersion = version ?? await latestVersion(datasetsDir, name);
  const versionDir = join(datasetsDir, name, resolvedVersion);
  const hash = await hashFolder(versionDir);
  const key = `${name}/${resolvedVersion}`;
  const recorded = (await readHashes(datasetsDir))[key];
  if (recorded !== undefined && recorded !== hash) {
    throw new DatasetIntegrityError(
      `Dataset ${key} has changed since it was released (recorded hash ${recorded.slice(0, 12)}…, `
      + `files now hash to ${hash.slice(0, 12)}…). Released versions are frozen: restore it, `
      + `then copy it to a new version folder (e.g. ${name}/v${versionNumber(resolvedVersion) + 1}), `
      + "change that one, and release it.",
    );
  }

  const splits = split === "all" ? SPLITS : [split];
  const cases: Array<Case & { split: Split }> = [];
  const seen = new Set<string>();
  for (const currentSplit of splits) {
    for (const testCase of await readSplit<Case>(join(versionDir, currentSplit))) {
      if (typeof testCase.id !== "string" || !testCase.id) {
        throw new DatasetIntegrityError(`Dataset ${key}/${currentSplit} has a case without a string id`);
      }
      if (seen.has(testCase.id)) throw new DatasetIntegrityError(`Dataset ${key} has duplicate case id "${testCase.id}"`);
      seen.add(testCase.id);
      cases.push({ ...testCase, split: currentSplit });
    }
  }
  return { name, version: resolvedVersion, dir: versionDir, hash, released: recorded !== undefined, cases };
}

/** Records a version's hash in hashes.json, freezing it. Refuses to re-release a version. */
export async function releaseDataset(datasetsDir: string, name: string, version: string): Promise<string> {
  const key = `${name}/${version}`;
  const hashes = await readHashes(datasetsDir);
  if (hashes[key] !== undefined) throw new DatasetIntegrityError(`Dataset ${key} is already released`);
  const hash = await hashFolder(join(datasetsDir, name, version));
  hashes[key] = hash;
  const sorted = Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b)));
  await writeFile(join(datasetsDir, HASHES_FILE), `${JSON.stringify(sorted, null, 2)}\n`);
  return hash;
}

/** sha256 over every file's relative path and bytes, in sorted path order. */
export async function hashFolder(dir: string): Promise<string> {
  const files = (await listFiles(dir)).sort();
  if (files.length === 0) throw new DatasetIntegrityError(`Dataset folder ${dir} has no files`);
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(relative(dir, file).split(sep).join("/"));
    hash.update("\0");
    hash.update(await readFile(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function readHashes(datasetsDir: string): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(join(datasetsDir, HASHES_FILE), "utf8")) as Record<string, string>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

async function latestVersion(datasetsDir: string, name: string): Promise<string> {
  let entries: string[];
  try {
    entries = await readdir(join(datasetsDir, name));
  } catch {
    throw new DatasetIntegrityError(`No dataset folder datasets/${name}`);
  }
  const versions = entries.filter((entry) => /^v\d+$/.test(entry)).sort((a, b) => versionNumber(b) - versionNumber(a));
  if (!versions[0]) throw new DatasetIntegrityError(`Dataset ${name} has no v<N> version folders`);
  return versions[0];
}

function versionNumber(version: string): number {
  return Number(version.slice(1));
}

async function readSplit<Case>(dir: string): Promise<Case[]> {
  let files: string[];
  try {
    files = (await readdir(dir)).filter((file) => file.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const cases: Case[] = [];
  for (const file of files) {
    const parsed = JSON.parse(await readFile(join(dir, file), "utf8")) as unknown;
    if (!Array.isArray(parsed)) throw new DatasetIntegrityError(`${join(dir, file)} must be a JSON array of cases`);
    cases.push(...(parsed as Case[]));
  }
  return cases;
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return listFiles(path);
    return entry.name === ".DS_Store" ? [] : [path];
  }));
  return files.flat();
}
