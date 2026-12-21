import { sessionConsolidationPlugin } from "../packages/session-search/dist/index.js";

export default {
  apiVersion: 1,
  id: "session-consolidation-example",
  version: "1",
  plugins: [sessionConsolidationPlugin],
};
