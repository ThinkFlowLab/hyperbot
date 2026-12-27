import { dockerPythonSandboxPlugin, sandboxToolsPlugin } from "../packages/sandbox/dist/index.js";

export default {
  apiVersion: 1,
  id: "python-sandbox-example",
  version: "1",
  plugins: [
    dockerPythonSandboxPlugin({ cli: process.env.HYPERBOT_DOCKER_COMMAND, network: process.env.HYPERBOT_SANDBOX_NETWORK,
        packageMirror: process.env.HYPERBOT_SANDBOX_PACKAGE_MIRROR }),
    sandboxToolsPlugin(),
  ],
};
