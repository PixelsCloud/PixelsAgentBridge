import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { SlidersHorizontal, type LucideIcon } from "lucide-react";
import ViewerToolsPanel, { boundsInViewport, type PanelBounds } from "./ViewerToolsPanel";

type Tool = { label: string; enabled?: boolean; checked?: boolean; icon?: LucideIcon; hint?: boolean; run: () => void };
export type ViewerTool = Tool | { label: string; enabled?: boolean; icon?: LucideIcon; children: Tool[] };
type Selection = { request: number; action: number };
type Position = { x: number; y: number };
type PanelRegions = { panel: PanelBounds | null; submenu: PanelBounds | null };
type Regions = PanelRegions & { ball: PanelBounds | null };
const initialPosition = { x: 0.04, y: 0.5 };
const webToolsOverVideo = navigator.userAgent.includes("Windows");
const edge = webToolsOverVideo ? 25 : 22;

function ratio(coordinate: number, extent: number) {
  const margin = Math.min(edge, extent / 2);
  return extent > 0 ? Math.max(margin, Math.min(extent - margin, coordinate)) / extent : 0.5;
}

export default function FloatingViewerTools({ label, tools, titlebarSlot, fullscreen, controlling, frameReady, error, onError }: {
  label: string;
  tools: ViewerTool[];
  titlebarSlot: HTMLDivElement | null;
  fullscreen: boolean;
  controlling: boolean;
  frameReady: boolean;
  error?: string;
  onError: (message: string) => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const ball = useRef<HTMLButtonElement>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const panelBounds = useRef<PanelRegions>({ panel: null, submenu: null });
  const lastRegions = useRef("");
  const pendingRegions = useRef<Regions | null>(null);
  const sendingRegions = useRef(false);
  const appliedBall = useRef<PanelBounds | null>(null);
  const [paintedBalls, setPaintedBalls] = useState<PanelBounds[]>([]);
  const videoReady = useRef(frameReady);
  videoReady.current = frameReady;
  const [position, setPosition] = useState(initialPosition);
  const currentPosition = useRef(initialPosition);
  const positionRevision = useRef(0);
  const drag = useRef<{ id: number; start: Position; offset: Position; previous: Position } | null>(null);
  const moved = useRef(false);
  const request = useRef(0);
  const opening = useRef(false);
  const listening = useRef(false);
  const actions = useRef<(() => void)[]>([]);
  const positionWrites = useRef(Promise.resolve());
  const latestTools = useRef(tools);
  latestTools.current = tools;

  const updatePosition = useCallback((value: Position) => {
    positionRevision.current++;
    currentPosition.current = value;
    setPosition(value);
  }, []);

  const closePanel = useCallback((restoreFocus: boolean) => {
    setPanelOpen(false);
    if (restoreFocus) ball.current?.focus({ preventScroll: true });
  }, []);

  const measureRegions = useCallback(() => {
    if (!webToolsOverVideo) return;
    const regions = {
      ball: fullscreen ? boundsInViewport(ball.current?.getBoundingClientRect()) : null,
      ...panelBounds.current,
    };
    const key = JSON.stringify(regions);
    if (key === lastRegions.current) return;
    lastRegions.current = key;
    pendingRegions.current = regions;
    if (sendingRegions.current) return;
    sendingRegions.current = true;
    void (async () => {
      try {
        while (pendingRegions.current) {
          const next = pendingRegions.current;
          pendingRegions.current = null;
          const waitForVideo = videoReady.current;
          if (waitForVideo) {
            // Paint both possible bounds until the renderer confirms the change.
            setPaintedBalls([appliedBall.current, next.ball].filter((bounds): bounds is PanelBounds => bounds !== null));
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
          }
          const applied = await invoke<boolean>("desktop_viewer_tools_regions", { ...next, waitForVideo });
          if (applied || !waitForVideo) appliedBall.current = next.ball;
        }
      } catch (cause) {
        lastRegions.current = "";
        pendingRegions.current = null;
        closePanel(false);
        onError(String(cause));
      } finally {
        sendingRegions.current = false;
        setPaintedBalls([]);
      }
    })();
  }, [closePanel, fullscreen, onError]);

  const measurePanel = useCallback((panel: PanelBounds | null, submenu: PanelBounds | null) => {
    panelBounds.current = { panel, submenu };
    measureRegions();
  }, [measureRegions]);

  useLayoutEffect(() => { measureRegions(); }, [position, frameReady, measureRegions]);
  useLayoutEffect(() => {
    if (!webToolsOverVideo || !viewport.current) return;
    const observer = new ResizeObserver(measureRegions);
    observer.observe(viewport.current);
    return () => observer.disconnect();
  }, [measureRegions]);

  useEffect(() => {
    if (!panelOpen) return;
    const dismiss = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !ball.current?.contains(event.target)
        && !viewport.current?.contains(event.target)) closePanel(false);
    };
    const blur = () => closePanel(false);
    document.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("blur", blur);
    };
  }, [closePanel, panelOpen]);

  function savePosition(position: Position) {
    positionWrites.current = positionWrites.current
      .then(async () => { await invoke("desktop_viewer_tools_position", { position }); })
      .catch(cause => onError(String(cause)));
  }

  const showMenu = useCallback(async (anchor?: Position) => {
    if (opening.current || !listening.current) return;
    opening.current = true;
    actions.current = [];
    const serialize = ({ label, enabled = true, checked, run }: Tool) => {
      const action = actions.current.length;
      actions.current.push(run);
      return { label, enabled, checked, action };
    };
    const items = latestTools.current.map(tool => "children" in tool
      ? { label: tool.label, enabled: tool.enabled ?? true, children: tool.children.map(serialize) }
      : serialize(tool));
    try {
      await invoke("desktop_viewer_tools_menu", { request: ++request.current, items, ...anchor });
    } catch (cause) {
      actions.current = [];
      onError(String(cause));
    } finally { opening.current = false; }
  }, [onError]);

  useEffect(() => {
    let active = true;
    const subscriptions = [
      listen<Selection>("desktop-viewer-tool-selected", ({ payload }) => {
        if (!active || payload.request !== request.current) return;
        const action = actions.current[payload.action];
        actions.current = [];
        action?.();
      }),
      listen("desktop-viewer-tools-open", () => {
        if (active && !webToolsOverVideo) void showMenu();
      }),
      listen("desktop-viewer-tools-dismiss", () => { if (active) closePanel(false); }),
      listen<Position>("desktop-viewer-tools-position", ({ payload }) => { if (active) updatePosition(payload); }),
    ];
    const initialized = async () => {
      await Promise.all(subscriptions);
      if (!active) return;
      listening.current = true;
      const revision = positionRevision.current;
      const saved = await invoke<Position>("desktop_viewer_tools_position");
      if (active && positionRevision.current === revision) updatePosition(saved);
    };
    void initialized().catch(cause => {
      if (active) onError(String(cause));
    });
    return () => {
      active = false;
      listening.current = false;
      for (const subscription of subscriptions) void subscription.then(unlisten => unlisten()).catch(() => {});
    };
  }, [closePanel, onError, showMenu, updatePosition]);

  function startDrag(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || !event.isPrimary) return;
    moved.current = false;
    const bounds = event.currentTarget.getBoundingClientRect();
    drag.current = {
      id: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      offset: { x: event.clientX - bounds.left - bounds.width / 2, y: event.clientY - bounds.top - bounds.height / 2 },
      previous: currentPosition.current,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveDrag(event: PointerEvent<HTMLButtonElement>) {
    const swipe = drag.current;
    if (!swipe || swipe.id !== event.pointerId || !viewport.current) return;
    if (!moved.current && Math.hypot(event.clientX - swipe.start.x, event.clientY - swipe.start.y) < 5) return;
    moved.current = true;
    if (panelOpen) closePanel(false);
    const area = viewport.current.getBoundingClientRect();
    const position = {
      x: ratio(event.clientX - swipe.offset.x - area.left, area.width),
      y: ratio(event.clientY - swipe.offset.y - area.top, area.height),
    };
    updatePosition(position);
  }

  function finishDrag(event: PointerEvent<HTMLButtonElement>) {
    if (drag.current?.id !== event.pointerId) return;
    moveDrag(event);
    drag.current = null;
    if (moved.current) {
      savePosition(currentPosition.current);
    }
  }

  const trigger = <button
      ref={ball}
      className={fullscreen ? "remote-desktop-tools-ball" : "remote-desktop-titlebar-tools"}
      type="button"
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={webToolsOverVideo ? panelOpen : undefined}
      title={error || label}
      data-controlling={controlling || undefined}
      data-error={Boolean(error) || undefined}
      style={fullscreen ? { left: `clamp(${edge}px, ${position.x * 100}%, calc(100% - ${edge}px))`,
        top: `clamp(${edge}px, ${position.y * 100}%, calc(100% - ${edge}px))` } : undefined}
      onPointerDown={fullscreen ? startDrag : undefined}
      onPointerMove={fullscreen ? moveDrag : undefined}
      onPointerUp={fullscreen ? finishDrag : undefined}
      onLostPointerCapture={() => {
        if (drag.current) {
          updatePosition(drag.current.previous);
        }
        drag.current = null;
      }}
      onClick={event => {
        if (fullscreen && event.detail !== 0 && moved.current) return;
        if (webToolsOverVideo) { setPanelOpen(open => !open); return; }
        const bounds = event.currentTarget.getBoundingClientRect();
        void showMenu({ x: bounds.right + 4, y: bounds.top });
      }}
    ><SlidersHorizontal size={fullscreen ? 19 : 17} strokeWidth={1.8} aria-hidden="true" /></button>;

  return <div ref={viewport} className="remote-desktop-tools-layer" data-over-video={webToolsOverVideo || undefined}
    data-viewer-tools-open={panelOpen || undefined}>
    {frameReady && paintedBalls.map((bounds, index) => <span key={index}
      className="remote-desktop-tools-ball remote-desktop-tools-paint" aria-hidden="true"
      data-controlling={controlling || undefined} data-error={Boolean(error) || undefined}
      style={{ left: `${bounds.left * 100}vw`, top: `${bounds.top * 100}vh`,
        width: `${(bounds.right - bounds.left) * 100}vw`, height: `${(bounds.bottom - bounds.top) * 100}vh` }}>
      <SlidersHorizontal size={19} strokeWidth={1.8} aria-hidden="true" />
    </span>)}
    {fullscreen ? trigger : titlebarSlot && createPortal(trigger, titlebarSlot)}
    {panelOpen && <ViewerToolsPanel label={label} viewport={viewport} anchor={ball}
      fullscreen={fullscreen} tools={tools} close={closePanel} measure={measurePanel} />}
  </div>;
}
