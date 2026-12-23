import { useId, useState } from "react";
import { modelRoute } from "../model-route.ts";
import { compareCodePoints } from "../order.ts";
import { copyTextToClipboard } from "./clipboard.ts";
import { money, roundedPercents } from "./format.ts";
import { Icon } from "./icons.tsx";
import type { RecordedModel } from "./types.ts";

export type RecordedId = Pick<RecordedModel, "model" | "provider"> & Partial<RecordedModel>;

type RouteLine = { name: string; ids: string[]; tokens: number; cost: number };

const NOT_RECORDED = "Not recorded";

export function modelRouteLines(recorded: readonly RecordedId[]): RouteLine[] {
  const lines = new Map<string, RouteLine>();
  for (const entry of recorded) {
    const name = modelRoute(entry.model, entry.provider) ?? NOT_RECORDED;
    const line = lines.get(name) ?? { name, ids: [], tokens: 0, cost: 0 };
    if (!line.ids.includes(entry.model)) {
      line.ids.push(entry.model);
    }
    line.tokens += (entry.input_tokens ?? 0) + (entry.output_tokens ?? 0);
    line.cost += entry.estimated_cost_usd ?? 0;
    lines.set(name, line);
  }
  return [...lines.values()].sort(
    (left, right) =>
      right.tokens - left.tokens ||
      right.cost - left.cost ||
      Number(left.name === NOT_RECORDED) - Number(right.name === NOT_RECORDED) ||
      compareCodePoints(left.name, right.name),
  );
}

export function ModelRoutes({ lines }: { lines: readonly RouteLine[] }) {
  if (lines.length === 1 || lines.every((line) => line.tokens === 0 && line.cost === 0)) {
    return lines.map((line) => (
      <PlainRoute
        ids={line.ids}
        key={line.name}
        name={lines.length === 1 && line.name === NOT_RECORDED ? "Route not recorded" : line.name}
      />
    ));
  }
  const shares = roundedPercents(lines.map((line) => line.tokens));
  return (
    <table className="model-routes">
      <thead>
        <tr>
          <th scope="col">Route</th>
          <th scope="col">Tokens</th>
          <th scope="col">Cost</th>
        </tr>
      </thead>
      <tbody>
        {lines.map((line, index) => (
          <RouteRow key={line.name} line={line} share={shares[index] ?? 0} />
        ))}
      </tbody>
    </table>
  );
}

function PlainRoute({ ids, name }: { ids: readonly string[]; name: string }) {
  const { expanded, idsId, toggle } = useRouteToggle(name);
  if (ids.length === 1) {
    return (
      <div className="model-route">
        <span>{name}</span>
        <RecordedIds ids={ids} />
      </div>
    );
  }
  return (
    <div>
      {toggle}
      {expanded ? <RecordedIds id={idsId} ids={ids} /> : null}
    </div>
  );
}

function RouteRow({ line, share }: { line: RouteLine; share: number }) {
  const { expanded, idsId, toggle } = useRouteToggle(line.name);
  return (
    <>
      <tr>
        <th scope="row">{toggle}</th>
        <td>{line.tokens > 0 ? `${share}%` : "-"}</td>
        <td>{line.tokens > 0 || line.cost > 0 ? money(line.cost) : "-"}</td>
      </tr>
      {expanded ? (
        <tr>
          <td colSpan={3}>
            <RecordedIds id={idsId} ids={line.ids} />
          </td>
        </tr>
      ) : null}
    </>
  );
}

function useRouteToggle(name: string) {
  const [expanded, setExpanded] = useState(false);
  const idsId = useId();
  const toggle = (
    <button
      aria-controls={expanded ? idsId : undefined}
      aria-expanded={expanded}
      className="route-toggle"
      onClick={() => setExpanded(!expanded)}
      title={expanded ? "Hide recorded IDs" : "Show recorded IDs"}
      type="button"
    >
      <Icon name={expanded ? "chevronDown" : "chevronRight"} />
      {name}
    </button>
  );
  return { expanded, idsId, toggle };
}

function RecordedIds({ id, ids }: { id?: string; ids: readonly string[] }) {
  return (
    <span className="recorded-ids" id={id}>
      {ids.map((id) => (
        <CopyableId id={id} key={id} />
      ))}
    </span>
  );
}

function CopyableId({ id }: { id: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <span className="recorded-id">
      <code>{id}</code>
      <button
        aria-label={`Copy ${id}`}
        onClick={() => {
          copyTextToClipboard(id).then(
            () => setState("copied"),
            () => setState("failed"),
          );
        }}
        title="Copy ID"
        type="button"
      >
        <Icon name={state === "copied" ? "check" : "copy"} />
      </button>
      <span aria-live="polite" className={state === "failed" ? undefined : "sr-only"}>
        {state === "copied" ? "Copied" : state === "failed" ? "Select the ID to copy it" : ""}
      </span>
    </span>
  );
}
