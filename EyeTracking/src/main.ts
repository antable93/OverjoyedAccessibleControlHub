import {
  WebcamETLight, getRecommendedPattern, getCalibrationPointsInPixels,
  type CalibrationSample
} from "@realeye-io/webcam-eyetracker-light-open";
import {
  GazeStabilizer, STABILIZATION_PRESETS, isStabilizationMode, clampToViewport, viewportChanged, type Position
} from "./gaze.ts";
import { DirectionDwell, centerOf, directionOf, nearestInDirection, parseControls, type NavControl } from "./snapnav.ts";
import { DemoUi, RESOLUTIONS, loadSavedCamera, saveCamera, type DemoState, type FaceBox } from "./demo.ts";
import { ClickLearner, type ClickSample } from "./clicklearning.ts";

function element<T extends HTMLElement>(id: string, type: { new(): T }): T {
  const value = document.getElementById(id);
  if (!(value instanceof type)) throw new Error(`Missing element: ${id}`);
  return value;
}

const startButton = element("start", HTMLButtonElement);
const stopButton = element("stop", HTMLButtonElement);
const calibrateButton = element("calibrate", HTMLButtonElement);
const delegate = element("delegate", HTMLSelectElement);
const camera = element("camera", HTMLSelectElement);
const grantCameraButton = element("grant-camera", HTMLButtonElement);
const refreshCamerasButton = element("refresh-cameras", HTMLButtonElement);
const cameraStatus = element("camera-status", HTMLParagraphElement);
const video = element("preview", HTMLVideoElement);
const status = element("status", HTMLParagraphElement);
const coordinates = element("coordinates", HTMLParagraphElement);
const stabilization = element("stabilization", HTMLSelectElement);
const stabilityRadius = element("stability-radius", HTMLInputElement);
const stabilityRadiusValue = element("stability-radius-value", HTMLOutputElement);
const gazeSpeed = element("gaze-speed", HTMLInputElement);
const gazeSpeedValue = element("gaze-speed-value", HTMLOutputElement);
const gazeFilter = new GazeStabilizer();
const calibration = element("calibration", HTMLDivElement);
const calibrationStatus = element("calibration-status", HTMLParagraphElement);
const target = element("target", HTMLDivElement);
const gaze = element("gaze", HTMLDivElement);
const navEnabled = element("snap-nav", HTMLInputElement);
const navDistance = element("nav-distance", HTMLInputElement);
const navDistanceValue = element("nav-distance-value", HTMLOutputElement);
const navDwell = element("nav-dwell", HTMLInputElement);
const navDwellValue = element("nav-dwell-value", HTMLOutputElement);
const navStatus = element("nav-status", HTMLParagraphElement);
const recenterButton = element("recenter", HTMLButtonElement);
const navRing = element("nav-ring", HTMLDivElement);
const canvas = document.createElement("canvas");
function frameContext(): CanvasRenderingContext2D {
  const value = canvas.getContext("2d", { willReadFrequently: true });
  if (!value) throw new Error("Webcam frame capture is unavailable.");
  return value;
}
const context = frameContext();
const maxResolution = document.getElementById("max-resolution") as HTMLSelectElement | null;
const clickLearning = document.getElementById("click-learning") as HTMLInputElement | null;
const clearClickLearningButton = document.getElementById("clear-click-learning") as HTMLButtonElement | null;
const clickLearningStatus = document.getElementById("click-learning-status");
const CLICK_LEARNING_KEY = "realeye-click-learning";
const CLICK_RETRAIN_DELAY_MS = 300;
const learner = new ClickLearner<ImageData>();
const demo = new DemoUi();

function selectedResolution(): string {
  const name = maxResolution?.value ?? "VGA";
  return name in RESOLUTIONS ? name : "VGA";
}

function trackerState(): string {
  const reported = (tracker as { getState?: () => unknown } | null)?.getState?.();
  if (typeof reported === "string") return reported;
  if (calibrating) return "calibrating";
  if (calibratedViewport) return "tracking";
  if (tracker) return "ready";
  return starting ? "initializing" : "uninitialized";
}

function demoState(error: boolean): DemoState {
  if (error) return "error";
  if (calibrating) return "calibrating";
  if (calibratedViewport && tracker) return "tracking";
  return tracker ? "ready" : "off";
}

