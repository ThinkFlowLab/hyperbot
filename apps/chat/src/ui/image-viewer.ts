import { $, controls, h, segment } from "@hyperbot/local-app/view";

export function viewImage(id: string, name: string) {
  const dialog = $<HTMLDialogElement>("#artifact-preview");
  const path = `/api/artifacts/${segment(id)}`;
  controls(name, `<div class="image-tools">
    <button type="button" aria-label="Zoom out">−</button><output></output>
    <button type="button" aria-label="Zoom in">+</button>
    <button type="button">100%</button><button type="button" title="Reset zoom and position">Fit</button>
    <a href="${path}/download" download>Download</a></div>
    <div class="image-stage"><img alt="${h(name)}" draggable="false"></div>`, dialog);
  const stage = $(".image-stage", dialog);
  const image = $<HTMLImageElement>("img", stage);
  const tools = $(".image-tools", dialog);
  const [minus, plus, actual, reset] = tools.querySelectorAll("button");
  const label = $("output", tools);
  let scale = 1, x = 0, y = 0, fitting = true;
  let drag: { id: number; x: number; y: number } | undefined;
  function paint() {
    if (!image.naturalWidth || !image.naturalHeight) return;
    const fit = Math.min(stage.clientWidth / image.naturalWidth, stage.clientHeight / image.naturalHeight);
    scale = fitting ? fit : Math.min(Math.max(8, fit * 8), Math.max(Math.min(fit, 0.1), scale));
    const clamp = (v: number, overflow: number) => Math.sign(v) * Math.min(Math.abs(v), Math.max(0, overflow / 2));
    x = clamp(x, image.naturalWidth * scale - stage.clientWidth);
    y = clamp(y, image.naturalHeight * scale - stage.clientHeight);
    image.style.width = image.naturalWidth * scale + "px";
    image.style.height = image.naturalHeight * scale + "px";
    image.style.transform = `translate(${x}px, ${y}px)`;
    label.textContent = Math.round(scale * 100) + "%";
    stage.classList.toggle("pan", !!(image.width > stage.clientWidth || image.height > stage.clientHeight));
  }
  function zoom(next?: number) {
    fitting = next === undefined;
    if (next === undefined) x = y = 0;
    else {
      x *= next / scale;
      y *= next / scale;
      scale = next;
    }
    paint();
  }
  minus!.onclick = () => zoom(scale / 1.25);
  plus!.onclick = () => zoom(scale * 1.25);
  actual!.onclick = () => zoom(1);
  reset!.onclick = () => zoom();
  stage.ondblclick = () => zoom(fitting ? scale * 2 : undefined);
  stage.onwheel = event => {
    event.preventDefault();
    zoom(event.deltaY < 0 ? scale * 1.25 : scale / 1.25);
  };
  stage.onpointerdown = event => {
    if (event.button !== 0 || drag) return;
    stage.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX - x, y: event.clientY - y };
  };
  stage.onpointermove = event => {
    if (drag?.id !== event.pointerId) return;
    x = event.clientX - drag.x;
    y = event.clientY - drag.y;
    paint();
  };
  stage.onlostpointercapture = () => { drag = undefined; };
  const observer = new ResizeObserver(paint);
  observer.observe(stage);
  function backdrop(event: MouseEvent) {
    if (event.target === dialog) dialog.close();
  }
  dialog.addEventListener("click", backdrop);
  dialog.addEventListener("close", () => {
    observer.disconnect();
    dialog.removeEventListener("click", backdrop);
    if (stage.parentElement === dialog) dialog.replaceChildren();
  }, { once: true });
  image.onload = paint;
  image.onerror = () => { stage.textContent = "Image unavailable. Try downloading the file."; };
  image.src = path + "/image";
}
