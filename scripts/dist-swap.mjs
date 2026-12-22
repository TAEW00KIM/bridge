import fs from "node:fs";
import path from "node:path";

/** Folders the running server serves from. A build must not touch them until the app has stopped. */
export const LIVE_DIRS = ["dist", "dist-server"];

/**
 * Moves freshly built folders from `nextDir` into `root`, keeping the old ones in `prevDir`.
 * If any move fails, the old folders are put back before the error is thrown.
 * @returns {{ commit: () => void, rollback: () => void }}
 */
export function swapLiveDirs({ root, nextDir, prevDir, names = LIVE_DIRS }) {
  for (const name of names) {
    if (!fs.existsSync(path.join(nextDir, name))) throw new Error(`Built folder is missing: ${path.join(nextDir, name)}`);
  }
  fs.rmSync(prevDir, { recursive: true, force: true });
  fs.mkdirSync(prevDir, { recursive: true });

  const saved = [];
  const placed = [];
  const rollback = () => {
    for (const name of placed.splice(0)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
    for (const name of saved.splice(0)) fs.renameSync(path.join(prevDir, name), path.join(root, name));
  };
  try {
    for (const name of names) {
      const live = path.join(root, name);
      if (fs.existsSync(live)) {
        fs.renameSync(live, path.join(prevDir, name));
        saved.push(name);
      }
      fs.renameSync(path.join(nextDir, name), live);
      placed.push(name);
    }
  } catch (err) {
    rollback();
    throw err;
  }
  return {
    rollback,
    commit: () => {
      saved.length = 0;
      placed.length = 0;
      fs.rmSync(prevDir, { recursive: true, force: true });
      fs.rmSync(nextDir, { recursive: true, force: true });
    },
  };
}