declare global {
  interface Window {
    chrome?: { webview?: {
      postMessage(message: string): void;
      addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
      removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
    } };
  }
}

let tracker: WebcamETLight | null = null;
let stream: MediaStream | null = null;
let session = 0;
let animation = 0;
let calibrating = false;
let calibratedViewport: Position | null = null;
let lastFrame = 0;
let starting = false;
let cancelAuthorization: (() => void) | null = null;
let cameraListRequest = 0;
let navControls: NavControl[] = [];
let selectedId: string | null = null;
let navActive = false;
const dwell = new DirectionDwell();
let baseSamples: CalibrationSample[] = [];
let lastPrediction: Position | null = null;
let retrainTimer: ReturnType<typeof setTimeout> | null = null;
let trainedClickSamples: readonly ClickSample<ImageData>[] = [];

function navMessage(message: string): void {
  window.chrome?.webview?.postMessage(message);
}

function selectedControl(): NavControl | null {
  return navControls.find(item => item.id === selectedId) ?? null;
}

function placeRing(item: NavControl): void {
  const center = centerOf(item.rect);
  navRing.style.left = `${center.x}px`;
  navRing.style.top = `${center.y}px`;
  navRing.hidden = false;
}

function selectControl(item: NavControl): void {
  selectedId = item.id;
  dwell.reset();
  placeRing(item);
  navMessage(`nav-focus:${item.id}`);
  navStatus.textContent = `Control ${navControls.indexOf(item) + 1} of ${navControls.length} selected.`;
  updateControls();
}

function selectFirstControl(): void {
  const first = navControls[0];
  if (first) selectControl(first);
}

function hideNavigation(): void {
  navRing.hidden = true;
  dwell.reset();
  selectedId = null;
  navActive = false;
  navStatus.textContent = navEnabled.checked
    ? `${navControls.length} enabled controls mapped. Navigation starts after calibration.`
    : "Gaze navigation is off.";
  updateControls();
}

function showNavigation(): void {
  if (!navEnabled.checked || !calibratedViewport || calibrating) {
    hideNavigation();
    return;
  }
  if (!navActive) {
    navActive = true;
    navStatus.textContent = "Looking for enabled controls...";
  }
  if (!selectedControl()) selectFirstControl();
  updateControls();
}

function receiveControls(items: NavControl[]): void {
  if (calibrating) return;
  navControls = items;
  if (!navActive) {
    hideNavigation();
    return;
  }
  const current = selectedControl();
  if (current) {
    placeRing(current);
  } else if (items.length > 0) {
    selectFirstControl();
  } else {
    selectedId = null;
    navRing.hidden = true;
    navStatus.textContent = "No enabled controls found.";
  }
  updateControls();
}

function updateNavigationSettings(): void {
  navDistanceValue.textContent = `${navDistance.value}%`;
  navDwellValue.textContent = `${navDwell.value} ms`;
}

function stepNavigation(displayed: Position, timestamp: number): void {
  const current = navActive ? selectedControl() : null;
  if (!current) return;
  const fraction = Number(navDistance.value) / 100;
  const margin = { x: innerWidth * fraction, y: innerHeight * fraction };
  const direction = dwell.update(directionOf(displayed, current.rect, margin), timestamp, Number(navDwell.value));
  if (!direction) return;
  const others = navControls.filter(item => item !== current);
  const index = nearestInDirection(current.rect, others.map(item => item.rect), direction);
  if (index === null) navStatus.textContent = `No enabled control ${direction === "up" || direction === "down" ? direction : `to the ${direction}`}.`;
  else selectControl(others[index]!);
}

window.chrome?.webview?.addEventListener("message", event => {
  if (typeof event.data !== "string") return;
  if (event.data.startsWith("nav-status:")) {
    if (!calibrating) navStatus.textContent = event.data.slice("nav-status:".length);
    return;
  }
  if (!event.data.startsWith("controls:")) return;
  receiveControls(parseControls(event.data.slice("controls:".length), { x: innerWidth, y: innerHeight }));
});

