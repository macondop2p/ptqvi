import fs from "node:fs";
import * as esbuild from "esbuild";

const fixTopLevelAwaitCjs = {
  name: "fix-top-level-await-cjs",
  setup(build) {
    build.onLoad({ filter: /node_modules[\\/](webrtc-polyfill|fetch-blob|node-fetch)[\\/].*\.js$/ }, async (args) => {
      let contents = await fs.promises.readFile(args.path, "utf8");
      if (contents.includes("await import(")) {
        contents = contents.replace(/\bawait\s+import\s*\(([^)]+)\)/g, "Promise.resolve(require($1))");
        return { contents, loader: "js" };
      }
      return null;
    });
  }
};

const diskNativeAddonPlugin = {
  name: "disk-native-addon",
  setup(build) {
    build.onResolve({ filter: /^(node-datachannel|utp-native)(\/.*)?$/ }, (args) => ({
      path: args.path,
      namespace: "disk-addon"
    }));
    build.onLoad({ filter: /.*/, namespace: "disk-addon" }, (args) => ({
      contents: `
        const { createRequire } = require("node:module");
        const path = require("node:path");
        let mod;
        try {
          mod = createRequire(process.execPath)(${JSON.stringify(args.path)});
        } catch {
          mod = createRequire(path.join(process.cwd(), "package.json"))(${JSON.stringify(args.path)});
        }
        module.exports = mod;
      `,
      loader: "js"
    }));
  }
};

await esbuild.build({
  entryPoints: ["bin/ptqvi-cli.js"],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  plugins: [fixTopLevelAwaitCjs, diskNativeAddonPlugin],
  banner: {
    js: 'globalThis.__PTQVI_META_URL = require("node:url").pathToFileURL(require("node:path").join(require("node:path").dirname(process.execPath), "bin", "ptqvi-cli.js")).href;'
  },
  define: {
    "import.meta.url": "globalThis.__PTQVI_META_URL"
  },
  outfile: "dist/ptqvi-bundle.cjs"
});
console.log("[BUILD] Bundle actualizado con polyfill WebRTC en disco.");