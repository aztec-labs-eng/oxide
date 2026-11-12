import { build } from "esbuild";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./", import.meta.url));
const source = fileURLToPath(new URL("../../yarn-project/experiments/src/provekit-recovery/", import.meta.url));
const out = `${root}/${process.env.PROVEKIT_WEB_DIR ?? "artifacts/web"}`;
await mkdir(out, { recursive: true });
await build({
  entryPoints: [`${source}/smoke.worker.js`],
  outfile: `${out}/smoke.worker.js`,
  bundle: true,
  platform: "browser",
  format: "esm",
  nodePaths: [`${root}/node_modules`],
  external: ["./pkg/provekit_wasm.js"],
  conditions: ["browser"],
  target: "es2022",
});
for (const [pkg, file] of [["acvm_js", "acvm_js_bg.wasm"], ["noirc_abi", "noirc_abi_wasm_bg.wasm"]]) {
  await copyFile(`${root}/node_modules/@noir-lang/${pkg}/web/${file}`, `${out}/${file}`);
}
await copyFile(`${source}/smoke.html`, `${out}/index.html`);
for (const name of await readdir(`${out}/pkg/snippets`)) {
  if (!name.startsWith("wasm-bindgen-rayon-")) continue;
  const path = `${out}/pkg/snippets/${name}/src/workerHelpers.js`;
  const helper = await readFile(path, "utf8");
  // wasm-bindgen-rayon emits a bundler directory import. Use the exact web module in this static build.
  if (!helper.includes("import('../../..')") && !helper.includes("import('../../../provekit_wasm.js')")) {
    throw new Error("Unexpected pinned Rayon helper import");
  }
  await writeFile(path, helper.replace("import('../../..')", "import('../../../provekit_wasm.js')"));
}
