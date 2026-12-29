import { skillSources } from "@hyperbot/skills";
import { createRequire } from "node:module";
import { documentToolScope, runHookServices, ToolNotDispatched, toolServices, type ToolProvider } from "@hyperbot/core";
import { persistenceServices } from "@hyperbot/persistence/ports";
import { withDeadline, type HyperbotPlugin } from "@hyperbot/runtime";
import type { PptxRenderer } from "./render.js";

export { libreOfficePptxRenderer, type PptxRenderer } from "./render.js";

const toolName = "generate_pptx";
const skillName = "make-presentation";
const skillTool = "read_skill";
const skillDocument = new URL("../skills/SKILL.md", import.meta.url);
type PptxConstructor = typeof import("pptxgenjs").default;
type Presentation = InstanceType<PptxConstructor>;
const PptxGenJS = createRequire(import.meta.url)("pptxgenjs") as PptxConstructor;
const definition = {
  name: toolName,
  version: "3",
  effect: "write",
  description: "Create an editable PowerPoint (.pptx) file and attach it to the current task for download after user approval. The title and subtitle appear together on the first slide. For just a title and body, put the exact body in subtitle and pass slides=[] with no extra headings. Otherwise supply additional structured slides. Use one clear conclusion per slide, concise plain text and a mix of layouts. Use metrics for data with a common scale, steps for a sequence, comparison for two alternatives, and bullets for other material. Put source URLs in speaker notes. Wait for the tool result before telling the user the file is ready.",
  parameters: {
    type: "object", additionalProperties: false, required: ["filename", "title", "slides"],
    properties: {
      filename: { type: "string", minLength: 6, maxLength: 96, pattern: "^[^/\\\\]+\\.[pP][pP][tT][xX]$" },
      title: { type: "string", minLength: 1, maxLength: 72 },
      subtitle: { type: "string", minLength: 1, maxLength: 100 },
      slides: {
        type: "array", minItems: 0, maxItems: 15,
        description: "Additional slides after the first page. An empty list requires a nonempty subtitle on the first page.",
        items: {
          type: "object", additionalProperties: false, required: ["title", "points"],
          properties: {
            title: { type: "string", minLength: 1, maxLength: 48 },
            lead: { type: "string", minLength: 1, maxLength: 80 },
            layout: { type: "string", enum: ["bullets", "steps", "comparison", "metrics"], description: "Use steps for a sequence of 2–4 items, comparison for two items, metrics for a shared-scale bar chart, or bullets for general content." },
            points: {
              type: "array", minItems: 1, maxItems: 4,
              items: {
                type: "object", additionalProperties: false, required: ["heading", "text"],
                properties: {
                  heading: { type: "string", minLength: 1, maxLength: 32 },
                  text: { type: "string", minLength: 1, maxLength: 95 },
                },
              },
            },
            metrics: {
              type: "object", additionalProperties: false, required: ["max", "items"],
              properties: {
                max: { type: "number", minimum: 0.01, maximum: 1000000000 },
                items: { type: "array", minItems: 2, maxItems: 3, items: {
                  type: "object", additionalProperties: false, required: ["label", "value"],
                  properties: { label: { type: "string", minLength: 1, maxLength: 32 }, value: { type: "number", minimum: 0 } },
                } },
              },
            },
            notes: { type: "string", minLength: 1, maxLength: 1500 },
          },
        },
      },
    },
  },
} as const;

type Point = { heading: string; text: string };
type Metrics = { max: number; items: { label: string; value: number }[] };
type ContentSlide = {
  title: string;
  lead?: string;
  layout?: "bullets" | "steps" | "comparison" | "metrics";
  metrics?: Metrics;
  points: Point[];
  notes?: string;
};
type Deck = { filename: string; title: string; subtitle?: string; slides: ContentSlide[] };
type Slide = ReturnType<Presentation["addSlide"]>;

const paper = "F3F4FD";
const ink = "182346";
const muted = "455379";
const accent = "5045B5";
const teal = "006C69";
const white = "FFFFFF";
const font = "Noto Sans CJK SC";

type LayoutReview = { slide: number; cramped: Map<number, string[]> };

