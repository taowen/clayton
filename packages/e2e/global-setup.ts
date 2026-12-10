import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Browser journeys run against the exact production build of Clayton Web and the Worker. */
export default function globalSetup(): void {
    // Run the workspace script through the shell so Windows can resolve pnpm.cmd.
    execSync("pnpm run build", {
        cwd: fileURLToPath(new URL("../..", import.meta.url)),
        env: { ...process.env, NODE_ENV: "production" },
        stdio: "inherit",
    });
}