async function refreshCameras(): Promise<void> {
  const request = ++cameraListRequest;
  try {
    if (!navigator.mediaDevices?.enumerateDevices)
      throw new Error("This browser cannot list cameras.");
    const devices = (await navigator.mediaDevices.enumerateDevices())
      .filter(device => device.kind === "videoinput" && device.deviceId !== "");
    if (request !== cameraListRequest) return;

    const saved = loadSavedCamera();
    const selected = camera.value === "" && devices.some(device => device.deviceId === saved) ? saved : camera.value;
    const options = [new Option("System default camera", "")];
    devices.forEach((device, index) =>
      options.push(new Option(device.label || `Camera ${index + 1}`, device.deviceId)));
    camera.replaceChildren(...options);
    const selectionMissing = selected !== "" && !devices.some(device => device.deviceId === selected);
    camera.value = selectionMissing ? "" : selected;
    cameraStatus.textContent = selectionMissing
      ? "The selected camera is no longer available. Choose a camera before restarting."
      : devices.length === 0 || devices.every(device => !device.label)
        ? "Camera access has not exposed the full device list. Select Grant camera access, then choose your webcam."
        : `${devices.length} camera(s) available. Stop the camera before changing it.`;
  } catch (error) {
    if (request !== cameraListRequest) return;
    console.error("Unable to list cameras:", error);
    cameraStatus.textContent = `Unable to list cameras: ${error instanceof Error ? error.message : String(error)}. Select Refresh cameras to retry.`;
  }
}

function authorizeCamera(currentSession: number): Promise<void> {
  const bridge = window.chrome?.webview;
  if (!bridge) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const expected = `camera-authorized:${currentSession}`;
    const cleanup = (): void => {
      bridge.removeEventListener("message", onMessage);
      clearTimeout(timeout);
      cancelAuthorization = null;
    };
    const onMessage = (event: MessageEvent): void => {
      if (event.data !== expected) return;
      cleanup();
      resolve();
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("The app did not authorize the camera request."));
    }, 10000);
    cancelAuthorization = () => {
      cleanup();
      reject(new Error("Camera request canceled."));
    };
    bridge.addEventListener("message", onMessage);
    bridge.postMessage(`request-camera:${currentSession}`);
  });
}

function setStatus(message: string, error = false): void {
  if (status.textContent !== message) status.textContent = message;
  if (status.dataset.error !== String(error)) status.dataset.error = String(error);
  demo.status(demoState(error), message);
  demo.trackerState(trackerState());
  demo.setTracking(calibratedViewport !== null && tracker !== null && !calibrating && !error);
}

function updateControls(): void {
  startButton.disabled = starting || stream !== null;
  delegate.disabled = startButton.disabled;
  camera.disabled = startButton.disabled;
  grantCameraButton.disabled = startButton.disabled;
  refreshCamerasButton.disabled = startButton.disabled;
  stopButton.disabled = !starting && stream === null;
  calibrateButton.disabled = starting || tracker === null || calibrating;
  stabilization.disabled = calibrating;
  stabilityRadius.disabled = calibrating || stabilization.value === "off";
  gazeSpeed.disabled = stabilityRadius.disabled;
  recenterButton.disabled = !navActive || navControls.length === 0;
}

function updateSpeed(): void {
  try {
    gazeFilter.setSpeed(Number(gazeSpeed.value) / 100);
    gazeSpeedValue.textContent = `${gazeSpeed.value}%`;
  } catch (error) {
    fail(error);
  }
}

function updateStabilization(usePresetRadius: boolean): void {
  try {
    const mode = stabilization.value;
    if (!isStabilizationMode(mode)) throw new Error("Unknown gaze stabilization mode.");
    if (usePresetRadius) stabilityRadius.value = String(STABILIZATION_PRESETS[mode].radius);
    gazeFilter.configure(mode, Number(stabilityRadius.value));
    stabilityRadiusValue.textContent = `${stabilityRadius.value} px`;
    updateControls();
  } catch (error) {
    fail(error);
  }
}

function stopCamera(message = "Camera stopped. Start the camera and calibrate to resume."): void {
  session++;
  cancelAuthorization?.();
  window.chrome?.webview?.postMessage("camera-stopped");
  cancelAnimationFrame(animation);
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
  video.srcObject = null;
  tracker?.dispose();
  tracker = null;
  starting = false;
  calibrating = false;
  calibration.hidden = true;
  navMessage("nav-start");
  gaze.hidden = true;
  gazeFilter.reset();
  calibratedViewport = null;
  resetClickLearning();
  hideNavigation();
  coordinates.textContent = "No gaze prediction.";
  demo.streamActive(false, video);
  updateControls();
  setStatus(message);
}