function reviewText(value: string, w: number, h: number, fontSize: number) {
  // CJK and other full-width characters take approximately one em.
  const width = (line: string) => [...line].reduce((sum, c) =>
    sum + (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|\p{Extended_Pictographic}/u.test(c) ? 1 : 0.56), 0);
  const lines = value.split("\n").reduce((sum, line) =>
    sum + Math.max(1, Math.ceil(width(line) / (w * 72 / fontSize))), 0);
  return lines * fontSize * 1.05 > h * 72;
}

const layoutReviews = new WeakMap<Slide, LayoutReview>();

function text(slide: Slide, value: string, x: number, y: number, w: number, h: number,
              fontSize: number, color: string, bold = false, field = "title") {
  if (w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > 13.334 || y + h > 7.501) {
    throw new ToolNotDispatched("A slide element is outside the page. Use fewer points in that layout.");
  }
  const review = layoutReviews.get(slide);
  if (review && reviewText(value, w, h, fontSize)) {
    const path = review.slide === 1 ? field : `slides[${review.slide - 2}].${field}`;
    review.cramped.set(review.slide, [...(review.cramped.get(review.slide) ?? []), path]);
  }
  slide.addText(value, { x, y, w, h, fontFace: font, fontSize, color, bold,
    margin: 0, fit: "shrink", valign: "top" });
}

function rect(pptx: Presentation, slide: Slide, x: number, y: number, w: number, h: number, color: string) {
  slide.addShape(pptx.ShapeType.rect, { x, y, w, h, line: { transparency: 100 }, fill: { color } });
}

function rule(pptx: Presentation, slide: Slide, x: number, y: number, w: number, color: string, arrow = false) {
  slide.addShape(pptx.ShapeType.line, { x, y, w, h: 0, line: { width: arrow ? 1.7 : 2.6, color,
    ...(arrow && { endArrowType: "triangle" }) } });
}

function drawCover(pptx: Presentation, deck: Deck, cramped: Map<number, string[]>) {
  const slide = pptx.addSlide();
  layoutReviews.set(slide, { slide: 1, cramped });
  slide.background = { color: ink };
  rect(pptx, slide, 0, 0, 0.19, 7.5, "8D7DEC");
  rule(pptx, slide, 0.92, 1.4, 1.4, "AFA3FF");
  text(slide, deck.title, 0.88, 1.83, 11.5, 2.48, deck.title.length > 34 ? 49 : 72, white, true);
  if (deck.subtitle) text(slide, deck.subtitle, 0.95, 4.75, 10.4, 1.44, 29, "D0D7F4", false, "subtitle");
}

function drawPoints(pptx: Presentation, slide: Slide, page: ContentSlide, top: number) {
  const isFlow = page.layout === "steps" && page.points.length > 1;
  const isComparison = page.layout === "comparison" && page.points.length === 2;
  const columns = isFlow ? page.points.length : page.points.length > 1 ? 2 : 1;
  const gap = isFlow ? 0.42 : 0.26;
  const width = (11.7 - gap * (columns - 1)) / columns;
  const rows = Math.ceil(page.points.length / columns);
  const height = (6.74 - top - (rows - 1) * 0.24) / rows;
  for (const [index, point] of page.points.entries()) {
    const col = index % columns;
    const x = 0.82 + col * (width + gap);
    const y = top + Math.floor(index / columns) * (height + 0.24);
    const emphasis = index % 2 === 0 ? accent : teal;
    rect(pptx, slide, x, y, width, height, white);
    rect(pptx, slide, x, y, width, 0.07, emphasis);
    if (isFlow) {
      text(slide, String(index + 1).padStart(2, "0"), x + 0.21, y + 0.33, width - 0.42, 0.56, 26, emphasis, true);
      text(slide, point.heading, x + 0.21, y + 1.02, width - 0.42, 0.84, 23, ink, true, `points[${index}].heading`);
      text(slide, point.text, x + 0.21, y + 1.99, width - 0.42, height - 2.09, 19, muted, false, `points[${index}].text`);
      if (index < columns - 1) rule(pptx, slide, x + width + 0.07, y + 1.6, gap - 0.14, accent, true);
    } else {
      const headingY = isComparison ? 0.46 : 0.23;
      const headingH = isComparison ? 0.9 : 0.48;
      const bodyY = headingY + headingH + 0.1;
      text(slide, point.heading, x + 0.26, y + headingY, width - 0.52, headingH, isComparison ? 30 : 24, ink, true, `points[${index}].heading`);
      text(slide, point.text, x + 0.26, y + bodyY, width - 0.52, height - bodyY - 0.13, 21, muted, false, `points[${index}].text`);
    }
  }
}

