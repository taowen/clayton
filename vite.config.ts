import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { orcaHistory } from "./scripts/orca-history-plugin.ts";
import { orcaMarkdown } from "./scripts/orca-markdown-plugin.ts";
import { orcaTerminal } from "./scripts/orca-terminal-plugin.ts";
import { orcaVaultBrowser } from "./scripts/orca-vault-browser-plugin.ts";
import { completeBundleLicenses } from "./scripts/third-party-notices.ts";

// A deployment supplies its own Wrangler configuration; the repository's wrangler.jsonc serves local development.
const workerConfig = process.env["CLAYTON_WORKER_CONFIG"];

/** Fills in, or refuses to ship without, license text for every package Vite lists in the bundle's license file. */
const bundleLicenses: Plugin = {
    name: "clayton-bundle-licenses",
    apply: "build",
    // Only the browser bundle is distributed to people; the Worker bundle runs on Clayton's own account.
    applyToEnvironment: (environment) => environment.name === "client",
    // Vite adds the license file late in generation, so this runs after it.
    generateBundle: {
        order: "post",
        handler(_options, bundle) {
            const notices = bundle["THIRD-PARTY-NOTICES.md"];
            if (notices?.type === "asset" && typeof notices.source === "string") {
                const orca = readFileSync(new URL("./vendor/orca/LICENSE", import.meta.url), "utf8");
                notices.source = `${completeBundleLicenses(notices.source)}\n\n## Orca (transcript, terminal, and Markdown helpers)\n\n${orca}`;
            }
        },
    },
};

export default defineConfig({
    plugins: [
        react(),
        orcaHistory(),
        orcaMarkdown(),
        orcaVaultBrowser(),
        orcaTerminal(),
        tailwindcss(),
        cloudflare(workerConfig === undefined ? {} : { configPath: workerConfig }),
        bundleLicenses,
    ],
    build: {
        sourcemap: "hidden",
        // The license texts of every package bundled into the page, served beside it and linked from the home page.
        license: { fileName: "THIRD-PARTY-NOTICES.md" },
    },
    resolve: {
        alias: [{ find: "@", replacement: fileURLToPath(new URL("./packages/web/src", import.meta.url)) }],
    },
    optimizeDeps: {
        // Scan Clayton's entry without also scanning the vendored Orca application's HTML.
        entries: ["index.html"],
    },
    server: {
        host: "localhost",
        port: 5173,
        strictPort: true,
    },
});
