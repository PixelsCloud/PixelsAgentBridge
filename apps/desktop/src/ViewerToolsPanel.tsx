import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Check, ChevronRight } from "lucide-react";
import type { ViewerTool } from "./FloatingViewerTools";

export type PanelBounds = { left: number; top: number; right: number; bottom: number };
const margin = 8;

export function boundsInViewport(rect: DOMRect | undefined): PanelBounds | null {
  if (!rect || !window.innerWidth || !window.innerHeight) return null;
  const normalize = (coordinate: number, extent: number) => Math.min(1, Math.max(0, coordinate / extent));
  const left = normalize(rect.left, window.innerWidth), right = normalize(rect.right, window.innerWidth);
  const top = normalize(rect.top, window.innerHeight), bottom = normalize(rect.bottom, window.innerHeight);
  return left < right && top < bottom ? { left, top, right, bottom } : null;
}

export default function ViewerToolsPanel({ label, viewport, anchor, fullscreen, tools, close, measure }: {
  label: string;
  viewport: RefObject<HTMLDivElement | null>;
  anchor: RefObject<HTMLButtonElement | null>;
  fullscreen: boolean;
  tools: ViewerTool[];
  close: (restoreFocus: boolean) => void;
  measure: (panel: PanelBounds | null, submenu: PanelBounds | null) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const submenu = useRef<HTMLDivElement>(null);
  const activeRow = useRef<HTMLButtonElement>(null);
  const submenuId = useId();
  const [group, setGroup] = useState<string | null>(null);
  const focusSubmenu = useRef(false);
  const active = tools.find(item => item.label === group && item.enabled !== false && "children" in item);
  const children = active && "children" in active ? active.children : undefined;
  const hasSubmenu = Boolean(children);

  const place = useCallback(() => {
    const area = viewport.current, button = anchor.current, panel = menu.current;
    if (!area || !button || !panel) return;
    const bounds = area.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;
    const buttonBounds = button.getBoundingClientRect();
    const width = panel.offsetWidth, height = panel.offsetHeight;
    const right = buttonBounds.right - bounds.left;
    let preferredLeft = right - width;
    if (fullscreen) {
      preferredLeft = right + margin + width + margin <= bounds.width
        ? right + margin : buttonBounds.left - bounds.left - margin - width;
    }
    const left = Math.max(margin, Math.min(bounds.width - width - margin, preferredLeft));
    const top = Math.max(margin, Math.min(bounds.height - height - margin, buttonBounds.top - bounds.top));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    const sub = submenu.current, row = activeRow.current;
    if (sub && row) {
      const gap = 6;
      const spaceOnRight = bounds.width - left - width - gap - margin;
      const spaceOnLeft = left - gap - margin;
      const openRight = spaceOnRight >= 254 || spaceOnRight >= spaceOnLeft;
      const subWidth = Math.min(254, openRight ? spaceOnRight : spaceOnLeft);
      sub.style.width = `${subWidth}px`;
      sub.style.left = `${openRight ? left + width + gap : left - gap - subWidth}px`;
      const rowTop = row.getBoundingClientRect().top - bounds.top;
      sub.style.top = `${Math.max(margin, Math.min(bounds.height - sub.offsetHeight - margin, rowTop))}px`;
    }
    measure(boundsInViewport(panel.getBoundingClientRect()), boundsInViewport(sub?.getBoundingClientRect()));
  }, [anchor, fullscreen, measure, viewport]);

  useLayoutEffect(() => {
    const area = viewport.current, panel = menu.current;
    if (!area || !panel) return;
    const observer = new ResizeObserver(place);
    observer.observe(area);
    observer.observe(panel);
    if (submenu.current) observer.observe(submenu.current);
    return () => observer.disconnect();
  }, [hasSubmenu, place, viewport]);
  useLayoutEffect(() => () => measure(null, null), [measure]);
  useLayoutEffect(place);

  const firstItem = (panel: HTMLDivElement | null) => panel?.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? panel;
  useLayoutEffect(() => {
    firstItem(menu.current)?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (focusSubmenu.current && children) {
      focusSubmenu.current = false;
      firstItem(submenu.current)?.focus({ preventScroll: true });
    }
  }, [children]);

  function openGroup(label: string, focus: boolean) {
    if (label === group) {
      if (focus) firstItem(submenu.current)?.focus({ preventScroll: true });
      return;
    }
    focusSubmenu.current = focus;
    setGroup(label);
  }

  function closeGroup() {
    activeRow.current?.focus({ preventScroll: true });
    setGroup(null);
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>, nested: boolean) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (children) closeGroup();
      else close(true);
      return;
    }
    if (nested && event.key === "ArrowLeft") {
      event.preventDefault();
      closeGroup();
      return;
    }
    if (!nested && event.key === "ArrowRight" && event.target instanceof HTMLButtonElement
      && event.target.getAttribute("aria-haspopup") === "menu") {
      event.preventDefault();
      event.target.click();
      return;
    }
    if (event.key === "Tab") { close(false); return; }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    if (!buttons.length) return;
    event.preventDefault();
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : event.key === "ArrowDown" ? (index + 1) % buttons.length : (index <= 0 ? buttons.length - 1 : index - 1);
    buttons[next].focus();
  }

  function renderItem(item: ViewerTool) {
    const branch = "children" in item;
    if (!branch && item.hint) return <p className="remote-desktop-tools-hint" key={item.label}>{item.label}</p>;
    const checked = branch ? undefined : item.checked;
    const Icon = item.icon;
    const disabled = item.enabled === false || (branch && !item.children.length);
    const expanded = branch && active === item;
    return <button key={item.label} type="button" tabIndex={-1}
      ref={expanded ? activeRow : undefined}
      role={checked === undefined ? "menuitem" : "menuitemcheckbox"}
      aria-checked={checked} aria-haspopup={branch ? "menu" : undefined}
      aria-expanded={branch ? expanded : undefined} aria-controls={expanded ? submenuId : undefined}
      disabled={disabled}
      onPointerEnter={branch && !disabled ? event => {
        if (event.pointerType === "mouse") openGroup(item.label, false);
      } : undefined}
      onClick={() => {
        if (branch) openGroup(item.label, true);
        else { close(true); item.run(); }
      }}>
      <span className="remote-desktop-tools-row-icon">{Icon && <Icon size={16} aria-hidden="true" />}</span>
      <span className="remote-desktop-tools-label">{item.label}</span>
      {branch ? <ChevronRight className="remote-desktop-tools-tail" size={15} aria-hidden="true" />
        : checked && <Check className="remote-desktop-tools-tail" size={16} aria-hidden="true" />}
    </button>;
  }

  return <>
    <div ref={menu} className="remote-desktop-tools-panel" role="menu" aria-label={label}
      tabIndex={-1} onScroll={place} onKeyDown={event => navigate(event, false)}>
      {tools.map(renderItem)}
    </div>
    {children && <div ref={submenu} id={submenuId}
      className="remote-desktop-tools-panel remote-desktop-tools-submenu" role="menu" aria-label={active?.label}
      tabIndex={-1} onKeyDown={event => navigate(event, true)}>
      {children.map(renderItem)}
    </div>}
  </>;
}