function drawMetrics(pptx: Presentation, slide: Slide, page: ContentSlide, scale: Metrics, top: number) {
  const dense = page.points.length > 2;
  const side = dense ? 7.1 : 8.7;
  const width = side - 1.15;
  const panel = 12.52 - side;
  rect(pptx, slide, 0.82, top, width, 6.72 - top, white);
  rect(pptx, slide, side, top, panel, 6.72 - top, ink);
  const row = Math.min(1.51, (6.27 - top) / scale.items.length);
  for (const [index, metric] of scale.items.entries()) {
    const y = top + 0.34 + index * row;
    const color = index === 0 ? teal : accent;
    const bar = width - 0.67;
    const ratio = `${metric.value} / ${scale.max}`;
    // The scale is shared. Reserve room for the generated label before laying out prose.
    const numberWidth = Math.min(bar * 0.54, Math.max(1.82, ratio.length * 0.19));
    const size = Math.min(22, Math.floor(numberWidth * 72 / (0.62 * ratio.length)));
    const labelWidth = bar - numberWidth - 0.12;
    text(slide, metric.label, 1.12, y, labelWidth, 0.49, dense ? 17 : 20, ink, true, `metrics.items[${index}].label`);
    text(slide, ratio, 1.12 + bar - numberWidth, y, numberWidth, 0.49, Math.max(14, size), color, true, `metrics.items[${index}].value / metrics.max`);
    rect(pptx, slide, 1.12, y + 0.59, bar, 0.27, "E4E7F6");
    if (metric.value > 0) rect(pptx, slide, 1.12, y + 0.59, bar * metric.value / scale.max, 0.27, color);
  }
  const block = (6.4 - top) / page.points.length;
  for (const [index, point] of page.points.entries()) {
    const y = top + (dense ? 0.16 : 0.33) + index * block;
    const offset = dense ? 0.34 : 0.5;
    text(slide, point.heading, side + 0.27, y, panel - 0.54, offset - 0.05, dense ? 17 : 22, "C7BFFF", true, `points[${index}].heading`);
    text(slide, point.text, side + 0.27, y + offset, panel - 0.54, block - offset - 0.08, dense ? 15 : 17, white, false, `points[${index}].text`);
  }
}

function drawContent(pptx: Presentation, page: ContentSlide, number: number, cramped: Map<number, string[]>) {
  const slide = pptx.addSlide();
  layoutReviews.set(slide, { slide: number, cramped });
  slide.background = { color: paper };
  rect(pptx, slide, 0.82, 0.41, 0.75, 0.06, accent);
  text(slide, page.title, 0.82, 0.58, 11.7, 0.92, page.title.length > 30 ? 34 : 40, ink, true);
  if (page.lead) text(slide, page.lead, 0.83, 1.63, 11.68, 0.62, 21, muted, false, "lead");
  const top = page.lead ? 2.44 : 1.84;
  if (page.layout === "metrics" && page.metrics) drawMetrics(pptx, slide, page, page.metrics, top);
  else drawPoints(pptx, slide, page, top);
  rule(pptx, slide, 0.83, 7.01, 11.33, "DCDFEF");
  text(slide, String(number).padStart(2, "0"), 12.22, 6.9, 0.34, 0.27, 11, muted);
  if (page.notes) slide.addNotes(page.notes);
}

