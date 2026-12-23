import { jiuwenCuaPlugin } from "../packages/execution/dist/jiuwen-cua.js";
// Unmodified tools/list from openJiuwen-ai/computer-use, Apache-2.0.
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
import tools from "./jiuwen-cua.tools.json" with { type: "json" };

export default { apiVersion: 1, id: "jiuwen-cua-extension", version: "1", plugins: [jiuwenCuaPlugin(tools)] };
