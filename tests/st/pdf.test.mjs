import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { runHookServices, ToolNotDispatched, toolServices } from "../../packages/core/dist/index.js";
import { pdfPlugin } from "../../packages/pdf/dist/index.js";
import { skillSources } from "../../packages/skills/dist/index.js";

test("PDF writer preserves selectable bilingual text and follows the scoped tool grant", async () => {
  const services = new Map(), enabled = new Set(["generate_pdf"]);
  pdfPlugin().activate({
    require: () => ({ tools: { enabled: () => enabled } }),
    contribute: (key, value) => services.set(key, value),
  });
  const provider = services.get(toolServices.registered);
  const scope = { botId: "writer", userId: "owner", groupId: "room", signal: AbortSignal.timeout(15000) };
  assert.equal(provider.available("generate_pdf", {}), false);
  assert.equal(provider.available("generate_pdf", { conversationId: "chat" }), true);
  assert.equal(provider.definitions()[0].effect, "write");
  assert.equal(services.get(skillSources)(scope)[0].grants[0].groupId, "room");
  assert.match(services.get(runHookServices.policies)(scope, ["generate_pdf"]).guidance[0], /generate_pdf/);
  enabled.clear();
  assert.deepEqual(services.get(skillSources)(scope), []);
  const create = (text, filename = "练习.pdf", signal = scope.signal) =>
    provider.execute("generate_pdf", { filename, text }, { ...scope, signal });
  const { artifact } = await create("19*5 等于多少？\nProduct=95\n原文保持不变");
  assert.equal(artifact.name, "练习.pdf");
  assert.equal(artifact.mediaType, "application/octet-stream");
  assert.ok(artifact.bytes.length < 8 * 1024 * 1024);
  execFileSync(process.env.HYPERBOT_TEST_PYTHON ?? "python3", ["-c", `
from sys import stdin
from pypdfium2 import PdfDocument
doc = PdfDocument(stdin.buffer.read())
assert len(doc) == 1
text = doc[0].get_textpage().get_text_range()
assert text.splitlines() == ['19*5 等于多少？','Product=95','原文保持不变'], repr(text)
`], { input: artifact.bytes });
  for (const name of ["../report.pdf", "bad.txt", "a:b.pdf", " trailing.pdf"]) {
    await assert.rejects(create("test", name), ToolNotDispatched);
  }
  for (const text of ["", "invalid\0", "x".repeat(24001), "\u{10ffff}", "line\n".repeat(4700)]) {
    await assert.rejects(create(text), ToolNotDispatched);
  }
  await assert.rejects(create("hello", "doc.pdf", AbortSignal.abort()), { name: "AbortError" });
});

test("PDF subsets packaged fonts for a single page of distinct Chinese glyphs", async () => {
  const services = new Map();
  pdfPlugin().activate({
    require: () => ({}),
    contribute: (key, value) => services.set(key, value),
  });
  const provider = services.get(toolServices.registered);
  const text = [
    "门店每周排班表 月份日期星期一二三四五六日",
    "早中晚夜值守人员姓名岗位职责交接时间休息",
    "客户服务前台仓库清点检查记录物品安全管理",
    "区域经理审核确认签字备注调整计划培训会议",
    "开关设备电源窗户照明消防通道卫生环境维护",
    "收银销售退换货清单报送财务部门采购库存统计",
  ].join("\n");
  const generate = () => provider.execute("generate_pdf", { filename: "plan.pdf", text },
    { signal: AbortSignal.timeout(15000) });
  for (const { artifact } of await Promise.all([generate(), generate()])) {
    assert.ok(artifact.bytes.length < 128 * 1024, `Unexpected font size: ${artifact.bytes.length}`);
    execFileSync(process.env.HYPERBOT_TEST_PYTHON ?? "python3", ["-c", `
from sys import argv, stdin
from pypdfium2 import PdfDocument
doc = PdfDocument(stdin.buffer.read())
assert len(doc) == 1
page = doc[0]
assert page.get_textpage().get_text_range().splitlines() == argv[1].splitlines()
bitmap = page.render(scale=1)
assert min(bitmap.buffer) < 128
`, text], { input: artifact.bytes });
  }
});

test("the text tool preserves CSV bytes and refuses false binary documents", async () => {
  const { LocalTextTools } = await import("../../packages/execution/dist/tools.js");
  const tools = new LocalTextTools();
  const write = name => tools.execute("save_text_artifact", { format: "text", name, text: "列,值\r\nx,13" },
    { signal: AbortSignal.timeout(1000) });
  for (const name of ["name.PDF ", "x.pptx", "x.docx", "x.xlsx"]) await assert.rejects(write(name), ToolNotDispatched);
  assert.equal((await write("table.csv")).artifact.text, "列,值\r\nx,13");
});
