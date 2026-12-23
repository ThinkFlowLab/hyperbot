// Reuse just the SDK's group extractor. Search and personal capture stay native.
import { capturePlugin } from "./capture.mjs";

export default {
  apiVersion: 1, id: "jiuwen-team-capture", version: "1",
  plugins: [capturePlugin(false, true)],
};
