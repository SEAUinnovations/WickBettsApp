// Unit tests for app logic that runs without a device (Bot World data, member
// Auto Trader helpers). Bundles each *.test.ts with esbuild, stubbing the few
// React Native / Expo imports those modules touch, then runs node --test.
//   pnpm --filter @workspace/wick-betts-mobile test:unit
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(APP, ".test-dist");
const TESTS = ["components/members/memberWorld.test.ts", "components/autotrade/world3d/desk.test.ts", "components/autotrade/world3d/champagne.test.ts", "components/autotrade/world3d/neighborhood.test.ts", "components/autotrade/chart/scene3d.test.ts", "lib/displayTime.test.ts", "lib/botBuilder.test.ts", "lib/tour.test.ts", "lib/strategyDock.test.ts", "lib/robinhoodPaste.test.ts"];

mkdirSync(OUT, { recursive: true });
const stubs = path.join(OUT, "stubs");
mkdirSync(stubs, { recursive: true });
writeFileSync(path.join(stubs, "rn.js"), "export const Platform = { OS: 'web', select: (o) => o.web ?? o.default }; export default {};\n");
writeFileSync(path.join(stubs, "empty.js"), "export const openBrowserAsync = async () => undefined; export const useAuth = () => ({ getToken: async () => null }); export default {};\n");

const outs = [];
for (const t of TESTS) {
  const out = path.join(OUT, t.replace(/[\\/]/g, "_").replace(/\.ts$/, ".mjs"));
  await build({
    entryPoints: [path.join(APP, t)], outfile: out, bundle: true, platform: "node", format: "esm", logLevel: "error",
    plugins: [{
      name: "app-stubs",
      setup(b) {
        b.onResolve({ filter: /^react-native$/ }, () => ({ path: path.join(stubs, "rn.js") }));
        b.onResolve({ filter: /^(expo-web-browser|@\/context\/AuthContext)$/ }, () => ({ path: path.join(stubs, "empty.js") }));
        b.onResolve({ filter: /^@\// }, (a) => b.resolve("./" + a.path.slice(2), { resolveDir: APP, kind: a.kind }));
      },
    }],
  });
  outs.push(out);
}
const r = spawnSync(process.execPath, ["--test", ...outs], { stdio: "inherit" });
process.exit(r.status ?? 1);
