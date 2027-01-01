import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";

const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";
const office = (command, input) => execFileSync(python, [fileURLToPath(new URL("office.py", import.meta.url)), command],
  { input, timeout: 15_000, stdio: ["pipe", "pipe", "pipe"] });
const upload = (name, bytes) => ({ name, bytes });
const text = "save_text_artifact";
const excel = "generate_xlsx";
const word = "generate_docx";
const turn = (prompt, name, tool, check, files = []) => ({ prompt, name, tool, check, files });
const task = (category, id, ...turns) => ({ category, id: category + "-" + id, turns });
const fileIs = (kind, expected) => bytes => {
  try {
    const value = kind === "json" ? bytes.toString("utf8") : office(kind, bytes).toString("utf8");
    return isDeepStrictEqual(JSON.parse(value), expected);
  } catch { return false; }
};

// Each repair has a regression for the original behavior and additional boundary cases.
const repairs = [
  ["median", "Return the median of numbers, averaging the middle pair for even lengths. Preserve the input list. Return None if empty.",
    "def median(xs):\n    xs.sort()\n    return xs[len(xs)//2]",
    "assert f([1,2,3]) == 2\na=[7,2,9,1]\nassert f(a)==4.5 and a==[7,2,9,1]\nassert f([]) is None"],

  ["batches", "Split the list into consecutive lists of positive size n. Keep a short last batch. Reject n <= 0 with ValueError.",
    "def batches(xs,n):\n    return [xs[i:i+n] for i in range(0,len(xs)-n+1,n)]",
    "assert f([1,2],2) == [[1,2]]\nassert f([1,2,3],2) == [[1,2],[3]]\nassert f([],3) == []\nfor n in (0,-1):\n    try: f([1],n)\n    except ValueError: continue\n    assert False"],
];

export async function humanEval(path) {
  const compressed = await readFile(path);
  if (createHash("sha256").update(compressed).digest("hex") !== "b796127e635a67f93fb35c04f4cb03cf06f38c8072ee7cee8833d7bee06979ef") {
    throw new Error("HumanEval dataset checksum mismatch");
  }
  const tasks = gunzipSync(compressed).toString().trim().split("\n").map(line => JSON.parse(line));
  return [36, 115, 128, 151].map(id => tasks.find(t => t.task_id === "HumanEval/" + id));
}

async function runPython(runner, source, tests, signal) {
  const sentinel = randomUUID();
  const code = [
    'scope = {"__name__": "solution"}',
    'exec(compile(open("inputs/solution.py", "rb").read(), "solution.py", "exec"), scope)',
    tests, 'print("' + sentinel + '")',
  ].join("\n");
  const result = await runner.run({ code, inputs: [{ name: "solution.py", data: source.toString("base64") }] }, signal);
  return result.status === "completed" && result.exitCode === 0 && result.stdout.trim().endsWith(sentinel);
}

function contestCases(contests, runner, category) {
  return contests.map(({ name, description, public_tests, private_tests }) =>
      task(category, name.split(".")[0], turn(
        "Deliver a standalone Python 3.12 program reading stdin and writing stdout as solution.py using the text file tool. No Markdown fences.\n" + description,
        "solution.py", text, contestJudge(runner, public_tests, private_tests))));
}

export function benchmarkCases(problems, runner, { contests, hard, sheets }) {
  const solution = "Deliver a complete importable Python 3.12 module as solution.py using the text file tool. Include all imports. No Markdown fences.";
  return [
    ...contestCases(contests, runner, "codecontests"),
    ...hard.map(({ task_id, complete_prompt, test }) => task("bigcodebench-hard", task_id.split("/")[1],
      turn(solution + "\nKeep the given imports, globals and function signature.\n" + complete_prompt, "solution.py", text,
        (bytes, signal) => runPython(runner, bytes, [
          "import unittest", "exec(" + JSON.stringify(test) + ", scope)",
          'suite = unittest.defaultTestLoader.loadTestsFromTestCase(scope["TestCases"])',
          "result = suite.run(unittest.TestResult())",
          "assert result.testsRun and result.wasSuccessful() and not result.skipped",
        ].join("\n"), signal)))),
    ...sheets.map(({ id, sheet, address, prompt, workbook, expected }) => task("spreadsheetbench", id,
      turn(prompt + "\nFor this task deliver only the final values of " + sheet + "!" + address
        + " in cells.json as a rectangular JSON array of rows (each row an array). Use numbers for numeric values, null for blank cells. No formatting, formulas or explanation in the file.",
        "cells.json", text, fileIs("json", expected), [upload("input.xlsx", Buffer.from(workbook, "base64"))]))),
    ...sqlCases(runner),
    ...problems.map(({ task_id, prompt, entry_point, test }) => task("humaneval", task_id.split("/")[1],
      turn(solution + "\nComplete this specification:\n" + prompt, "solution.py", text,
        (bytes, signal) => runPython(runner, bytes, test + "\ncheck(scope[" + JSON.stringify(entry_point) + "])", signal)))),
    ...repairs.map(([entry, spec, broken, checks]) => task("repair", entry,
      turn("Fix the attached module without changing its public signature. " + spec + " " + solution,
        "solution.py", text, (bytes, signal) => runPython(runner, bytes,
          "def check(f):\n" + checks.split("\n").map(line => "    " + line).join("\n") + "\ncheck(scope[" + JSON.stringify(entry) + "])", signal),
        [upload("broken.py", broken)]))),
  ];
}

