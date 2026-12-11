import manifest from "../package.json";

// Bundle the QR encoder so installing the app does not require a JSR registry
// configuration. Runtime packages (including OpenTUI's native code) stay external.
const license = await Bun.file("node_modules/@libs/qrcode/LICENSE").text();
await Bun.build({
  entrypoints: ["src/index.tsx"],
  outdir: "dist",
  target: "bun",
  external: Object.keys(manifest.dependencies),
  footer: `/* QR Code generator: Copyright (c) Project Nayuki.\n${license} */`,
});