function fail(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error("Eye tracking failed:", error);
  stopCamera();
  setStatus(`Eye tracking error: ${message}. Check camera permissions or try CPU processing.`, true);
}

function captureFrame(): ImageData {
  if (!video.videoWidth || !video.videoHeight) throw new Error("The camera has not produced a frame.");
  canvas.width = Math.min(video.videoWidth, Math.max(640, demo.resolution(selectedResolution()).width));
  canvas.height = Math.round(video.videoHeight * canvas.width / video.videoWidth);
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

async function startCamera(): Promise<void> {
  if (starting || stream !== null) return;
  starting = true;
  const currentSession = ++session;
  const selectedCamera = camera.value;
  updateControls();
  setStatus("Requesting camera access...");
  let initializing: WebcamETLight | null = null;
  try {
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error("Camera access requires a secure WebView2 context.");
    await authorizeCamera(currentSession);
    if (session !== currentSession) return;
    const resolution = demo.resolution(selectedResolution());
    const acquired = await navigator.mediaDevices.getUserMedia({
      video: {
        ...(selectedCamera ? { deviceId: { exact: selectedCamera } } : {}),
        width: { ideal: resolution.width }, height: { ideal: resolution.height }, frameRate: { ideal: 15 }
      },
      audio: false
    });
    if (session !== currentSession) {
      acquired.getTracks().forEach(track => track.stop());
      return;
    }
    stream = acquired;
    for (const track of stream.getVideoTracks())
      track.addEventListener("ended", () => {
        if (session === currentSession) fail(new Error("The camera was disconnected."));
      });
    video.srcObject = stream;
    await video.play();
    if (session !== currentSession) return;
    demo.streamActive(true, video);
    const actualDevice = stream.getVideoTracks()[0]?.getSettings().deviceId;
    await refreshCameras();
    if (session !== currentSession) return;
    if (actualDevice && Array.from(camera.options).some(option => option.value === actualDevice))
      camera.value = actualDevice;
    saveCamera(camera.value);
    setStatus("Loading the bundled eye-tracking model...");
    initializing = new WebcamETLight({
      delegate: delegate.value === "GPU" ? "GPU" : "CPU",
      faceDetectorMode: "landmarker",
      modelPath: new URL("models/face_landmarker.task", document.baseURI).href,
      wasmPath: new URL("wasm", document.baseURI).href,
      runningMode: "VIDEO"
    });
    await initializing.initialize();
    if (session !== currentSession) {
      initializing.dispose();
      return;
    }
    tracker = initializing;
    initializing = null;
    starting = false;
    updateControls();
    setStatus("Camera ready. Select Calibrate, then look at each target.");
  } catch (error) {
    initializing?.dispose();
    if (session === currentSession) fail(error);
  }
}

async function grantCameraAccess(): Promise<void> {
  if (starting || stream !== null) return;
  starting = true;
  const currentSession = ++session;
  updateControls();
  setStatus("Granting camera access. The default camera will open briefly to reveal the device list...");
  try {
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error("Camera access requires a secure WebView2 context.");
    await authorizeCamera(currentSession);
    if (session !== currentSession) return;
    const acquired = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    if (session !== currentSession) {
      acquired.getTracks().forEach(track => track.stop());
      return;
    }
    stream = acquired;
    await refreshCameras();
    if (session !== currentSession) return;
    stopCamera("Camera access granted; capture is off. Choose a camera, then select Start Camera.");
  } catch (error) {
    if (session === currentSession) {
      fail(error);
      // Permission can be granted even when the default camera fails to produce video.
      await refreshCameras();
    }
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function clickLearningEnabled(): boolean {
  return clickLearning == null || clickLearning.checked;
}

function showClickLearning(message?: string): void {
  if (clearClickLearningButton) clearClickLearningButton.disabled = learner.count === 0;
  if (!clickLearningStatus) return;
  clickLearningStatus.textContent = message ?? (learner.count === 0
    ? "While tracking, each click you make while looking at the pointer refines the calibration."
    : `Learned from ${learner.count} click${learner.count === 1 ? "" : "s"}.`);
}

function resetClickLearning(): void {
  if (retrainTimer !== null) clearTimeout(retrainTimer);
  retrainTimer = null;
  learner.clear();
  trainedClickSamples = [];
  baseSamples = [];
  lastPrediction = null;
  showClickLearning();
}

/** Refits the model on the calibration points plus every learned click; rolls back if the fit fails. */
function retrain(): void {
  retrainTimer = null;
  const activeTracker = tracker;
  if (!activeTracker || calibrating || baseSamples.length === 0) return;
  try {
    activeTracker.calibrate([...baseSamples, ...learner.samples]);
    trainedClickSamples = [...learner.samples];
    gazeFilter.reset();
    showClickLearning();
  } catch (error) {
    console.error("Click learning update rejected:", error);
    learner.restore(trainedClickSamples);
    try {
      activeTracker.calibrate([...baseSamples, ...trainedClickSamples]);
    } catch (restoreError) {
      fail(restoreError);
      return;
    }
    showClickLearning("That click could not be used. The previous calibration was kept.");
  }
}

function scheduleRetrain(): void {
  if (retrainTimer !== null) clearTimeout(retrainTimer);
  retrainTimer = setTimeout(retrain, CLICK_RETRAIN_DELAY_MS);
}

function learnFromClick(event: Event): void {
  const pointer = event as PointerEvent;
  if (!tracker || !calibratedViewport || calibrating || !clickLearningEnabled()) return;
  if (pointer.isPrimary === false || (typeof pointer.button === "number" && pointer.button !== 0)) return;
  const target = pointer.target as Element | null;
  if (target && typeof target.closest === "function" &&
      target.closest("button, select, input, label, a, dialog, summary, textarea, fieldset")) return;
  const click = { x: pointer.clientX, y: pointer.clientY };
  if (!learner.plausible(click, lastPrediction, { x: innerWidth, y: innerHeight })) return;
  const image = captureFrame();
  if (tracker.detectFace(image) === null) return;
  learner.add({ image, gazeX: click.x, gazeY: click.y });
  showClickLearning();
  scheduleRetrain();
}

function clearClickLearning(): void {
  if (retrainTimer !== null) clearTimeout(retrainTimer);
  retrainTimer = null;
  learner.clear();
  if (trainedClickSamples.length > 0) retrain();
  else showClickLearning();
}

async function calibrate(): Promise<void> {
  const activeTracker = tracker;
  if (!activeTracker || calibrating) return;
  const currentSession = session;
  const viewport = { x: innerWidth, y: innerHeight };
  const points = getCalibrationPointsInPixels(getRecommendedPattern(), viewport.x, viewport.y);
  const samples: CalibrationSample[] = [];
  calibrating = true;
  resetClickLearning();
  cancelAnimationFrame(animation);
  gaze.hidden = true;
  gazeFilter.reset();
  hideNavigation();
  navMessage("nav-pause");
  calibration.hidden = false;
  updateControls();
  demo.status("calibrating", "Look at each target until it moves.");
  demo.trackerState(trackerState());
  demo.setTracking(false);
  try {
    for (const [index, point] of points.entries()) {
      target.style.left = `${point.x}px`;
      target.style.top = `${point.y}px`;
      calibrationStatus.textContent = `Look at target ${index + 1} of ${points.length}.`;
      await delay(1400);
      if (session !== currentSession) return;
      let frame = captureFrame();
      while (activeTracker.detectFace(frame) === null) {
        calibrationStatus.textContent = `Target ${index + 1}: face not detected. Face the camera and keep looking at the target.`;
        await delay(300);
        if (session !== currentSession) return;
        frame = captureFrame();
      }
      samples.push({ image: frame, gazeX: point.x, gazeY: point.y });
    }
    calibrationStatus.textContent = "Fitting calibration...";
    await delay(50);
    if (session !== currentSession) return;
    activeTracker.calibrate(samples);
    baseSamples = samples;
    calibratedViewport = viewport;
    calibrating = false;
    calibration.hidden = true;
    navMessage("nav-start");
    showNavigation();
    updateControls();
    setStatus("Tracking. The green ring shows your estimated gaze within this panel.");
    lastFrame = 0;
    animation = requestAnimationFrame(predict);
  } catch (error) {
    if (session === currentSession) fail(error);
  }
}

function predict(timestamp: number): void {
  if (!tracker || !calibratedViewport || calibrating) return;
  try {
    if (timestamp - lastFrame >= 1000 / 15) {
      lastFrame = timestamp;
      const frame = captureFrame();
      const started = typeof performance !== "undefined" ? performance.now() : null;
      let prediction: Position | null;
      const withDetection = tracker as unknown as {
        predictWithDetection?: (image: ImageData, detection: unknown) => Position | null;
      };
      if (typeof withDetection.predictWithDetection === "function") {
        const detection = tracker.detectFace(frame) as unknown as FaceBox | null;
        demo.face(detection, frame.width, frame.height);
        prediction = detection === null ? null : withDetection.predictWithDetection.call(tracker, frame, detection);
      } else {
        prediction = tracker.predict(frame);
      }
      demo.frame(timestamp, video, started === null ? null : performance.now() - started);
      lastPrediction = prediction;
      if (prediction === null) {
        dwell.reset();
        setStatus(gaze.hidden
          ? "Tracking lost. Face the camera to resume."
          : "Tracking lost. The green ring is holding its last known position. Face the camera to resume.");
      } else {
        const filtered = gazeFilter.update(prediction, timestamp);
        gaze.hidden = false;
        const bounds = gaze.getBoundingClientRect();
        const displayed = clampToViewport(filtered, { x: innerWidth, y: innerHeight },
          { x: bounds.width, y: bounds.height });
        gaze.style.left = `${displayed.x}px`;
        gaze.style.top = `${displayed.y}px`;
        stepNavigation(displayed, timestamp);
        demo.gaze(displayed, timestamp);
        coordinates.textContent = `Gaze: ${Math.round(displayed.x)}, ${Math.round(displayed.y)} CSS pixels.`;
        setStatus("Tracking. The green ring shows your estimated gaze within this panel.");
      }
    }
    animation = requestAnimationFrame(predict);
  } catch (error) {
    fail(error);
  }
}

startButton.addEventListener("click", () => void startCamera());
const help = element("help", HTMLDialogElement);
element("show-help", HTMLButtonElement).addEventListener("click", () => help.showModal());
element("close-help", HTMLButtonElement).addEventListener("click", () => help.close());
stabilization.addEventListener("change", () => updateStabilization(true));
stabilityRadius.addEventListener("input", () => updateStabilization(false));
gazeSpeed.addEventListener("input", updateSpeed);
updateSpeed();
navEnabled.addEventListener("change", showNavigation);
navDistance.addEventListener("input", updateNavigationSettings);
navDwell.addEventListener("input", updateNavigationSettings);
recenterButton.addEventListener("click", selectFirstControl);
updateNavigationSettings();
navMessage("nav-start");
showNavigation();
updateControls();
grantCameraButton.addEventListener("click", () => void grantCameraAccess());
refreshCamerasButton.addEventListener("click", () => void refreshCameras());
camera.addEventListener("change", () => saveCamera(camera.value));
maxResolution?.addEventListener("change", () => demo.resolutionName(selectedResolution()));
demo.resolutionName(selectedResolution());
navigator.mediaDevices?.addEventListener("devicechange", () => void refreshCameras());
void refreshCameras();
calibrateButton.addEventListener("click", () => void calibrate());
try {
  const saved = localStorage.getItem(CLICK_LEARNING_KEY);
  if (clickLearning && saved !== null) clickLearning.checked = saved === "true";
} catch { /* Storage unavailable; keep the default. */ }
clickLearning?.addEventListener("change", () => {
  try { localStorage.setItem(CLICK_LEARNING_KEY, String(clickLearning.checked)); } catch { /* Not persisted. */ }
});
clearClickLearningButton?.addEventListener("click", clearClickLearning);
document.addEventListener("pointerdown", learnFromClick);
showClickLearning();
stopButton.addEventListener("click", () => stopCamera());
element("cancel", HTMLButtonElement).addEventListener("click", () => stopCamera());
document.addEventListener("keydown", event => {
  if (event.key === "Escape") stopCamera();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopCamera();
});
window.addEventListener("pagehide", () => {
  stopCamera();
  navMessage("nav-stop");
});
window.addEventListener("resize", () => {
  demo.updateEnvironment();
  if (calibrating || (calibratedViewport &&
      viewportChanged(calibratedViewport, { x: innerWidth, y: innerHeight })))
    stopCamera("Panel size changed. Start the camera and recalibrate.");
});
