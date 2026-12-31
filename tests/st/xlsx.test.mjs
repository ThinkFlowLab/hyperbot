import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { ToolNotDispatched, toolServices } from "../../packages/core/dist/index.js";
import { skillSources } from "../../packages/skills/dist/index.js";
import { xlsxPlugin } from "../../packages/xlsx/dist/index.js";

test("Excel workbooks preserve A1, sheet names, scalar types and literal strings", async () => {
  const services = new Map();
  const enabled = new Set(["generate_xlsx"]);
  xlsxPlugin().activate({
    require: () => ({ tools: { enabled: () => enabled } }),
    contribute: (key, value) => services.set(key, value),
  });
  const provider = services.get(toolServices.registered);
  const scope = { botId: "bot", userId: "owner", conversationId: "chat", signal: AbortSignal.timeout(5000) };
  assert.equal(provider.available("generate_xlsx", {}), false);
  assert.equal(provider.definitions()[0].effect, "write");
  assert.equal(services.get(skillSources)(scope)[0].name, "xlsx");
  enabled.clear();
  assert.deepEqual(services.get(skillSources)(scope), []);
  const create = (sheets, filename = "report.xlsx") => provider.execute("generate_xlsx", { filename, sheets }, scope);
  const first = { name: "核对", rows: [["J11-XLSX-OK"]] };
  const second = { name: "研发&销售", header: true,
    rows: [["编号", "金额", "完成", "备注"], ["001", 42.5, true, "=1+1"], ["002", null, false, "<x> & y"]] };
  const { artifact } = await create([first, second]);
  assert.equal(artifact.name, "report.xlsx");
  execFileSync(process.env.HYPERBOT_TEST_PYTHON ?? "python3", ["-c", `
from io import BytesIO
from sys import stdin
from xml.etree import ElementTree as ET
from zipfile import ZipFile
with ZipFile(BytesIO(stdin.buffer.read())) as z:
    assert z.testzip() is None
    root = lambda filename: ET.fromstring(z.read("xl/" + filename + ".xml"))
    assert [s.get("name") for s in root("workbook").findall(".//{*}sheet")] == ["核对", "研发&销售"]
    strings = [s.text for s in root("sharedStrings").findall(".//{*}t")]
    def cell(sheet, address):
        c = sheet.find(f".//{{*}}c[@r='{address}']")
        value = c.findtext("{*}v")
        return strings[int(value)] if c.get("t") == "s" else (c.get("t", "n"), value)
    assert cell(root("worksheets/sheet1"), "A1") == "J11-XLSX-OK"
    data = root("worksheets/sheet2")
    assert data.find(".//{*}pane").get("state") == "frozen"
    assert data.find("{*}autoFilter").get("ref") == "A1:D3"
    assert cell(data, "A2") == "001" and cell(data, "B2") == ("n", "42.5")
    assert cell(data, "C2") == ("b", "1") and cell(data, "C3") == ("b", "0")
    assert cell(data, "D2") == "=1+1" and data.find(".//{*}f") is None
    assert cell(data, "D3") == "<x> & y"
`], { input: artifact.bytes });
  await assert.rejects(create([first], "../report.xlsx"), ToolNotDispatched);
  await assert.rejects(create([first, first]), ToolNotDispatched);
  for (const name of ["bad:name", " ", "History", "'invalid", "a".repeat(32)]) {
    await assert.rejects(create([{ ...first, name }]), ToolNotDispatched);
  }
  await assert.rejects(create([{ ...first, rows: [[{ formula: "1+1" }]] }]), ToolNotDispatched);
});
