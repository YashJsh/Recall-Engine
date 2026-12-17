import { fileURLToPath } from "node:url";

/** The `packages/evals` folder. Compiled code runs from `dist/src`, two levels below it. */
export const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const DATASETS_DIR = `${PACKAGE_ROOT}datasets`;
export const RESULTS_DIR = `${PACKAGE_ROOT}results`;
export const JUDGE_CACHE_DIR = `${PACKAGE_ROOT}.judge-cache`;
