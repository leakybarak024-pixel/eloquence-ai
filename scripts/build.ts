import { cp, mkdir, rm } from "node:fs/promises";
import { build } from "esbuild";

await rm("dist/web", { recursive: true, force: true });
await mkdir("dist/web", { recursive: true });
await build({
  entryPoints: { app: "src/web/main.tsx" },
  bundle: true, minify: true, sourcemap: false, format: "esm", target: "es2022", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  outdir: "dist/web", logLevel: "info",
});
await build({ entryPoints: { app: "src/web/styles.css" }, bundle: true, minify: true, outdir: "dist/web", logLevel: "info" });
await cp("src/web/index.html", "dist/web/index.html");
