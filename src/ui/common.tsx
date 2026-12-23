import {
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { dialogFocusTargets } from "./focus.ts";
import { clampNumber, costDisplay } from "./format.ts";
import { Icon } from "./icons.tsx";
import { type PopoverSide, placePopover } from "./popover-placement.ts";
import type { BadgeTone, IconName } from "./types.ts";

export function PrivacyReviewLists({
  className,
  excluded,
  excludedLabel,
  included,
  includedLabel,
}: {
  className: string;
  excluded: readonly string[];
  excludedLabel: string;
  included: readonly string[];
  includedLabel: string;
}) {
  return (
    <div className={className}>
      <div>
        <h3>{includedLabel}</h3>
        <ul>
          {included.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
      <div>
        <h3>{excludedLabel}</h3>
        <ul>
          {excluded.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}

export type TooltipTriggerProps = {
  ref: (node: HTMLElement | null) => void;
  onBlur: () => void;
  onFocus: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  tabIndex: number;
  "aria-describedby"?: string;
};

function useFloating(closeDelay: number, kind: "popover" | "tooltip") {
  const triggerRef = useRef<HTMLElement | null>(null);
  const floatingRef = useRef<HTMLDivElement | null>(null);
  const timer = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{
    left: number;
    maxHeight?: number;
    top: number;
  } | null>(null);
  const placed = useRef<{ side: PopoverSide; triggerTop: number } | null>(null);

  const clearTimer = useCallback(() => {
    if (timer.current != null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  const openNow = () => {
    clearTimer();
    setOpen(true);
  };

  const closeSoon = () => {
    clearTimer();
    timer.current = window.setTimeout(() => setOpen(false), closeDelay);
  };

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (trigger == null) {
      return;
    }
    const triggerRect = trigger.getBoundingClientRect();
    const floatingRect = floatingRef.current?.getBoundingClientRect();
    const width = floatingRect?.width ?? 320;
    const height = floatingRect?.height ?? 44;
    const padding = 12;
    const maxLeft = Math.max(padding, window.innerWidth - width - padding);
    const left = clampNumber(
      kind === "popover" ? triggerRect.left : triggerRect.left + triggerRect.width / 2 - width / 2,
      padding,
      maxLeft,
    );
    let top = triggerRect.top - height - 8;
    if (top < padding) {
      top = triggerRect.bottom + 8;
    }
    top = clampNumber(top, padding, Math.max(padding, window.innerHeight - height - padding));
    let maxHeight: number | undefined;
    const floating = floatingRef.current;
    if (kind === "popover" && floating != null) {
      const unmoved = placed.current?.triggerTop === triggerRect.top;
      const placement = placePopover({
        height: floating.scrollHeight + floating.offsetHeight - floating.clientHeight,
        side: unmoved ? (placed.current?.side ?? null) : null,
        trigger: triggerRect,
        windowHeight: window.innerHeight,
      });
      placed.current = { side: placement.side, triggerTop: triggerRect.top };
      ({ maxHeight, top } = placement);
    }
    setPosition((current) =>
      current?.left === left && current.top === top && current.maxHeight === maxHeight
        ? current
        : { left, maxHeight, top },
    );
  }, [kind]);

  useLayoutEffect(() => {
    if (open) {
      updatePosition();
    }
  });

  useEffect(() => {
    if (!open) {
      placed.current = null;
      return;
    }
    const onScrollOrResize = () => updatePosition();
    const grown = new ResizeObserver(onScrollOrResize);
    if (floatingRef.current != null) {
      grown.observe(floatingRef.current);
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (triggerRef.current?.contains(target) === true || floatingRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      grown.disconnect();
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open, updatePosition]);

  useEffect(
    () => () => {
      clearTimer();
    },
    [clearTimer],
  );

  const style: CSSProperties =
    position == null ? { left: 0, top: 0, visibility: "hidden" } : position;
  return { clearTimer, closeSoon, floatingRef, open, openNow, setOpen, style, timer, triggerRef };
}

export function Tooltip({
  children,
  content,
}: {
  children: (props: TooltipTriggerProps) => ReactNode;
  content: ReactNode;
}) {
  const id = useId();
  const { closeSoon, floatingRef, open, openNow, setOpen, style, triggerRef } = useFloating(
    80,
    "tooltip",
  );

  const triggerProps: TooltipTriggerProps = {
    ref: (node) => {
      triggerRef.current = node;
    },
    onBlur: closeSoon,
    onFocus: openNow,
    onKeyDown: (event) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    },
    onMouseEnter: openNow,
    onMouseLeave: closeSoon,
    tabIndex: 0,
    "aria-describedby": open ? id : undefined,
  };

  return (
    <>
      {children(triggerProps)}
      {open
        ? createPortal(
            <div
              className="floating-tooltip"
              id={id}
              onMouseEnter={openNow}
              onMouseLeave={closeSoon}
              ref={floatingRef}
              role="tooltip"
              style={style}
            >
              {content}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

export type PopoverTriggerProps = {
  ref: (node: HTMLElement | null) => void;
  onBlur: (event: ReactFocusEvent<HTMLElement>) => void;
  onClick: (event: ReactMouseEvent<HTMLElement>) => void;
  onFocus: () => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  "aria-controls"?: string;
  "aria-expanded": boolean;
  "aria-haspopup": "dialog";
};

const POPOVER_HOVER_DELAY = 150;

/** Set by Escape until the pointer moves, so the badge that a closing popover
 * uncovers does not open its own. */
let hoverPaused = false;

function pauseHover(): void {
  hoverPaused = true;
  document.addEventListener(
    "mousemove",
    () => {
      hoverPaused = false;
    },
    { capture: true, once: true },
  );
}

let openPopover: { close: () => void; inUse: () => boolean } | null = null;

/** A `Tooltip` whose content can be used. Hover and keyboard focus show it, a
 * click or tap keeps it open, and Enter moves focus into it. */
export function Popover({
  children,
  content,
  label,
}: {
  children: (props: PopoverTriggerProps) => ReactNode;
  content: ReactNode;
  label: string;
}) {
  const id = useId();
  const { clearTimer, closeSoon, floatingRef, open, openNow, setOpen, style, timer, triggerRef } =
    useFloating(160, "popover");
  const pinned = useRef(false);
  const returningFocus = useRef(false);

  const close = useCallback(() => {
    clearTimer();
    setOpen(false);
  }, [clearTimer, setOpen]);

  const holdsFocus = () => {
    const active = document.activeElement;
    return (
      floatingRef.current?.contains(active) === true ||
      (active === triggerRef.current && active?.matches(":focus-visible") === true)
    );
  };

  const leave = () => {
    if (!pinned.current && !holdsFocus()) {
      closeSoon();
    }
  };

  const blur = (event: ReactFocusEvent<HTMLElement>) => {
    const next = event.relatedTarget;
    const own = [triggerRef.current, floatingRef.current];
    if (next == null) {
      if (!pinned.current && !own.some((element) => element?.matches(":hover"))) {
        closeSoon();
      }
    } else if (!own.some((element) => element?.contains(next))) {
      close();
    }
  };

  const holdsFocusRef = useRef(holdsFocus);
  holdsFocusRef.current = holdsFocus;

  useLayoutEffect(() => {
    if (!open) {
      return;
    }
    const self = { close, inUse: () => pinned.current || holdsFocusRef.current() };
    openPopover?.close();
    openPopover = self;
    return () => {
      if (openPopover === self) {
        openPopover = null;
      }
    };
  }, [close, open]);

  useEffect(() => {
    if (!open) {
      pinned.current = false;
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (floatingRef.current?.contains(document.activeElement)) {
        returningFocus.current = true;
        triggerRef.current?.focus();
        returningFocus.current = false;
      }
      pauseHover();
      close();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [close, floatingRef, open, triggerRef]);

  const leaveByTab = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Tab") {
      return;
    }
    const targets = dialogFocusTargets(floatingRef.current);
    const edge = event.shiftKey ? targets[0] : targets.at(-1);
    if (document.activeElement !== edge) {
      return;
    }
    // The portal sits at the end of the page. From the trigger, the browser
    // moves on to the control that follows it.
    triggerRef.current?.focus();
    if (event.shiftKey) {
      event.preventDefault();
    }
  };

  const triggerProps: PopoverTriggerProps = {
    ref: (node) => {
      triggerRef.current = node;
    },
    onBlur: blur,
    onClick: (event) => {
      if (open && pinned.current) {
        close();
        return;
      }
      pinned.current = true;
      openNow();
      if (event.detail === 0) {
        window.requestAnimationFrame(() => dialogFocusTargets(floatingRef.current)[0]?.focus());
      }
    },
    onFocus: () => {
      if (!returningFocus.current && triggerRef.current?.matches(":focus-visible") === true) {
        openNow();
      }
    },
    onMouseEnter: () => {
      clearTimer();
      if (!hoverPaused) {
        timer.current = window.setTimeout(() => {
          if (open || openPopover?.inUse() !== true) {
            setOpen(true);
          }
        }, POPOVER_HOVER_DELAY);
      }
    },
    onMouseLeave: () => {
      if (open) {
        leave();
      } else {
        clearTimer();
      }
    },
    "aria-controls": open ? id : undefined,
    "aria-expanded": open,
    "aria-haspopup": "dialog",
  };

  return (
    <>
      {children(triggerProps)}
      {open
        ? createPortal(
            <div
              aria-label={label}
              className="floating-tooltip floating-popover"
              id={id}
              onBlur={blur}
              onKeyDown={leaveByTab}
              onMouseEnter={clearTimer}
              onMouseLeave={leave}
              onPointerDown={() => {
                pinned.current = true;
              }}
              ref={floatingRef}
              role="dialog"
              style={style}
            >
              {content}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

export function Sparkline({ tone = "accent", values }: { tone?: BadgeTone; values: number[] }) {
  const points = sparkPoints(values);
  if (points == null) {
    return <span className="spark-empty">-</span>;
  }
  return (
    <svg
      aria-hidden="true"
      className={`sparkline tone-${tone}`}
      preserveAspectRatio="none"
      viewBox="0 0 100 24"
    >
      <polyline points={points} />
    </svg>
  );
}

export function sparkPoints(values: number[]): string | null {
  const cleanValues = values.map((value) => Math.max(0, value));
  if (cleanValues.length < 2) {
    return null;
  }
  const max = Math.max(1, ...cleanValues);
  return cleanValues
    .map((value, index) => {
      const x = (index / (cleanValues.length - 1)) * 100;
      const y = 23 - (value / max) * 22;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

export function CostValue({
  cost,
  dense = false,
  sessions,
  usageSessions,
}: {
  cost: number;
  dense?: boolean;
  sessions: number;
  usageSessions: number;
}) {
  const { text, title } = costDisplay(cost, sessions, usageSessions, dense);
  return (
    <span className={sessions > 0 && usageSessions === 0 ? "faint" : undefined} title={title}>
      {text}
    </span>
  );
}

export function StatCard({
  alert = false,
  detail,
  detailTitle,
  icon,
  label,
  loading = false,
  updating = false,
  value,
  valueTitle,
}: {
  alert?: boolean;
  detail?: string | null;
  detailTitle?: string;
  icon: IconName;
  label: string;
  loading?: boolean;
  updating?: boolean;
  value: string;
  valueTitle?: string;
}) {
  return (
    <div
      aria-busy={loading || updating ? true : undefined}
      className="stat-card"
      data-alert={alert ? "true" : undefined}
      data-updating={updating ? "true" : undefined}
    >
      <div>
        <span>{label}</span>
        {loading ? (
          <strong>
            <i aria-label="Loading" className="skeleton-line stat-skeleton" role="img" />
          </strong>
        ) : (
          <strong title={valueTitle}>{value}</strong>
        )}
        {detail != null && !loading ? (
          <small className="stat-detail" title={detailTitle}>
            {detail}
          </small>
        ) : null}
      </div>
      <span className="stat-icon">
        <Icon name={icon} />
      </span>
    </div>
  );
}

export function EmptyState({
  action,
  icon,
  message,
  title,
}: {
  action?: ReactNode;
  icon: IconName;
  message: string;
  title: string;
}) {
  return (
    <div className="empty-state">
      <span>
        <Icon name={icon} />
      </span>
      <h3>{title}</h3>
      <p>{message}</p>
      {action != null ? <div className="state-actions">{action}</div> : null}
    </div>
  );
}

export function ErrorState({
  action,
  detail,
  icon = "info",
  secondaryAction,
  title,
}: {
  action?: ReactNode;
  detail: string;
  icon?: IconName;
  secondaryAction?: ReactNode;
  title: string;
}) {
  return (
    <div className="error-state" role="alert">
      <span>
        <Icon name={icon} />
      </span>
      <div>
        <h3>{title}</h3>
        <p>{detail}</p>
        {action != null || secondaryAction != null ? (
          <div className="state-actions">
            {action}
            {secondaryAction}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function Bar({ fraction, tone }: { fraction: number; tone: BadgeTone }) {
  const pct = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0)) * 100;
  return (
    <div className="bar">
      <span className={`tone-${tone}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

export function OverflowMenu({ children, label }: { children: ReactNode; label: string }) {
  const menuRef = useRef<HTMLDetailsElement | null>(null);
  return (
    <details
      className="overflow-menu"
      onBlur={(event) => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          event.currentTarget.open = false;
        }
      }}
      onClick={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest(".overflow-menu-popover :is(a, button)") != null &&
          menuRef.current != null
        ) {
          menuRef.current.open = false;
          menuRef.current.querySelector("summary")?.focus();
        }
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") {
          return;
        }
        event.preventDefault();
        if (menuRef.current != null) {
          menuRef.current.open = false;
          menuRef.current.querySelector("summary")?.focus();
        }
      }}
      ref={menuRef}
    >
      <summary aria-label={label} title="More actions">
        <Icon name="ellipsis" />
      </summary>
      <div className="overflow-menu-popover">{children}</div>
    </details>
  );
}
