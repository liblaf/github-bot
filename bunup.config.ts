import type { DefineConfigItem } from "bunup";

export default {
  entry: ["src/index.ts"],
  external: ["cloudflare:workers", "cloudflare:workflows"],
  minify: true,
  dts: true,
  sourcemap: true,
  exports: true,
  unused: true,
} satisfies DefineConfigItem;
