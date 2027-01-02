#!/usr/bin/env bash
set -euo pipefail
mkdir -p "$OFFICIAL_ROOT"
here=$(cd "$(dirname "$0")" && pwd)
cd "$OFFICIAL_ROOT"
python -m venv envtau
source envtau/bin/activate
checkout_dataset() {
  git init -q "$1"
  git -C "$1" fetch --quiet --depth=1 "https://github.com/$2.git" "$3"
  git -C "$1" checkout --quiet --detach "$3"
}
case "$TRACK" in
  tau2)
    checkout_dataset tau2-bench sierra-research/tau2-bench 9826b62bc1ef4d00e70339c0d84a083d7e35ec79
    python -m pip install -e ./tau2-bench litellm==1.82.6 gymnasium==1.4.0
    ;;
  appworld)
    python -m venv envapp
    source envapp/bin/activate
    python -m pip install appworld==0.1.3.post1
    appworld install
    appworld download data
    ;;
  terminal)
    checkout_dataset terminal-bench-2 laude-institute/terminal-bench-2 2fd12b88aafdd04a52c298e3940bcb189f9766d6
    python -m pip install --target verifier pytest==8.4.1 chess==1.11.2 rdflib==7.1.4
    python -m pip install --target science numpy==2.3.0 scipy==1.15.3 pandas==2.2.3 pyarrow==17.0.0 pillow==11.3.0
    curl -fsSL --retry 3 -o noto.ttf https://notofonts.github.io/symbols/fonts/NotoSansSymbols2/full/ttf/NotoSansSymbols2-Regular.ttf
    echo '5c4bc268e8cb203962cbb514c4c3ae6e619760299dbd18312d5def18fef2706e  noto.ttf' | sha256sum -c
    docker build -t hb-terminal:py312 - < "$here/terminal.Dockerfile"
    ;;
  atlas)
    checkout_dataset mcp-atlas scaleapi/mcp-atlas a0b3c97962e5b5e5b5dd7c519cdd699e9804ac16
    cp mcp-atlas/services/agent-environment/data/repos/memory_mcp_server/memories-for-mcp.json memory.jsonl
    npm install --prefix extra @modelcontextprotocol/server-memory@2.2.5 --ignore-scripts
    mkdir csv
    cp mcp-atlas/services/agent-environment/data/*.csv csv/
    curl -fsSL --retry 3 -o atlas.parquet https://huggingface.co/datasets/ScaleAI/MCP-Atlas/resolve/8c563b55d7c967755f474299848049834d624617/MCP-Atlas.parquet
    echo '2d7bc052f14cbcb3b8294293481053f7111d256f9c9deaa96f3ff632d19958d0  atlas.parquet' | sha256sum -c
    npm install --prefix mcp @modelcontextprotocol/server-filesystem@2026.7.10 --ignore-scripts
    python -m pip install duckdb==2.0.1
    ;;
  assistantbench)
    checkout_dataset browsergym ServiceNow/BrowserGym 2706238abbbb9793cd55193b3417aae207979128
    curl -fsSL --retry 3 -o assistantbench.jsonl https://huggingface.co/datasets/AssistantBench/AssistantBench/resolve/482cbbc0400f6d048438c4021727f21a10cbff49/assistant_bench_v1.0_dev.jsonl
    echo 'c1abd710b99d6f810e2ce95cb6c43f31828dacd778c9e4d9dd4ddad2eaee6ac4  assistantbench.jsonl' | sha256sum -c
    python -m pip install scipy==1.15.3 numpy==2.2.6
    ;;
  locomo)
    checkout_dataset locomo snap-research/locomo 3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376
    python -m pip install nltk==3.10.4 regex numpy
    ;;
  *) exit 2 ;;
esac
case "$TRACK" in appworld|atlas) docker pull python:3.12-slim ;; esac