export function pptxPlugin({ renderer }: { renderer?: PptxRenderer } = {}): HyperbotPlugin {
  return {
    id: "pptx", version: "3",
    requires: [persistenceServices.store],
    contributes: [toolServices.registered, skillSources, runHookServices.policies],
    async activate(host) {
      const store = host.require(persistenceServices.store);
      host.contribute(skillSources, scope => {
        if (!documentToolScope(scope) || !(scope.hostToolGrants ?? store.tools.enabled(scope.botId)).has(toolName)) return [];
        return [{ name: skillName, file: skillDocument, grants: [{ botId: scope.botId, userId: scope.userId,
          applicationId: scope.appId ?? undefined, groupId: scope.groupId ?? undefined, automationSource: scope.triggerSource ?? undefined }] }];
      });
      host.contribute(runHookServices.policies, (_scope, names) => names.includes(toolName) && names.includes(skillTool)
        ? { guidance: ["When the user requests a PowerPoint deck or .pptx, call read_skill with name make-presentation first, then use generate_pptx. Use supplied material when sufficient. Deliver the attached file after tool success. A request for an outline alone does not require a file."] }
        : undefined);
      const provider: ToolProvider = {
        implementation: { id: "pptx-pptxgenjs", version: "2" },
        definitions: () => [definition],
        // Finish the local render check before the host's write deadline.
        timeoutMs: () => renderer ? 60_000 : undefined,
        available: (_name, scope) => documentToolScope(scope),
        async execute(_name, input, { signal }) {
          signal.throwIfAborted();
          const deck = input as Deck;
          const name = deck.filename.trim();
          if (!deck.slides.length && !deck.subtitle?.trim()) {
            throw new ToolNotDispatched("Include the body in subtitle for a single page or provide content slides.");
          }
          if (!/^[^/\\\x00-\x1f\x7f]+\.pptx$/i.test(name) || !deck.title.trim()
            || deck.slides.some(({ title, points }) => !title.trim() || points.some(p => !p.heading.trim() || !p.text.trim()))) {
            throw new ToolNotDispatched("Use a plain .pptx filename and nonempty slide titles, headings and text.");
          }
          if (deck.slides.some(page => (page.layout === "steps" && page.points.length < 2)
            || (page.layout === "comparison" && page.points.length !== 2))) {
            throw new ToolNotDispatched("Use 2–4 points for a sequence and exactly two for a comparison.");
          }
          if (deck.slides.some(page => page.layout === "metrics" && (!page.metrics
            || page.metrics.items.some(item => item.value > page.metrics!.max)))) {
            throw new ToolNotDispatched("A metrics slide needs a shared maximum at least as large as its values.");
          }
          const pptx = new PptxGenJS();
          pptx.layout = "LAYOUT_WIDE";
          pptx.title = deck.title;
          pptx.subject = deck.subtitle ?? deck.title;
          const cramped = new Map<number, string[]>();
          drawCover(pptx, deck, cramped);
          for (const [i, page] of deck.slides.entries()) drawContent(pptx, page, i + 2, cramped);
          if (cramped.size) {
            throw new ToolNotDispatched(`Estimated text overflow on slide(s) ${[...cramped.keys()].join(", ")}. Check ${[...cramped.values()].flat().join(", ")}. The cover is slide 1. Shorten only the affected fields or move supporting detail into notes. Do not send a test deck.`);
          }
          const bytes = await pptx.write({ outputType: "nodebuffer", compression: true });
          signal.throwIfAborted();
          if (!Buffer.isBuffer(bytes) || bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50) {
            throw new ToolNotDispatched("The presentation could not be encoded as a PPTX file.");
          }
          const slideCount = deck.slides.length + 1;
          if (renderer) {
            try {
              const check = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
              await withDeadline(renderer.check(bytes, slideCount, check), check);
            } catch {
              signal.throwIfAborted();
              throw new ToolNotDispatched("The deck was generated but the configured render check failed. No file was attached. Report the render failure. Do not retry with a test deck.");
            }
          }
          return { content: `Created ${name} with ${slideCount} editable ${slideCount === 1 ? "slide" : "slides"}. Layout bounds and estimated text fit passed.`
              + (renderer ? " All slides rendered successfully." : "") + " The file is attached to this task.",
            artifact: { name, mediaType: "application/octet-stream", bytes } };
        },
      };
      host.contribute(toolServices.registered, provider);
    },
  };
}