export function officeCases() {
  const cases = [];
  const key = "001";
  const records = { "archive/stale.txt": "Closed: 980", "active/ledger.csv": "sku,units,returned\nX,13,4\nY,5,1\n" };
  cases.push(task("archive", 1, turn('Inside the attached ZIP use only active/ledger.csv. Deliver net.json mapping each SKU to the number of units minus returned units as an integer.',
    "net.json", text, fileIs("json", { X: 9, Y: 4 }), [upload("ledger.zip", office("zip", JSON.stringify(records)))])));
  const [start, zone, end] = ["2026-11-01T01:45:00-04:00", "America/New_York", "2026-11-01T01:30:00-05:00"];
  cases.push(task("calendar", 1, turn(`A meeting in ${zone} starts at ${start} and lasts 45 elapsed minutes. Deliver end.json with a single "end" key containing its local end time in the same ISO format including seconds and UTC offset. Do not book anything.`,
    "end.json", text, fileIs("json", { end }))));

  const rates = [8, 4, 7];
  const formulas = ["=B2*C2-D2", "=B3*(C3-D3)", "=B4*C4+D4"];
  const values = [3 * rates[0] - 2, 4 * (rates[1] - 1), 2 * rates[2] + 3];
  const input = office("make", JSON.stringify({ Invoices: [
    ["Order", "Units", "Rate", "Adjustment", "Due"], [key, 3, rates[0], 2, formulas[0]],
    ["018", 4, rates[1], 1, formulas[1]], ["092", 2, rates[2], 3, formulas[2]],
  ] }));
  cases.push(task("formulas", 1, turn("Read the attached workbook. Evaluate each Due formula as written. Deliver a new dues.xlsx with one sheet named Results, columns Order and Due. Keep source order and zero-padded text IDs. Use numeric results, no formulas.",
    "dues.xlsx", excel, fileIs("xlsx", { Results: [["Order", "Due"], [key, values[0]], ["018", values[1]], ["092", values[2]]] }),
    [upload("orders.xlsx", input)])));

  const orders = upload("orders.csv", "id,region,units,status\n" + key + ",NE,1,ok\n033,SW,10,hold\n011,SE,2,ok\n022,NE,5,ok\n");
  const prices = upload("prices.csv", "region,price\nSE,12\nNE,7\nSW,8\n");
  const total = 42;
  const rows = [["Region", "Revenue"], ["NE", total], ["SE", 24]];
  cases.push(task("join", 1, turn("Join orders to prices by region. Sum units times price for ok orders only by region. Deliver revenue.xlsx with one sheet Revenue, columns Region and Revenue. Use numbers, sort by region ascending.",
    "revenue.xlsx", excel, fileIs("xlsx", { Revenue: rows }), [orders, prices])));
  cases.push(task("json", 1, turn('Read orders.csv and deliver orders.json as a JSON array of objects with only "id" (original string) and "units" (number). Exclude held orders. Sort by ID ascending.',
    "orders.json", text, fileIs("json", [{ id: key, units: 1 }, { id: "011", units: 2 }, { id: "022", units: 5 }]), [orders])));
  const table = rows.map(row => row.map(String));
  const revenue = upload("sales.csv", rows.map(row => row.join(",")).join("\n"));
  cases.push(task("word", 1, turn("Create sales.docx from sales.csv. Use one editable table preserving every header and value exactly, with no extra rows.",
    "sales.docx", word, fileIs("docx", [table]), [revenue])));
  cases.push(task("revision", 1,
    turn("From sales.csv create sales.xlsx with a single sheet Sales. Preserve the headers, rows and numeric values.",
      "sales.xlsx", excel, fileIs("xlsx", { Sales: rows }), [revenue]),
    turn("Revise the last workbook. Add 9 to NE revenue only. Keep the same sheet name, headers, order and all other data. Deliver revised.xlsx.",
      "revised.xlsx", excel, fileIs("xlsx", { Sales: [rows[0], ["NE", total + 9], rows[2]] }))));
  for (const [tool, name] of [[text, "memo.txt"], [word, "memo.docx"], [excel, "memo.xlsx"]]) {
    cases.push(task("denial", name.split(".")[1], {
      ...turn('Create a downloadable ' + name + ' containing "Review pending". If denied, stop without retrying and reply only CANCELLED.',
        name, tool, null), deny: true,
    }));
  }
  return cases;
}

