import { defineConfig, type Plugin } from "vite";
import { gzipSync } from "node:zlib";
import { readFile, writeFile, rename, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, relative, sep } from "node:path";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function compressedFrontendAssets(): Plugin {
  return {
    name: "tiance-compressed-assets",
    apply: "build",
    enforce: "post",
    async writeBundle(output, bundle) {
      if (!output.dir) return;
      const publicDir = fileURLToPath(new URL("./public/", import.meta.url));
      const names = new Set(Object.keys(bundle));
      for (const entry of await readdir(publicDir, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) names.add(relative(publicDir, join(entry.parentPath, entry.name)).split(sep).join("/"));
      }
      names.delete("index.html");
      const files: Record<string, string> = {};
      for (const name of [...names].sort()) {
        files[name] = createHash("sha256").update(await readFile(join(output.dir, name))).digest("hex");
      }
      for (const file of Object.values(bundle)) {
        if (!/\.(?:js|css)$/.test(file.fileName)) continue;
        // Vite finalizes dynamic-import preload lists at the end of generateBundle.
        const path = join(output.dir, file.fileName);
        const source = await readFile(path);
        if (source.length < 4096) continue;
        const temporary = path + "." + process.pid + ".gz.tmp";
        await writeFile(temporary, gzipSync(source));
        await rename(temporary, path + ".gz");
      }
      // dist retains old lazy chunks. Publish only files owned by this build.
      const manifest = JSON.stringify(files);
      const digest = createHash("sha256").update(manifest).digest("hex");
      // Keep recovery independent of the entry script and include the lazy desktop
      // workspace's static dependencies, without fetching editors or other lazy tools.
      const startup = new Set<string>();
      function addStartupChunk(name: string) {
        const chunk = bundle[name];
        if (chunk?.type !== "chunk" || startup.has(name)) return;
        startup.add(name);
        chunk.viteMetadata?.importedCss.forEach(file => startup.add(file));
        chunk.imports.forEach(addStartupChunk);
      }
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === "chunk" && (chunk.isEntry || chunk.name === "App" || chunk.name === "WorkspacePage")) {
          addStartupChunk(chunk.fileName);
        }
      }
      const indexPath = join(output.dir, "index.html");
      const assets = [...startup].map(encodeURI).join(" ");
      const html = (await readFile(indexPath, "utf8")).replace("<head>",
        `<head><meta name="tiance-assets" content="${digest}"><meta name="tiance-startup-assets" content="${assets}">`);
      await writeFile(join(output.dir, "frontend-manifest.json"), manifest);
      await writeFile(indexPath + ".tmp", html);
      await rename(indexPath + ".tmp", indexPath);
    },
  };
}

export default defineConfig(({ command }) => ({
  base: command === "build" ? "./" : "/",
  // The desktop server serves dist in place. Open windows may still lazy-load
  // chunks from the previous build, so retain their content-hashed assets.
  // Use `vite build --emptyOutDir` only when deliberately making a clean build.
  build: { emptyOutDir: false },
  // The React refresh plugin adds browser prebundles even with noDiscovery.
  // Node tests only load SSR modules and must not replace the live server's deps.
  ...(process.env.NODE_TEST_CONTEXT
    ? {
        cacheDir: "node_modules/.vite-tests",
        esbuild: { jsx: "automatic" },
        optimizeDeps: { noDiscovery: true },
      }
    : { cacheDir: "node_modules/.vite-client", plugins: [react(), compressedFrontendAssets()] }),
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // These browser entries require DOM APIs unavailable in Markdown workers.
      "decode-named-character-reference": require.resolve("decode-named-character-reference"),
      "hast-util-from-html-isomorphic": require.resolve("hast-util-from-html-isomorphic"),
    },
  },
  server: {
    // SSR tests import fresh modules and never use HMR. Watching retained
    // desktop builds can stall module loading for minutes on Windows.
    ...(process.env.NODE_TEST_CONTEXT ? { watch: { ignored: () => true } } : {}),
    host: "127.0.0.1",
    port: 18100,
    strictPort: true,
  },
}));
