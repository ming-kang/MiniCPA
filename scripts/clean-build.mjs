import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Anchor to this script, not cwd, so invoking it elsewhere cannot delete another dist/.
rmSync(fileURLToPath(new URL("../dist", import.meta.url)), { recursive: true, force: true });
