import { nativeToolIterationsPlugin } from "../packages/agent-core/dist/index.js";
import research from "./web-research-extended-plugin.mjs";
import computerShell from "./computer-shell-plugin.mjs";
import sandbox from "./python-sandbox-plugin.mjs";

export default {
  ...research,
  id: "gaia-validation-tools",
  plugins: [nativeToolIterationsPlugin("unlimited"), ...research.plugins, ...sandbox.plugins, ...computerShell.plugins],
};
