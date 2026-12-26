import { computerShellPlugin } from "../packages/computer-shell/dist/index.js";

/** Extra full-local plugin: Computer Shell on top of the platform's default web research,
 *  Office document generation, local_bash, and optional Docker sandbox tools. */
export default {
  apiVersion: 1,
  id: "full-local",
  version: "1",
  plugins: [
    computerShellPlugin(),
  ],
};
