import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { ToolNotDispatched, toolServices } from "../../packages/core/dist/index.js";
import { docxPlugin } from "../../packages/docx/dist/index.js";
import { skillSources } from "../../packages/skills/dist/index.js";

test("Word delivery uses scoped grants and editable native document elements", async () => {
  const services = new Map(), enabled = new Set(["generate_docx"]);
  docxPlugin().activate({
    require: () => ({ tools: { enabled: () => enabled } }),
    contribute: (key, value) => services.set(key, value),
  });
  const provider = services.get(toolServices.registered);
  const scope = { botId: "writer", userId: "owner", groupId: "team", signal: AbortSignal.timeout(5000) };
  assert.equal(provider.available("generate_docx", {}), false);
  assert.equal(provider.definitions()[0].effect, "write");
  const [skill] = services.get(skillSources)(scope);
  assert.equal(skill.name, "docx");
  assert.equal(skill.grants[0].groupId, scope.groupId);
  enabled.clear();
  assert.deepEqual(services.get(skillSources)(scope), []);
  const create = (blocks, filename = "周报.docx") => provider.execute("generate_docx", { filename, title: "周报", blocks }, scope);
  const blocks = [
    { type: "heading", text: "工作进展" }, { type: "subheading", text: "本周" },
    { type: "paragraph", text: "第一行\n第二行" }, { type: "bullet", text: "研发 & <交付>" },
    { type: "table", rows: [["地区", "金额"], ["北京", "123.45"]] },
  ];
  const { artifact } = await create(blocks);
  assert.equal(artifact.name, "周报.docx");
  execFileSync(process.env.HYPERBOT_TEST_PYTHON ?? "python3", ["-c", `
from io import BytesIO
from sys import stdin
from xml.etree import ElementTree as ET
from zipfile import ZipFile
with ZipFile(BytesIO(stdin.buffer.read())) as z:
    assert z.testzip() is None
    root = ET.fromstring(z.read("word/document.xml"))
    w = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
    paragraphs = root.findall("./{*}body/{*}p")
    assert [p.find("./{*}pPr/{*}pStyle").get(w + "val") for p in paragraphs[:3]] == ["Title","Heading1","Heading2"]
    assert paragraphs[3].find(".//{*}br") is not None
    assert paragraphs[4].find(".//{*}numPr") is not None
    assert paragraphs[4].findtext(".//{*}t") == "研发 & <交付>"
    assert root.find(".//{*}tblHeader") is not None
    assert [c.text for c in root.findall(".//{*}tbl//{*}t")] == ["地区", "金额", "北京", "123.45"]
`], { input: artifact.bytes });
  for (const name of ["../report.docx", "bad.doc", "report.docm", "bad:name.docx"]) {
    await assert.rejects(create(blocks, name), ToolNotDispatched);
  }
  await assert.rejects(create([{ type: "paragraph", text: "bad\0text" }]), ToolNotDispatched);
  await assert.rejects(create([{ type: "table", rows: [["a", "b"], ["c"]] }]), ToolNotDispatched);
  await assert.rejects(create(Array(13).fill({ type: "paragraph", text: "x".repeat(8000) })), ToolNotDispatched);
});