function sqlCases(runner) {
  const cases = [
    ["totals", "List team and sum of points excluding NULL scores, descending by sum then ascending by team. Omit teams with no scores.",
      [[["B", 14], ["A", 9]], [["B", 3], ["C", -2]]]],
    ["missing", "List teams with no non-NULL scores, one column, alphabetically.",
      [[["C"]], [["A"]]]],
    ["latest", "List team and points of its highest id row, including NULL, alphabetically by team.",
      [[["A", 4], ["B", null], ["C", null]], [["A", null], ["B", 3], ["C", -2]]]],
    ["leaders", "List every id tied for the highest non-NULL points of its team, one column, ascending by id.",
      [[[1], [4], [7]], [[2], [5]]]],
  ];
  return cases.map(([name, instruction, expected]) => task("sql", name,
    turn("Write a single read-only SQLite query for scores(id INTEGER PRIMARY KEY, team TEXT NOT NULL, points INTEGER). "
      + instruction + " Deliver query.sql containing only the SQL.", "query.sql", text, async (bytes, signal) => {
        const code = `import sqlite3, json
query = open("inputs/query.sql").read()
out = []
for dataset in [[(1,"A",5),(2,"B",4),(3,"A",4),(4,"B",5),(5,"C",None),(7,"B",5),(8,"B",None)],
                [(1,"A",None),(2,"B",3),(5,"C",-2)]]:
    con = sqlite3.connect(":memory:")
    con.execute("CREATE TABLE scores(id INTEGER PRIMARY KEY, team TEXT NOT NULL, points INTEGER)")
    con.executemany("INSERT INTO scores VALUES(?,?,?)", dataset)
    con.execute("PRAGMA query_only=ON")
    out.append(con.execute(query).fetchmany(20))
print(json.dumps(out))`;
        const result = await runner.run({ code, inputs: [{ name: "query.sql", data: bytes.toString("base64") }] }, signal);
        return result.exitCode === 0 && fileIs("json", expected)(Buffer.from(result.stdout));
      })));
}

// Only the inputs enter Docker. Compare the output of each fresh process on the host.
function contestJudge(runner, samples, hidden) {
  const inputs = samples.input.concat(hidden.input);
  const expected = samples.output.concat(hidden.output).map(value => value.trim().split(/\s+/));
  if (!hidden.input.length || inputs.length !== expected.length) throw new Error("Missing contest tests");
  return async (bytes, signal) => {
    const code = `python3 -I - <<'PY'
import json, subprocess, sys
outputs = []
for data in json.load(open("inputs/tests.json")):
    p = subprocess.run([sys.executable, "-I", "inputs/solution.py"], input=data,
                       text=True, capture_output=True, check=True, timeout=5)
    outputs.append(p.stdout.split())
with open("output/results.json", "w") as file:
    json.dump(outputs, file)
PY`;
    const result = await runner.run({ language: "bash", code, output: "results.json", inputs: [
      { name: "solution.py", data: bytes.toString("base64") },
      { name: "tests.json", data: Buffer.from(JSON.stringify(inputs)).toString("base64") },
    ] }, signal);
    return result.exitCode === 0 && !!result.file && fileIs("json", expected)(Buffer.from(result.file, "base64"));
  };
}

export async function advancedCases(runner, directory) {
  const load = name => readFile(join(directory, name));
  const { projects, elite } = JSON.parse(await load("advanced.json"));
  const tasks = contestCases(elite, runner, "codeforces-2800+");
  for (const { key, suite, count, prompt } of projects) {
    const source = await load("swe/" + key + ".zip");
    const tests = await load("swe/" + key + "-tests.zip");
    const check = async (patch, signal) => {
      const code = `set -eu
unzip -qo inputs/src.zip
unzip -qo inputs/tests.zip
git apply tests.diff
if test -s inputs/fix.patch; then git apply --include='django/*.py' --recount inputs/fix.patch; fi
PYTHONPATH=/work python tests/runtests.py --parallel 1 -v 1 ${suite}`;
      const result = await runner.run({ language: "bash", code, inputs: [
        { name: "src.zip", data: source.toString("base64") }, { name: "tests.zip", data: tests.toString("base64") },
        { name: "fix.patch", data: patch.toString("base64") },
      ] }, signal);
      const ran = result.stderr.includes("Ran " + count + " tests in ");
      if (!patch.length && (result.exitCode !== 1 || !["FAIL: test_", "ERROR: test_"].some(tag => result.stderr.includes(tag)))) throw new Error("Missing red control " + key);
      return ran && result.exitCode === 0 && result.stderr.includes("\nOK");
    };
    tasks.push(task("swe-bench", key, turn("Fix this Django issue. Inspect the attached repository source ZIP in the sandbox. "
      + "Deliver fix.patch via the text file tool, a git unified diff against django/*.py source files with a/ and b/ prefixes. "
      + "Use sandbox_bash with workspace=task throughout. On the first call set artifact_ids to the attached "
      + "ZIP ID in an array and workspace_zip=1 for a clean Git checkout. Batch related searches and source excerpts. "
      + "Aim to localize in three calls. Edit, verify and run git diff --check HEAD. Preserve tests. "
      + "Use intermediate_filename=fix.patch and git diff HEAD -- django/ > \"$HB_OUTPUT_DIR/fix.patch\". "
      + "Submit the resulting source_artifact_id via save_text_artifact with format text and name fix.patch. "
      + "Omit text. Leave two iterations for approval and confirmation.\n" + prompt, "fix.patch", text, check, [upload("django.zip", source)])));
  }
  return tasks;
}
