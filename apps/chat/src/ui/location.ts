import type { LocationInput, SavedLocation } from "@hyperbot/contracts";
import { api, h, noticeError } from "@hyperbot/local-app/view";

export function locationForm(saved: SavedLocation | null) {
  return `<details class="panel-section"><summary>Location · ${saved ? "On" : "Off"}</summary>
    <p class="muted">Share a saved place with this Bot in private chats and schedules. No background tracking.</p>
    <form id="location-form">
      <label>City or place<input name="place" required maxlength="160" value="${h(saved?.source === "manual" ? saved.place : "")}"></label>
      <p class="muted" role="status"></p>
      <div class="panel-actions"><button type="submit">Save place</button>
        <button type="button" data-locate>Use my current location</button>
        <button type="button" data-forget>Remove location</button></div>
    </form></details>
    <details class="panel-section"><summary>Time zone</summary><form id="zone-form">
      <label>Default time zone<input required maxlength="64" list="zone-names"></label>
      <datalist id="zone-names"><option value="UTC"></option>${Intl.supportedValuesOf("timeZone").map(name =>
        `<option value="${h(name)}"></option>`).join("")}</datalist>
      <p class="muted">Save a time zone for this Bot’s private chats and schedules.</p>
      <div class="panel-actions"><button type="submit">Save time zone</button>
        <button type="button" data-detect>Use browser time zone</button>
        <button type="button" data-clear-zone>Clear time zone</button></div>
    </form></details>`;
}

export function bindLocation(dialog: HTMLDialogElement, path: string, saved: SavedLocation | null) {
  const form = dialog.querySelector<HTMLFormElement>("#location-form");
  if (!form) return;
  const zoneForm = dialog.querySelector<HTMLFormElement>("#zone-form")!;
  const zone = zoneForm.querySelector("input")!;
  const detected = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const zoneStatus = zoneForm.parentElement!.querySelector("summary")!;
  function renderZone(value: string | null) {
    zone.value = value || detected;
    zoneStatus.textContent = "Time zone · " + (value || "Not set");
  }
  async function saveZone(clear: boolean) {
    zoneForm.inert = true;
    try {
      const result = await api<{ timeZone: string | null }>(path + "/time-zone",
        clear ? undefined : { timeZone: zone.value.trim() }, clear ? "DELETE" : "PUT");
      renderZone(result.timeZone);
    } catch (error) { noticeError(error); }
    finally { zoneForm.inert = false; }
  }
  zoneForm.onsubmit = event => { event.preventDefault(); void saveZone(false); };
  zoneForm.querySelector<HTMLButtonElement>("[data-detect]")!.onclick = () => { zone.value = detected; };
  zoneForm.querySelector<HTMLButtonElement>("[data-clear-zone]")!.onclick = () => void saveZone(true);
  zoneForm.inert = true;
  void api<{ timeZone: string | null }>(path + "/time-zone").then(result => renderZone(result.timeZone))
    .catch(noticeError).finally(() => { zoneForm.inert = false; });

  const section = form.closest("details")!;
  section.ontoggle = () => {
    if (section.open) section.scrollIntoView({ block: "nearest" });
  };
  const place = form.querySelector("input")!;
  const status = form.querySelector<HTMLElement>('[role="status"]')!;
  const remove = form.querySelector<HTMLButtonElement>("[data-forget]")!;
  const locate = form.querySelector<HTMLButtonElement>("[data-locate]")!;
  function render(value: SavedLocation | null) {
    form!.parentElement!.querySelector("summary")!.textContent = "Location · " + (value ? "On" : "Off");
    remove.hidden = !value;
    place.value = value?.source === "manual" ? value.place : "";
    status.textContent = value?.source === "browser"
      ? "Saved coordinates (±" + Math.ceil(value.accuracyMeters) + " m)"
      : value ? "Saved place" : "No location shared";
  }
  async function save(input: LocationInput | null) {
    if (!dialog.open) return;
    const buttons = form!.querySelectorAll("button");
    buttons.forEach(button => button.disabled = true);
    try {
      const result = await api<{ location: SavedLocation | null }>(path + "/location", input ?? undefined, input ? "PUT" : "DELETE");
      render(result.location);
    } catch (error) { noticeError(error); }
    finally { buttons.forEach(button => button.disabled = false); }
  }
  render(saved);
  form.onsubmit = event => {
    event.preventDefault();
    if (place.value.trim()) void save({ source: "manual", place: place.value.trim() });
  };
  remove.onclick = () => void save(null);
  locate.onclick = () => {
    if (!window.isSecureContext || !navigator.geolocation) {
      status.textContent = "Location unavailable. Use HTTPS or localhost, or enter a city.";
      return;
    }
    locate.disabled = remove.disabled = place.disabled = true;
    const unlock = () => { locate.disabled = remove.disabled = place.disabled = false; };
    status.textContent = "Waiting for browser permission…";
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      unlock();
      void save({ source: "browser", latitude: coords.latitude, longitude: coords.longitude, accuracyMeters: coords.accuracy });
    }, error => {
      unlock();
      status.textContent = error.code === 1 ? "Location permission denied. Enter a city instead."
        : "Location unavailable. Enter a city instead.";
    }, { timeout: 10000, maximumAge: 0 });
  };
}
